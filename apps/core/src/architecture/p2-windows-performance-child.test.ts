import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const transport = vi.hoisted(() => ({ spawn: vi.fn(), createServer: vi.fn(), createConnection: vi.fn(), request: vi.fn() }));
vi.mock('node:child_process', async (original) => ({ ...(await original<typeof import('node:child_process')>()), spawn: transport.spawn }));
vi.mock('node:net', async (original) => ({
  ...(await original<typeof import('node:net')>()),
  createServer: transport.createServer,
  createConnection: transport.createConnection,
}));
vi.mock('node:http', async (original) => ({ ...(await original<typeof import('node:http')>()), request: transport.request }));

import { startIsolatedCore } from '../../performance/read-model-performance-runtime.js';

const children: EventEmitter[] = [];
const pending: Promise<unknown>[] = [];

function controlledChild(startupError?: Error) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    exitCode: null as number | null,
    signalCode: null,
    kill: vi.fn(() => true),
    send: vi.fn((_message: unknown, callback: (error: Error | null) => void) => callback(null)),
  });
  children.push(child);
  transport.spawn.mockImplementation(() => {
    queueMicrotask(() => {
      if (startupError !== undefined) child.emit('error', startupError);
      else child.emit('message', { kind: 'ready', canonicalUrl: 'http://127.0.0.1:12345', openUrl: 'http://127.0.0.1:12345/#sapilume-bootstrap=synthetic' });
    });
    return child;
  });
  return child;
}

beforeEach(() => {
  vi.useFakeTimers();
  transport.createServer.mockImplementation(() =>
    Object.assign(new EventEmitter(), {
      listen: (_port: number, _host: string, callback: () => void) => callback(),
      address: () => ({ port: 12345 }),
      close: (callback: () => void) => callback(),
    }),
  );
  transport.createConnection.mockImplementation(() => {
    const socket = Object.assign(new EventEmitter(), { destroy: vi.fn() });
    socket.destroy.mockImplementation(() => queueMicrotask(() => socket.emit('close', false)));
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  });
  transport.request.mockImplementation((_options: unknown, callback: (response: EventEmitter) => void) => {
    const request = Object.assign(new EventEmitter(), {
      end: () =>
        queueMicrotask(() => {
          const response = Object.assign(new EventEmitter(), { statusCode: 200 });
          callback(response);
          response.emit('data', Buffer.from(JSON.stringify({ sessionToken: 'synthetic', csrfToken: 'synthetic' })));
          response.emit('end');
        }),
    });
    return request;
  });
});

afterEach(async () => {
  try {
    for (const result of transport.createConnection.mock.results) {
      if (result.type === 'return') (result.value as EventEmitter).emit('close', false);
    }
    for (const child of children.splice(0)) child.emit('close', 0, null);
    await vi.advanceTimersByTimeAsync(5);
    await Promise.allSettled(pending.splice(0));
  } finally {
    for (const mock of Object.values(transport)) mock.mockReset();
    vi.useRealTimers();
  }
});

