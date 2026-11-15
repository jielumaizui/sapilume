import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { historyEventContentCut } from '../../modules/source-evidence/source-conversation-history-contract.js';

const processMocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: processMocks.spawn,
}));

import { CodexAppServerClient } from './codex-app-server-client.js';
import { CodexConversationHistoryReader } from './codex-conversation-history-reader.js';
import { CodexNativeHistorySource } from './codex-native-history-source.js';

type Settlement = 'baseline-posix' | 'bounded-windows';
type Message = { id?: number; method: string };
const TEXT = 'synthetic-汉中文🙂😀𠮷�-history';
const boundary = () => ({
  nativeSessionId: 'synthetic-session',
  signal: new AbortController().signal,
  deadlineAtMs: Date.now() + 5_000,
  cursor: null,
  maxBytes: 100_000,
});

function response(id: number | undefined, text = TEXT): Buffer {
  return Buffer.from(
    `${JSON.stringify({
      id,
      result: {
        thread: {
          id: 'synthetic-session',
          cliVersion: '0.147.0',
          turns: [{ id: 'synthetic-turn', itemsView: 'full', items: [{ id: 'message', type: 'userMessage', content: [{ type: 'text', text }] }] }],
        },
      },
    })}\r\n`,
  );
}

function fixture(settlement: Settlement, output: (message: Message, stdout: EventEmitter, child: EventEmitter) => void) {
  const child = new EventEmitter();
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const stdin = new EventEmitter();
  const writes: Message[] = [];
  Object.assign(stdin, {
    write: (text: string, _encoding: string, callback?: (error: Error | null) => void) => {
      const message = JSON.parse(text) as Message;
      writes.push(message);
      callback?.(null);
      if (message.method === 'initialize') stdout.emit('data', Buffer.from(`${JSON.stringify({ id: message.id, result: {} })}\n`));
      output(message, stdout, child);
      return true;
    },
    end: () =>
      queueMicrotask(() => {
        stdout.emit('end');
        child.emit('close', 0, null);
      }),
  });
  Object.assign(child, { stdout, stderr, stdin, pid: 44_002, exitCode: null, signalCode: null });
  processMocks.spawn.mockReturnValueOnce(child);
  let closed = false;
  const terminate = vi.fn(async (_child: unknown, completion: Promise<void>) => {
    (stdin as EventEmitter & { end(): void }).end();
    await completion;
    closed = true;
  });
  const client = new CodexAppServerClient({
    executable: 'synthetic-only-node',
    codexHome: '/synthetic-only-profile',
    processLifecycle: { detached: false, sessionSettlement: settlement, terminate },
  });
  const fallback = {
    read: vi.fn(async () => ({ nativeSessionId: 'synthetic-session', source: 'ROLLOUT_JSONL' as const, turns: [] })),
    listSessions: vi.fn(async () => []),
  };
  const reader = new CodexConversationHistoryReader(new CodexNativeHistorySource(client, fallback));
  return { reader, client, stdout, stderr, child, terminate, fallback, writes, closed: () => closed };
}

async function exactHistory(test: ReturnType<typeof fixture>): Promise<void> {
  const input = boundary();
  const ranges = await test.reader.describeRanges({ ...input, maxRanges: 10 });
  const events = await test.reader.readRangeEvents({ ...input, nativeRangeKey: 'turn:synthetic-turn', maxEvents: 10 });
  expect(events.events).toEqual([{ nativeTurnId: 'synthetic-turn', eventKind: 'USER_PROMPT_SUBMITTED', payload: TEXT, occurredAtMs: null, stopCycle: null }]);
  expect(ranges.ranges).toEqual([expect.objectContaining({ fidelity: 'ORIGINAL_COMPLETE', missingReason: null, ...historyEventContentCut(events.events) })]);
  expect(test.fallback.read).not.toHaveBeenCalled();
  expect(test.closed()).toBe(true);
  expect(test.stdout.listenerCount('data')).toBe(0);
  expect(test.stdout.listenerCount('end')).toBe(0);
}

afterEach(() => processMocks.spawn.mockReset());

