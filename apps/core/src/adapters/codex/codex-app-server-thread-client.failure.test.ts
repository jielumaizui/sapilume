import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const processMocks = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: processMocks.spawn,
}));

import { CodexAppServerClient } from './codex-app-server-client.js';

function settleWithin<T>(completion: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('controlled app-server completion hard fence expired')), timeoutMs);
    void completion.then(
      (result) => {
        clearTimeout(timer);
        resolve(result);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function controlledAppServer(readResponse?: (stdout: EventEmitter, id: number | undefined) => void): {
  readonly child: EventEmitter & Record<string, unknown>;
  readonly requestWrites: () => number;
} {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const stdin = new EventEmitter() as EventEmitter & Record<string, unknown>;
  let requests = 0;
  stdin['write'] = vi.fn((text: string, _encoding: string, callback: (error?: Error | null) => void) => {
    const message = JSON.parse(text) as { readonly id?: number; readonly method?: string };
    callback(null);
    if (message.method === 'initialize') {
      stdout.emit('data', Buffer.from(`${JSON.stringify({ id: message.id, result: {} })}\n`));
    } else if (message.method === 'initialized') {
      if (readResponse === undefined) stdout.emit('data', Buffer.from('{invalid-json}\n'));
    } else {
      requests += 1;
      readResponse?.(stdout, message.id);
    }
    return true;
  });
  stdin['end'] = vi.fn(() => {
    queueMicrotask(() => child.emit('close', 0, null));
  });
  Object.assign(child, {
    stdout,
    stderr,
    stdin,
    pid: 44_001,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => true),
  });
  return { child, requestWrites: () => requests };
}

afterEach(() => {
  processMocks.spawn.mockReset();
  vi.restoreAllMocks();
});

describe('bounded Windows Codex app-server terminal admission', () => {
  it.each(['stdout', 'stderr'] as const)('keeps the raw byte limit for %s and closes after rejection', async (stream) => {
    const fixture = controlledAppServer((stdout) => {
      const output = stream === 'stdout' ? stdout : (fixture.child['stderr'] as EventEmitter);
      output.emit('data', Buffer.alloc((stream === 'stdout' ? 64 * 1024 * 1024 : 64 * 1024) + 1));
    });
    processMocks.spawn.mockReturnValue(fixture.child);
    let closed = false;
    const client = new CodexAppServerClient({
      executable: 'synthetic.exe',
      codexHome: 'C:\\synthetic-codex-home',
      processLifecycle: {
        detached: false,
        sessionSettlement: 'bounded-windows',
        terminate: async (child, completion) => {
          child.stdin.end();
          await completion;
          closed = true;
        },
      },
    });
    await expect(
      settleWithin(client.read({ nativeSessionId: 'byte-cap', signal: new AbortController().signal, deadlineAtMs: Date.now() + 5_000 }), 500),
    ).rejects.toThrow(stream === 'stdout' ? 'CODEX_THREAD_READ_RESPONSE_TOO_LARGE' : 'CODEX_APP_SERVER_STDERR_TOO_LARGE');
    expect(closed).toBe(true);
    expect((fixture.child['stdout'] as EventEmitter).listenerCount('end')).toBe(0);
  });

  it.each(['split text', 'invalid bytes', 'unfinished bytes'] as const)('handles UTF-8 transport: %s', async (mode) => {
    const text = '中文😀𠮷';
    const fixture = controlledAppServer((stdout, id) => {
      if (mode === 'split text') {
        const bytes = Buffer.from(`${JSON.stringify({ id, result: { text } })}\n`);
        for (let offset = 0; offset < bytes.length; offset += 1) stdout.emit('data', bytes.subarray(offset, offset + 1));
      } else {
        stdout.emit('data', Buffer.from(mode === 'invalid bytes' ? [0xff] : [0xf0, 0x9f]));
        stdout.emit('end');
      }
    });
    processMocks.spawn.mockReturnValue(fixture.child);
    const client = new CodexAppServerClient({
      executable: 'synthetic.exe',
      codexHome: 'C:\\synthetic-codex-home',
      processLifecycle: {
        detached: false,
        sessionSettlement: 'bounded-windows',
        terminate: async (child, closed) => {
          child.stdin.end();
          await closed;
        },
      },
    });
    const completion = settleWithin(client.read({ nativeSessionId: 'utf8', signal: new AbortController().signal, deadlineAtMs: Date.now() + 5_000 }), 500);
    if (mode === 'split text') await expect(completion).resolves.toEqual({ text });
    else await expect(completion).rejects.toThrow('CODEX_APP_SERVER_PROTOCOL_INVALID');
    expect(fixture.requestWrites()).toBe(1);
    expect((fixture.child['stdout'] as EventEmitter).listenerCount('end')).toBe(0);
    expect(fixture.child.listenerCount('close')).toBe(0);
  });

  it('does not register or write a request after initialized transport becomes terminal', async () => {
    const fixture = controlledAppServer();
    processMocks.spawn.mockReturnValue(fixture.child);
    const client = new CodexAppServerClient({
      executable: 'synthetic.exe',
      codexHome: 'C:\\synthetic-codex-home',
      processLifecycle: {
        detached: false,
        sessionSettlement: 'bounded-windows',
        terminate: async (child, closed) => {
          child.stdin.end();
          await closed;
        },
      },
    });

    await expect(
      settleWithin(client.read({ nativeSessionId: 'must-not-register', signal: new AbortController().signal, deadlineAtMs: Date.now() + 5_000 }), 500),
    ).rejects.toThrow('CODEX_APP_SERVER_PROTOCOL_INVALID');
    expect(fixture.requestWrites()).toBe(0);
    expect((fixture.child['stdout'] as EventEmitter).listenerCount('data')).toBe(0);
    expect(fixture.child.listenerCount('close')).toBe(0);
  });
});
