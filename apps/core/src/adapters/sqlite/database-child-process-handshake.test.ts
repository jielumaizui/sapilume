import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { observeDatabaseBackupProcess } from './database-backup-process.js';
import { observeDatabaseCheckpointProcess } from './database-checkpoint-process.js';
import { databaseChildControlFrame } from './database-child-process-contract.js';
import { createDatabaseChildProcessIpcLifecycle } from './database-child-process-entry-lifecycle.js';
import { observeDatabaseChild, DatabaseChildUnreapedError } from './database-child-process-supervisor.js';

class Channel extends EventEmitter {
  connected = true;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly kill = vi.fn(() => true);
  readonly exit = vi.fn();
  readonly disconnect = vi.fn();
  readonly send = vi.fn((_frame: unknown, callback: (error: Error | null) => void) => {
    callback(null);
    return true;
  });
  close(): void {
    this.exitCode = 0;
    this.emit('close', 0, null);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('keeps SQLite entry admission pending until the exact START and refuses duplicate or foreign control frames', async () => {
  for (const owner of ['BACKUP', 'CHECKPOINT'] as const) {
    const channel = new Channel();
    const ipc = createDatabaseChildProcessIpcLifecycle(owner, channel as unknown as NodeJS.Process);
    try {
      const opened = vi.fn();
      const admission = ipc.waitForStart().then(opened);
      await Promise.resolve();
      expect(channel.send).toHaveBeenCalledWith(databaseChildControlFrame(owner, 'READY'), expect.any(Function));
      expect(opened).not.toHaveBeenCalled();
      expect(() => ipc.sendProgress({ type: 'progress' })).toThrow('SQLITE_CHILD_START_REQUIRED');
      channel.emit('message', databaseChildControlFrame(owner, 'START'));
      await admission;
      expect(opened).toHaveBeenCalledOnce();
      channel.emit('message', databaseChildControlFrame(owner, 'START'));
      expect(() => ipc.assertParentConnected()).toThrow('SQLITE_CHILD_CONTROL_PROTOCOL_INVALID');
    } finally {
      ipc.close();
    }
  }
  const channel = new Channel();
  const ipc = createDatabaseChildProcessIpcLifecycle('BACKUP', channel as unknown as NodeJS.Process);
  const admission = ipc.waitForStart();
  channel.emit('message', { ...databaseChildControlFrame('CHECKPOINT', 'START'), extra: true });
  await expect(admission).rejects.toThrow('SQLITE_CHILD_CONTROL_PROTOCOL_INVALID');
  ipc.close();
  expect(channel.listenerCount('message')).toBe(0);
});

it('persists synchronous admission before START and retains the original complete and close protocol', async () => {
  const child = new Channel();
  const onMessage = vi.fn();
  let persisted = false;
  child.send.mockImplementation((_frame, callback) => {
    expect(persisted).toBe(true);
    callback(null);
    return true;
  });
  const observed = observeDatabaseChild({
    child: child as unknown as ChildProcess,
    owner: 'BACKUP',
    timeoutMs: 1_000,
    beforeStart: () => {
      expect(child.send).not.toHaveBeenCalled();
      persisted = true;
    },
    onMessage,
    onClose: () => 'closed',
  });
  child.emit('message', databaseChildControlFrame('BACKUP', 'READY'));
  expect(child.send).toHaveBeenCalledExactlyOnceWith(databaseChildControlFrame('BACKUP', 'START'), expect.any(Function));
  child.emit('message', { type: 'complete' });
  expect(onMessage).toHaveBeenCalledExactlyOnceWith({ type: 'complete' });
  child.close();
  await expect(observed).resolves.toBe('closed');
});

it('includes synchronous durability time in the original deadline before sending START', async () => {
  vi.useFakeTimers();
  const child = new Channel();
  let clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  const observed = observeDatabaseChild({
    child: child as unknown as ChildProcess,
    owner: 'BACKUP',
    timeoutMs: 10,
    settlementGraceMs: 20,
    beforeStart: () => {
      clock = 11;
    },
    onMessage: vi.fn(),
    onClose: vi.fn(),
  });
  const outcome = observed.catch((error: unknown) => error);
  child.emit('message', databaseChildControlFrame('BACKUP', 'READY'));
  expect(child.send).not.toHaveBeenCalled();
  expect(child.kill).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(20);
  const failure = await outcome;
  expect(failure).toBeInstanceOf(DatabaseChildUnreapedError);
  expect(failure.initialFailure.message).toBe('SQLITE_BACKUP_PROCESS_TIMEOUT');
  child.emit('message', databaseChildControlFrame('BACKUP', 'READY'));
  expect(child.send).not.toHaveBeenCalled();
  child.close();
  await expect(failure.settlement).resolves.toBeUndefined();
});

it('does not admit on a failed durable write, and preserves the actual failure through close', async () => {
  const child = new Channel();
  const failure = new AggregateError([new Error('CAS_FAILED'), new Error('FSYNC_FAILED')], 'durability');
  const observed = observeDatabaseChild({
    child: child as unknown as ChildProcess,
    owner: 'BACKUP',
    timeoutMs: 1_000,
    beforeStart: () => {
      throw failure;
    },
    onMessage: vi.fn(),
    onClose: vi.fn(),
  });
  child.emit('message', databaseChildControlFrame('BACKUP', 'READY'));
  expect(child.send).not.toHaveBeenCalled();
  expect(child.kill).toHaveBeenCalledOnce();
  child.close();
  await expect(observed).rejects.toBe(failure);
});

it.each(['BACKUP', 'CHECKPOINT'] as const)('rejects %s content before READY and duplicate READY after START', async (owner) => {
  for (const earlyContent of [true, false]) {
    const child = new Channel();
    const onMessage = vi.fn();
    const observed = observeDatabaseChild({
      child: child as unknown as ChildProcess,
      owner,
      timeoutMs: 1_000,
      onMessage,
      onClose: vi.fn(),
    });
    if (!earlyContent) child.emit('message', databaseChildControlFrame(owner, 'READY'));
    child.emit('message', earlyContent ? { type: 'complete' } : databaseChildControlFrame(owner, 'READY'));
    expect(child.kill).toHaveBeenCalledOnce();
    expect(onMessage).not.toHaveBeenCalled();
    expect(child.send).toHaveBeenCalledTimes(earlyContent ? 0 : 1);
    child.close();
    await expect(observed).rejects.toThrow('SQLITE_CHILD_CONTROL_PROTOCOL_INVALID');
  }
});

it.each(['BACKUP', 'CHECKPOINT'] as const)('preserves %s abnormal exit classification before READY', async (owner) => {
  for (const [code, signal] of [
    [1, null],
    [64, null],
    [null, 'SIGTERM'],
    [0, null],
  ] as const) {
    const child = new Channel();
    const observed =
      owner === 'BACKUP'
        ? observeDatabaseBackupProcess(child as unknown as ChildProcess, { onProgress: undefined, onResourceUsage: undefined })
        : observeDatabaseCheckpointProcess(child as unknown as ChildProcess, 'PASSIVE');
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('close', code, signal);
    await expect(observed).rejects.toThrow(
      signal !== null
        ? `SQLITE_${owner}_PROCESS_TERMINATED: ${signal}`
        : code === 0
          ? 'SQLITE_CHILD_CONTROL_PROTOCOL_INCOMPLETE'
          : `SQLITE_${owner}_PROCESS_FAILED: ${code}`,
    );
  }
});