describe.each(['baseline-posix', 'bounded-windows'] as const)('actual client/history/fidelity with %s transport', (settlement) => {
  it('preserves every byte split of Chinese, emoji, supplementary and literal replacement characters with CRLF', async () => {
    const bytes = response(2);
    const start = bytes.indexOf(Buffer.from(TEXT));
    const end = start + Buffer.byteLength(TEXT);
    for (let split = start; split <= end; split += 1) {
      const test = fixture(settlement, (message, stdout) => {
        if (message.method !== 'thread/read') return;
        stdout.emit('data', bytes.subarray(0, split));
        stdout.emit('data', bytes.subarray(split));
      });
      await exactHistory(test);
    }
  });

  it('handles several frames in one chunk and a resident server without waiting for its EOF', async () => {
    const test = fixture(settlement, (message, stdout) => {
      if (message.method === 'thread/read') {
        stdout.emit('data', Buffer.concat([Buffer.from('\n {"method":"notice"}\r\n'), response(message.id), Buffer.from('\r\n')]));
      }
    });
    await exactHistory(test);
    expect(test.terminate).toHaveBeenCalledOnce();
  });

  it('keeps separate decoders when sessions interleave incomplete code points', async () => {
    const tests = Array.from({ length: 8 }, () =>
      fixture(settlement, (message, stdout) => {
        if (message.method !== 'thread/read') return;
        const bytes = response(message.id);
        const split = bytes.indexOf(Buffer.from('汉')) + 1;
        stdout.emit('data', bytes.subarray(0, split));
        queueMicrotask(() => stdout.emit('data', bytes.subarray(split)));
      }),
    );
    await Promise.all(tests.map(exactHistory));
  });

  it.each([
    ['invalid continuation', [0xe6, 0x41, 0x89], false],
    ['overlong', [0xc0, 0xaf], false],
    ['surrogate encoding', [0xed, 0xa0, 0x80], false],
    ['above Unicode maximum', [0xf4, 0x90, 0x80, 0x80], false],
    ['truncated UTF8', [0xf0, 0x9f], true],
    ['unfinished JSON line', [0x7b, 0x22, 0x69], true],
    ['complete JSON without frame delimiter', [...Buffer.from('{"id":2,"result":{}}')], true],
  ] as const)('rejects %s without fallback or late valid success', async (_name, bytes, end) => {
    const test = fixture(settlement, (message, stdout) => {
      if (message.method !== 'thread/read') return;
      stdout.emit('data', Buffer.from(bytes));
      if (end) stdout.emit('end');
      stdout.emit('data', response(message.id));
    });
    await expect(test.reader.describeRanges({ ...boundary(), maxRanges: 10 })).rejects.toThrow('CODEX_APP_SERVER_PROTOCOL_INVALID');
    expect(test.fallback.read).not.toHaveBeenCalled();
    expect(test.closed()).toBe(true);
  });

  it('rejects admission after failure between initialize and the first request', async () => {
    const test = fixture(settlement, (message, stdout) => {
      if (message.method !== 'initialized') return;
      stdout.emit('data', Buffer.from([0xff]));
      stdout.emit('data', response(2));
    });
    await expect(test.reader.describeRanges({ ...boundary(), maxRanges: 10 })).rejects.toThrow('CODEX_APP_SERVER_PROTOCOL_INVALID');
    expect(test.writes.map(({ method }) => method)).toEqual(['initialize', 'initialized']);
    expect(test.fallback.read).not.toHaveBeenCalled();
    expect(test.closed()).toBe(true);
  });

  it.each(['invalid frame', 'unfinished UTF8'])('keeps terminal %s ahead of a queued unavailable response', async (mode) => {
    const test = fixture(settlement, (message, stdout) => {
      if (message.method !== 'thread/read') return;
      const unavailable = Buffer.from(`${JSON.stringify({ id: message.id, error: { code: -32601, message: 'unavailable' } })}\n`);
      if (mode === 'invalid frame') stdout.emit('data', Buffer.concat([unavailable, Buffer.from('{invalid-json}\n')]));
      else {
        stdout.emit('data', Buffer.concat([unavailable, Buffer.from([0xf0, 0x9f])]));
        stdout.emit('end');
      }
    });
    await expect(test.reader.describeRanges({ ...boundary(), maxRanges: 10 })).rejects.toThrow('CODEX_APP_SERVER_PROTOCOL_INVALID');
    expect(test.fallback.read).not.toHaveBeenCalled();
    expect(test.closed()).toBe(true);
  });

  it('retains the explicit unavailable reply fallback when there is no terminal protocol failure', async () => {
    const test = fixture(settlement, (message, stdout) => {
      if (message.method === 'thread/read') {
        stdout.emit('data', Buffer.from(`${JSON.stringify({ id: message.id, error: { code: -32601, message: 'unavailable' } })}\n`));
      }
    });
    const ranges = await test.reader.describeRanges({ ...boundary(), maxRanges: 10 });
    expect(ranges.ranges).toEqual([]);
    expect(test.fallback.read).toHaveBeenCalledOnce();
    expect(test.closed()).toBe(true);
  });

  it.each(['end-exit-close-abort', 'abort-close-exit-end', 'close-end-abort-exit'])('latches decoder failure before %s', async (order) => {
    const controller = new AbortController();
    const test = fixture(settlement, (message, stdout, child) => {
      if (message.method !== 'thread/read') return;
      stdout.emit('data', Buffer.from([0xff]));
      for (const event of order.split('-')) {
        if (event === 'end') stdout.emit('end');
        else if (event === 'abort') controller.abort();
        else child.emit(event, 23, null);
      }
      stdout.emit('data', response(message.id));
    });
    await expect(test.reader.describeRanges({ ...boundary(), signal: controller.signal, maxRanges: 10 })).rejects.toThrow('CODEX_APP_SERVER_PROTOCOL_INVALID');
    expect(test.fallback.read).not.toHaveBeenCalled();
    expect(test.closed()).toBe(true);
  });

  it.each(['end', 'exit', 'close'])('preserves genuine %s unavailable fallback and rejects further request admission', async (event) => {
    const test = fixture(settlement, (message, stdout, child) => {
      if (message.method !== 'initialized') return;
      if (event === 'end') stdout.emit('end');
      else child.emit(event, 23, null);
    });
    const ranges = await test.reader.describeRanges({ ...boundary(), maxRanges: 10 });
    expect(ranges.ranges).toEqual([]);
    expect(test.fallback.read).toHaveBeenCalledOnce();
    expect(test.writes.map(({ method }) => method)).toEqual(['initialize', 'initialized']);
    expect(test.closed()).toBe(true);
  });

  it('keeps both primary decoder and actual cleanup failures', async () => {
    const test = fixture(settlement, (message, stdout) => {
      if (message.method === 'thread/read') stdout.emit('data', Buffer.from([0xff]));
    });
    const close = test.terminate.getMockImplementation()!;
    const cleanupError = new Error('synthetic actual cleanup failed');
    test.terminate.mockImplementation(async (child, completion) => {
      await close(child, completion);
      throw cleanupError;
    });
    const failure: unknown = await test.reader.describeRanges({ ...boundary(), maxRanges: 10 }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toEqual([expect.objectContaining({ message: 'CODEX_APP_SERVER_PROTOCOL_INVALID' }), cleanupError]);
    expect(test.fallback.read).not.toHaveBeenCalled();
    expect(test.closed()).toBe(true);
  });
});

describe('POSIX raw budgets and cancellation', () => {
  it('releases its close listener when the original group owner settles before exact child close', async () => {
    const test = fixture('baseline-posix', (message, stdout) => {
      if (message.method === 'thread/read') stdout.emit('data', response(message.id));
    });
    test.terminate.mockImplementation(async () => undefined);
    const ranges = await test.reader.describeRanges({ ...boundary(), maxRanges: 10 });
    expect(ranges.ranges[0]?.fidelity).toBe('ORIGINAL_COMPLETE');
    expect(test.child.listenerCount('close')).toBe(0);
    expect(test.child.listenerCount('exit')).toBe(0);
    expect(test.child.listenerCount('error')).toBe(0);
    expect(test.stdout.listenerCount('end')).toBe(0);
    expect(test.stdout.listenerCount('data')).toBe(0);
  });

  it.each(['stdout', 'stderr'] as const)('keeps the original %s byte cap', async (stream) => {
    const test = fixture('baseline-posix', (message, stdout) => {
      if (message.method !== 'thread/read') return;
      (stream === 'stdout' ? stdout : test.stderr).emit('data', Buffer.alloc((stream === 'stdout' ? 64 * 1024 * 1024 : 64 * 1024) + 1));
    });
    await expect(test.reader.describeRanges({ ...boundary(), maxRanges: 10 })).rejects.toThrow(
      stream === 'stdout' ? 'CODEX_THREAD_READ_RESPONSE_TOO_LARGE' : 'CODEX_APP_SERVER_STDERR_TOO_LARGE',
    );
    expect(test.fallback.read).not.toHaveBeenCalled();
    expect(test.closed()).toBe(true);
  });

  it.each(['abort', 'deadline'])('settles an incomplete multi-byte request at the %s boundary', async (mode) => {
    const controller = new AbortController();
    const test = fixture('baseline-posix', (message, stdout) => {
      if (message.method !== 'thread/read') return;
      stdout.emit('data', Buffer.from([0xe6]));
      if (mode === 'abort') controller.abort();
    });
    await expect(test.reader.describeRanges({ ...boundary(), signal: controller.signal, deadlineAtMs: Date.now() + 50, maxRanges: 10 })).rejects.toThrow(
      mode === 'abort' ? 'CODEX_THREAD_READ_CANCELLED' : 'CODEX_THREAD_READ_DEADLINE',
    );
    expect(test.fallback.read).not.toHaveBeenCalled();
    expect(test.closed()).toBe(true);
  });
});