describe('performance startup diagnostics shared by Windows and macOS', () => {
  it('retains the last startup phase and a bounded stderr tail at the unchanged deadline', async () => {
    const child = controlledChild();
    transport.spawn.mockImplementation(() => {
      queueMicrotask(() => {
        child.emit('message', { kind: 'startup-phase', phase: 'start-core' });
        child.emit('message', { kind: 'startup-phase', phase: 'unrecognized' });
        child.stderr.emit('data', Buffer.from('discarded-prefix' + 'x'.repeat(32 * 1024) + 'retained-tail'));
      });
      return child;
    });
    child.kill.mockImplementation(() => {
      queueMicrotask(() => {
        child.exitCode = 0;
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      });
      return true;
    });
    const failure = startIsolatedCore('synthetic-hot-sample-42').catch((error: unknown) => error);
    pending.push(failure);
    await vi.advanceTimersByTimeAsync(15_000);
    const error = (await failure) as Error;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('isolated Core startup timed out');
    const details = JSON.parse(error.message.slice(error.message.indexOf('{')));
    expect(details).toMatchObject({ phase: 'start-core', dataDir: 'synthetic-hot-sample-42', elapsedMs: 15_000, port: 12345 });
    expect(details.boundAtMs).toEqual(expect.any(Number));
    expect(Buffer.byteLength(details.stderrTail)).toBe(16 * 1024);
    expect(details.stderrTail.endsWith('retained-tail')).toBe(true);
    expect(details.stderrTail).not.toContain('discarded-prefix');
    expect(transport.spawn.mock.calls[0]?.[2].stdio).toEqual(['ignore', 'ignore', 'pipe', 'ipc']);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe.skipIf(process.platform !== 'win32')('controlled Windows performance child settlement', () => {
  it('waits for the successful bind socket to close before bootstrapping', async () => {
    const child = controlledChild();
    const socket = Object.assign(new EventEmitter(), { destroy: vi.fn() });
    transport.createConnection.mockReturnValueOnce(socket);
    const starting = startIsolatedCore('D:\\synthetic-performance');
    pending.push(starting);
    void starting.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    socket.emit('connect');
    await Promise.resolve();
    expect(socket.destroy).toHaveBeenCalledTimes(1);
    expect(transport.request).not.toHaveBeenCalled();
    socket.emit('close', false);
    const core = await starting;
    const closing = core.close();
    pending.push(closing);
    void closing.catch(() => undefined);
    child.emit('close', 0, null);
    await closing;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('closes a failed bind socket before scheduling another probe', async () => {
    const child = controlledChild();
    const socket = Object.assign(new EventEmitter(), { destroy: vi.fn() });
    transport.createConnection.mockReturnValueOnce(socket);
    const starting = startIsolatedCore('D:\\synthetic-performance');
    pending.push(starting);
    void starting.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    socket.emit('error', new Error('synthetic connection refused'));
    await vi.advanceTimersByTimeAsync(5);
    expect(transport.createConnection).toHaveBeenCalledTimes(1);
    socket.emit('close', true);
    await vi.advanceTimersByTimeAsync(5);
    const core = await starting;
    expect(transport.createConnection).toHaveBeenCalledTimes(2);
    const closing = core.close();
    pending.push(closing);
    void closing.catch(() => undefined);
    child.emit('close', 0, null);
    await closing;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits past exit for close and shares repeated close calls', async () => {
    const child = controlledChild();
    const starting = startIsolatedCore('D:\\synthetic-performance');
    pending.push(starting);
    void starting.catch(() => undefined);
    const core = await starting;
    const closing = core.close();
    pending.push(closing);
    void closing.catch(() => undefined);
    expect(core.close()).toBe(closing);
    let settled = false;
    void closing.then(
      () => {
        settled = true;
      },
      () => undefined,
    );
    child.exitCode = 0;
    child.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    child.emit('close', 0, null);
    await closing;
    expect(child.send).toHaveBeenCalledTimes(1);
    expect(child.kill).not.toHaveBeenCalled();
    expect(child.listenerCount('error')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports an already-exited child that never closes', async () => {
    const child = controlledChild();
    const starting = startIsolatedCore('D:\\synthetic-performance');
    pending.push(starting);
    void starting.catch(() => undefined);
    const core = await starting;
    child.exitCode = 0;
    child.emit('exit', 0, null);
    const failure = core.close().catch((error: unknown) => error);
    pending.push(failure);
    void failure.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await failure).toMatchObject({ message: 'isolated Core child did not close' });
    expect(child.send).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
    expect(child.listenerCount('close')).toBe(1);
    child.emit('error', new Error('late child error'));
    child.emit('close', 0, null);
    expect(child.listenerCount('error')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retains an IPC close error even when fallback termination closes the child', async () => {
    const child = controlledChild();
    const starting = startIsolatedCore('D:\\synthetic-performance');
    pending.push(starting);
    void starting.catch(() => undefined);
    const core = await starting;
    const sendError = new Error('synthetic IPC failure');
    child.send.mockImplementation((_message, callback) => callback(sendError));
    const closing = core.close();
    pending.push(closing);
    void closing.catch(() => undefined);
    child.emit('close', 0, null);
    await expect(closing).rejects.toBe(sendError);
    expect(child.kill.mock.calls).toEqual([['SIGTERM']]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves startup failure and failed termination instead of returning the first error alone', async () => {
    const primary = new Error('synthetic startup failure');
    const killError = new Error('synthetic kill failure');
    const child = controlledChild(primary);
    child.kill.mockImplementation(() => {
      throw killError;
    });
    const failure = startIsolatedCore('D:\\synthetic-performance').catch((error: unknown) => error);
    pending.push(failure);
    void failure.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await failure;
    expect(result).toBeInstanceOf(AggregateError);
    const [startup, cleanup] = (result as AggregateError).errors as unknown[];
    expect(startup).toBe(primary);
    expect(cleanup).toBeInstanceOf(AggregateError);
    expect((cleanup as AggregateError).errors).toContain(killError);
    expect((cleanup as AggregateError).errors.at(-1)).toMatchObject({ message: 'isolated Core child did not close' });
    expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    child.emit('close', null, 'SIGKILL');
    expect(child.listenerCount('error')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
