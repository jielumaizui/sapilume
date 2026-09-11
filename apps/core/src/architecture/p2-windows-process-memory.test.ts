import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const processes = vi.hoisted(() => ({ spawn: vi.fn(), spawnSync: vi.fn() }));
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: processes.spawn,
  spawnSync: processes.spawnSync,
}));

import { childProcessesByCommandFragment, residentBytes } from '../../performance/process-memory.js';

const queryChildren: EventEmitter[] = [];
const pendingQueries: Promise<unknown>[] = [];

function queryChild() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    exitCode: null as number | null,
    signalCode: null,
    kill: vi.fn(() => true),
  });
  queryChildren.push(child);
  return child;
}

afterEach(async () => {
  try {
    for (const child of queryChildren.splice(0)) child.emit('close', null, 'SIGTERM');
    await Promise.allSettled(pendingQueries.splice(0));
  } finally {
    vi.useRealTimers();
    processes.spawn.mockReset();
    processes.spawnSync.mockReset();
  }
});

describe.skipIf(process.platform !== 'win32')('Windows process memory query ownership', () => {
  it('waits for close and includes stdout arriving after exit', async () => {
    const child = queryChild();
    processes.spawn.mockReturnValue(child);
    let settled = false;
    const result = residentBytes(123).finally(() => {
      settled = true;
    });
    pendingQueries.push(result);
    void result.catch(() => undefined);
    child.stdout.emit('data', Buffer.from('12'));
    child.exitCode = 0;
    child.emit('exit', 0, null);
    await Promise.resolve();
    expect(settled).toBe(false);
    child.stdout.emit('data', Buffer.from('34'));
    child.emit('close', 0, null);
    await expect(result).resolves.toBe(1234);
    expect(child.kill).not.toHaveBeenCalled();
    expect(child.stdout.listenerCount('data')).toBe(0);
    expect(processes.spawn.mock.calls[0]?.[2].env.SAPILUME_RSS_PID).toBe('123');
  });

  it.each(['', 'NaN', '-1', '1e3'])('rejects invalid sample %j after close', async (output) => {
    const child = queryChild();
    processes.spawn.mockReturnValue(child);
    const result = residentBytes(123);
    pendingQueries.push(result);
    void result.catch(() => undefined);
    child.stdout.emit('data', Buffer.from(output));
    child.emit('close', 0, null);
    await expect(result).rejects.toThrow('invalid Core RSS sample');
  });

  it.each(['timeout', 'output', 'cancel'] as const)('bounds %s and retains an unreaped child until late close', async (mode) => {
    vi.useFakeTimers();
    const child = queryChild();
    const killError = new Error('kill failed');
    child.kill.mockImplementation(() => {
      throw killError;
    });
    processes.spawn.mockReturnValue(child);
    const controller = new AbortController();
    const result = residentBytes(123, controller.signal).catch((error: unknown) => error);
    pendingQueries.push(result);
    if (mode === 'timeout') await vi.advanceTimersByTimeAsync(5_000);
    else if (mode === 'output') child.stdout.emit('data', Buffer.alloc(1024 * 1024 + 1));
    else controller.abort();
    await vi.advanceTimersByTimeAsync(1_000);
    const failure = await result;
    expect(failure).toBeInstanceOf(AggregateError);
    const errors = (failure as AggregateError).errors as Error[];
    expect(errors[0]?.message).toBe(
      mode === 'timeout'
        ? 'Windows RSS query timed out'
        : mode === 'output'
          ? 'Windows RSS query output exceeded its byte limit'
          : 'Windows RSS query cancelled',
    );
    expect(errors[1]).toBe(killError);
    expect(errors[2]?.message).toBe('Windows RSS query child did not close');
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(child.listenerCount('close')).toBe(1);
    child.emit('error', new Error('late child error'));
    child.emit('close', null, 'SIGKILL');
    expect(child.listenerCount('error')).toBe(0);
    expect(child.stdout.listenerCount('data')).toBe(0);
  });

  it('rejects cancellation before creating a query process', async () => {
    await expect(residentBytes(123, AbortSignal.abort())).rejects.toThrow('Windows RSS query cancelled');
    expect(processes.spawn).not.toHaveBeenCalled();
  });

  it('bounds synchronous CIM and preserves the launch failure cause', () => {
    const cause = new Error('query timeout');
    processes.spawnSync.mockReturnValue({ error: cause, status: null });
    expect(() => childProcessesByCommandFragment(123, 'worker')).toThrow(expect.objectContaining({ cause }));
    expect(processes.spawnSync.mock.calls[0]?.[2]).toMatchObject({ timeout: 5_000, maxBuffer: 1024 * 1024 });
  });
});
