import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import {
  closeDatabaseChildResourceAfterFailure,
  createDatabaseChildProcessIpcLifecycle,
  DATABASE_CHILD_PARENT_DISCONNECT_DEADLINE_MS,
} from './database-child-process-entry-lifecycle.js';

class FakeIpcProcess extends EventEmitter {
  connected = true;
  exitCode: string | number | undefined;
  readonly messages: unknown[] = [];
  readonly callbacks: Array<(error: Error | null) => void> = [];
  readonly disconnect = vi.fn(() => {
    this.connected = false;
  });
  readonly exit = vi.fn((_code?: number) => undefined as never);

  readonly send = vi.fn((message: unknown, callback?: (error: Error | null) => void) => {
    this.messages.push(message);
    if (callback !== undefined) this.callbacks.push(callback);
    return true;
  });
}

afterEach(() => {
  vi.useRealTimers();
});

it('preserves the child operation primary before its attempted close failure', () => {
  const primary = new Error('CHILD_OPERATION_FAILED');
  const closeFailure = new Error('CHILD_DATABASE_CLOSE_FAILED');
  const close = vi.fn(() => {
    throw closeFailure;
  });
  let failure: unknown;
  try {
    closeDatabaseChildResourceAfterFailure({ close }, primary);
  } catch (error) {
    failure = error;
  }
  expect(close).toHaveBeenCalledOnce();
  expect(failure).toBeInstanceOf(AggregateError);
  expect((failure as AggregateError).errors).toEqual([primary, closeFailure]);
});

it('keeps one progress send in flight, coalesces to the latest update, then sends one terminal receipt', async () => {
  const channel = new FakeIpcProcess();
  const lifecycle = createDatabaseChildProcessIpcLifecycle('BACKUP', channel as unknown as NodeJS.Process);
  try {
    const started = lifecycle.waitForStart();
    expect(channel.messages.shift()).toEqual({ schema: 'SQLITE_CHILD_CONTROL_V1', owner: 'BACKUP', type: 'READY' });
    channel.callbacks.shift()!(null);
    channel.emit('message', { schema: 'SQLITE_CHILD_CONTROL_V1', owner: 'BACKUP', type: 'START' });
    await started;
    lifecycle.sendProgress({ type: 'progress', remainingPages: 9 });
    lifecycle.sendProgress({ type: 'progress', remainingPages: 8 });
    lifecycle.sendProgress({ type: 'progress', remainingPages: 7 });
    expect(channel.messages).toEqual([{ type: 'progress', remainingPages: 9 }]);

    const completion = lifecycle.complete({ type: 'complete', peakResidentBytes: 1024 });
    channel.callbacks.shift()!(null);
    expect(channel.messages).toEqual([
      { type: 'progress', remainingPages: 9 },
      { type: 'progress', remainingPages: 7 },
    ]);
    channel.callbacks.shift()!(null);
    await Promise.resolve();
    expect(channel.messages).toEqual([
      { type: 'progress', remainingPages: 9 },
      { type: 'progress', remainingPages: 7 },
      { type: 'complete', peakResidentBytes: 1024 },
    ]);
    channel.callbacks.shift()!(null);
    await completion;
    expect(channel.disconnect).toHaveBeenCalledOnce();
    expect(channel.listenerCount('disconnect')).toBe(0);
  } finally {
    lifecycle.close();
  }
});

it('rejects a concurrent terminal before either send can duplicate the protocol receipt', async () => {
  const channel = new FakeIpcProcess();
  const lifecycle = createDatabaseChildProcessIpcLifecycle('BACKUP', channel as unknown as NodeJS.Process);
  try {
    const started = lifecycle.waitForStart();
    expect(channel.messages.shift()).toEqual({ schema: 'SQLITE_CHILD_CONTROL_V1', owner: 'BACKUP', type: 'READY' });
    channel.callbacks.shift()!(null);
    channel.emit('message', { schema: 'SQLITE_CHILD_CONTROL_V1', owner: 'BACKUP', type: 'START' });
    await started;
    const first = lifecycle.complete({ type: 'complete', peakResidentBytes: 1024 });
    await expect(lifecycle.complete({ type: 'complete', peakResidentBytes: 2048 })).rejects.toThrow('SQLITE_CHILD_TERMINAL_DUPLICATE');
    await Promise.resolve();
    expect(channel.messages).toEqual([{ type: 'complete', peakResidentBytes: 1024 }]);
    channel.callbacks.shift()!(null);
    await first;
  } finally {
    lifecycle.close();
  }
});

it('sets the disconnect failure immediately and forces a bounded exit only at the deadline', async () => {
  vi.useFakeTimers();
  const channel = new FakeIpcProcess();
  const lifecycle = createDatabaseChildProcessIpcLifecycle('BACKUP', channel as unknown as NodeJS.Process);
  try {
    channel.connected = false;
    channel.emit('disconnect');
    expect(channel.exitCode).toBe(70);
    expect(() => lifecycle.sendProgress({ type: 'progress' })).toThrow('SQLITE_CHILD_PARENT_DISCONNECTED');
    await vi.advanceTimersByTimeAsync(DATABASE_CHILD_PARENT_DISCONNECT_DEADLINE_MS - 1);
    expect(channel.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(channel.exit).toHaveBeenCalledExactlyOnceWith(70);
  } finally {
    lifecycle.close();
    expect(channel.listenerCount('disconnect')).toBe(0);
  }
});

it('arms the same bounded exit when the parent disconnected before lifecycle construction', async () => {
  vi.useFakeTimers();
  const channel = new FakeIpcProcess();
  channel.connected = false;
  const lifecycle = createDatabaseChildProcessIpcLifecycle('BACKUP', channel as unknown as NodeJS.Process);
  try {
    expect(channel.exitCode).toBe(70);
    expect(() => lifecycle.sendProgress({ type: 'progress' })).toThrow('SQLITE_CHILD_PARENT_DISCONNECTED');
    expect(channel.listenerCount('disconnect')).toBe(0);
    await vi.advanceTimersByTimeAsync(DATABASE_CHILD_PARENT_DISCONNECT_DEADLINE_MS - 1);
    expect(channel.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(channel.exit).toHaveBeenCalledExactlyOnceWith(70);
  } finally {
    lifecycle.close();
  }
});
