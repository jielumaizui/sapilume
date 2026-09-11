import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { TestProcessResourceOwner } from './test-process-resource-owner.js';

describe.skipIf(process.platform !== 'win32')('Windows test process retirement', () => {
  it('releases a child whose close event was already observed without signalling it again', async () => {
    const child = Object.assign(new EventEmitter(), { pid: 123, kill: vi.fn(() => true) });
    const owner = new TestProcessResourceOwner();
    owner.trackChild(child as unknown as ChildProcess);
    child.emit('close', 0, null);

    await owner.close();

    expect(child.kill).not.toHaveBeenCalled();
  });

  it('releases an exited child whose owned IPC channel was already disconnected', async () => {
    const child = Object.assign(new EventEmitter(), { pid: undefined, connected: true, kill: vi.fn(() => true) });
    const owner = new TestProcessResourceOwner();
    owner.trackChild(child as unknown as ChildProcess);
    child.connected = false;
    child.emit('exit', 70, null);

    await owner.close();

    expect(child.kill).not.toHaveBeenCalled();
  });

  it.each(['exit', 'error'] as const)('waits for close after %s before releasing the child', async (event) => {
    vi.useFakeTimers();
    const child = Object.assign(new EventEmitter(), { pid: 123, kill: vi.fn(() => true) });
    const owner = new TestProcessResourceOwner();
    owner.trackChild(child as unknown as ChildProcess);
    let settled = false;
    const stopped = owner.stopChild(child as unknown as ChildProcess).then(() => {
      settled = true;
    });
    try {
      if (event === 'error') child.emit('error', new Error('spawn failed'));
      else child.emit('exit', 0, null);
      await vi.advanceTimersByTimeAsync(25);
      expect(settled).toBe(false);
      child.emit('close', 0, null);
      await vi.advanceTimersByTimeAsync(25);
      await stopped;
      expect(settled).toBe(true);
      expect(child.kill).toHaveBeenCalledOnce();
    } finally {
      try {
        child.emit('close', 0, null);
        await vi.advanceTimersByTimeAsync(25);
        await stopped;
      } finally {
        vi.useRealTimers();
      }
    }
  });
});
