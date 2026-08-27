import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const processMocks = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: processMocks.spawn,
}));

import { CodexAppServerThreadClient } from './codex-app-server-thread-client.js';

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

function controlledAppServer(): {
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
      stdout.emit('data', Buffer.from('{invalid-json}\n'));
    } else {
      requests += 1;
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
  it('does not register or write a request after initialized transport becomes terminal', async () => {
    const fixture = controlledAppServer();
    processMocks.spawn.mockReturnValue(fixture.child);
    const client = new CodexAppServerThreadClient({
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
