import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { observeDatabaseBackupProcess, parseDatabaseBackupMessage } from './database-backup-process.js';
import { DatabaseChildUnreapedError } from './database-child-process-supervisor.js';

class FakeBackupChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly kill = vi.fn(() => true);
  connected = true;
  readonly send = vi.fn((_message: unknown, callback: (error: Error | null) => void) => {
    callback(null);
    return true;
  });

  ready(): void {
    this.emit('message', { schema: 'SQLITE_CHILD_CONTROL_V1', owner: 'BACKUP', type: 'READY' });
  }

  close(code: number): void {
    this.exitCode = code;
    this.emit('close', code, null);
  }
}

const observations = new Map<FakeBackupChild, Promise<void>>();

afterEach(async () => {
  const pending = [...observations];
  observations.clear();
  for (const [child] of pending) if (child.exitCode === null) child.close(0);
  await Promise.allSettled(pending.map(([, observed]) => observed));
});

function start(
  child: FakeBackupChild,
  onResourceUsage = vi.fn(),
  onProgress: ((progress: { totalPages: number; remainingPages: number }) => void) | undefined = undefined,
): Promise<void> {
  const observed = observeDatabaseBackupProcess(
    child as unknown as ChildProcess,
    {
      onProgress,
      onResourceUsage,
    },
    1_000,
  );
  child.ready();
  if (process.platform === 'win32') {
    observations.set(child, observed);
    void observed.catch(() => undefined);
  }
  return observed;
}

it('requires exactly one terminal complete message plus exit zero', async () => {
  const child = new FakeBackupChild();
  const resourceUsage = vi.fn();
  const backup = start(child, resourceUsage);
  child.emit('message', { type: 'progress', totalPages: 4, remainingPages: 2 });
  child.emit('message', { type: 'complete', peakResidentBytes: 2048 });
  expect(resourceUsage).not.toHaveBeenCalled();
  child.close(0);

  await expect(backup).resolves.toBeUndefined();
  expect(resourceUsage).toHaveBeenCalledExactlyOnceWith(2048);
  expect(child.kill).not.toHaveBeenCalled();
});

it('rejects exit zero when the child omits its complete message', async () => {
  const child = new FakeBackupChild();
  const backup = start(child);
  child.emit('message', { type: 'progress', totalPages: 4, remainingPages: 0 });
  child.close(0);

  await expect(backup).rejects.toThrow('SQLITE_BACKUP_PROCESS_PROTOCOL_INCOMPLETE');
});

it('kills and reaps a child that duplicates its terminal complete message', async () => {
  const child = new FakeBackupChild();
  const backup = start(child);
  child.emit('message', { type: 'complete', peakResidentBytes: 1024 });
  child.emit('message', { type: 'complete', peakResidentBytes: 1024 });
  expect(child.kill).toHaveBeenCalledOnce();
  child.close(0);

  await expect(backup).rejects.toThrow('SQLITE_BACKUP_PROCESS_PROTOCOL_INVALID');
});

it('rejects a complete message when the reaped child exits nonzero', async () => {
  const child = new FakeBackupChild();
  const resourceUsage = vi.fn();
  const backup = start(child, resourceUsage);
  child.emit('message', { type: 'complete', peakResidentBytes: 1024 });
  child.close(1);

  await expect(backup).rejects.toThrow('SQLITE_BACKUP_PROCESS_FAILED: 1');
  expect(resourceUsage).not.toHaveBeenCalled();
});

it('rejects extra keys while accepting a valid SQLite backup restart sequence', async () => {
  const extra = new FakeBackupChild();
  const extraResult = start(extra);
  extra.emit('message', { type: 'progress', totalPages: 4, remainingPages: 3, extra: true });
  extra.close(0);
  await expect(extraResult).rejects.toThrow('SQLITE_BACKUP_PROCESS_PROTOCOL_INVALID');

  const restarted = new FakeBackupChild();
  const progress = vi.fn();
  const restartedResult = start(restarted, vi.fn(), progress);
  restarted.emit('message', { type: 'progress', totalPages: 4, remainingPages: 2 });
  restarted.emit('message', { type: 'progress', totalPages: 5, remainingPages: 4 });
  restarted.emit('message', { type: 'complete', peakResidentBytes: 1024 });
  restarted.close(0);
  await expect(restartedResult).resolves.toBeUndefined();
  expect(progress.mock.calls).toEqual([[{ totalPages: 4, remainingPages: 2 }], [{ totalPages: 5, remainingPages: 4 }]]);
});

it('rejects non-positive peak RSS and every invalid progress bound', () => {
  expect(() => parseDatabaseBackupMessage({ type: 'complete', peakResidentBytes: 0 })).toThrow('SQLITE_BACKUP_PROCESS_PROTOCOL_INVALID');
  expect(() => parseDatabaseBackupMessage({ type: 'progress', totalPages: 4, remainingPages: 5 })).toThrow('SQLITE_BACKUP_PROCESS_PROTOCOL_INVALID');
  expect(() => parseDatabaseBackupMessage({ type: 'progress', totalPages: 4, remainingPages: -1 })).toThrow('SQLITE_BACKUP_PROCESS_PROTOCOL_INVALID');
  expect(() => parseDatabaseBackupMessage({ type: 'progress', totalPages: 4, remainingPages: 2, extra: true })).toThrow(
    'SQLITE_BACKUP_PROCESS_PROTOCOL_INVALID',
  );
});

it('does not equate a backup kill request with process settlement', async () => {
  vi.useFakeTimers();
  const child = new FakeBackupChild();
  try {
    const observed = observeDatabaseBackupProcess(child as unknown as ChildProcess, { onProgress: undefined, onResourceUsage: undefined }, 10, 50);
    let outcomeSettled = false;
    void observed.catch(() => {
      outcomeSettled = true;
    });

    await vi.advanceTimersByTimeAsync(10);
    expect(child.kill).toHaveBeenCalledOnce();
    expect(outcomeSettled).toBe(false);
    child.close(0);
    await expect(observed).rejects.toThrow('SQLITE_BACKUP_PROCESS_TIMEOUT');
  } finally {
    if (process.platform === 'win32' && child.exitCode === null) child.close(0);
    vi.useRealTimers();
  }
});

it('returns a bounded backup failure with an exact late-reap fence', async () => {
  vi.useFakeTimers();
  const child = new FakeBackupChild();
  try {
    const observed = observeDatabaseBackupProcess(child as unknown as ChildProcess, { onProgress: undefined, onResourceUsage: undefined }, 10, 50);
    const outcome = observed.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(60);

    const error = await outcome;
    expect(error).toBeInstanceOf(DatabaseChildUnreapedError);
    expect(error).toMatchObject({ message: 'SQLITE_BACKUP_PROCESS_UNREAPED' });
    let reaped = false;
    void (error as DatabaseChildUnreapedError).settlement.then(() => {
      reaped = true;
    });
    await Promise.resolve();
    expect(reaped).toBe(false);

    child.close(0);
    await Promise.resolve();
    expect(reaped).toBe(true);
  } finally {
    if (process.platform === 'win32' && child.exitCode === null) child.close(0);
    vi.useRealTimers();
  }
});
