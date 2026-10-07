import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { terminateWindowsProcessTree, type WindowsTaskkillProcess } from './windows-process-tree.js';

function waitForClose(closed: Promise<unknown>, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('test child did not close')), timeoutMs);
    void closed.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

describe('Windows process-tree termination state machine', () => {
  it('fails closed when taskkill rejects a live target', async () => {
    const taskkill = new EventEmitter() as EventEmitter & WindowsTaskkillProcess;
    taskkill.kill = vi.fn(() => true);
    const launchTaskkill = vi.fn((_args: readonly string[], complete: (error: Error | null) => void) => {
      queueMicrotask(() => {
        complete(new Error('synthetic taskkill failure'));
        taskkill.emit('close');
      });
      return taskkill;
    });

    await expect(terminateWindowsProcessTree(process.pid, true, { deadlineMs: 100, launchTaskkill })).rejects.toThrow(
      'WINDOWS_PROCESS_TREE_TERMINATION_FAILED',
    );
    expect(launchTaskkill).toHaveBeenCalledWith(['/PID', String(process.pid), '/T', '/F'], expect.any(Function));
    expect(taskkill.kill).not.toHaveBeenCalled();
  });

  it('accepts a taskkill descendant race only after every referenced process is natively absent and the helper closes', async () => {
    const taskkill = new EventEmitter() as EventEmitter & WindowsTaskkillProcess;
    taskkill.kill = vi.fn(() => true);
    const descendantPid = process.pid + 10_000;
    const readProcessIdentity = vi.fn(() => null);
    let settled = false;
    const termination = terminateWindowsProcessTree(process.pid, true, {
      deadlineMs: 500,
      readProcessIdentity,
      launchTaskkill: (_args, complete) => {
        queueMicrotask(() => complete(new Error('synthetic descendant race'), `ERROR: PID ${descendantPid} child of PID ${process.pid} is not running.`));
        return taskkill;
      },
    }).then(() => {
      settled = true;
    });

    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    taskkill.emit('close');
    await termination;
    expect(readProcessIdentity).toHaveBeenCalledWith(process.pid);
    expect(readProcessIdentity).toHaveBeenCalledWith(descendantPid);
  });

  it('fails closed when taskkill reports only the missing root without descendant evidence', async () => {
    const taskkill = new EventEmitter() as EventEmitter & WindowsTaskkillProcess;
    taskkill.kill = vi.fn(() => true);
    const readProcessIdentity = vi.fn(() => null);
    const termination = terminateWindowsProcessTree(process.pid, true, {
      deadlineMs: 500,
      readProcessIdentity,
      launchTaskkill: (_args, complete) => {
        queueMicrotask(() => {
          complete(new Error('synthetic missing root'), `ERROR: PID ${process.pid} is not running.`);
          taskkill.emit('close');
        });
        return taskkill;
      },
    });

    await expect(termination).rejects.toThrow('WINDOWS_PROCESS_TREE_TERMINATION_FAILED');
    expect(readProcessIdentity).not.toHaveBeenCalled();
  });

  it.each(['root', 'descendant'])('waits within the existing deadline for a terminating %s to become absent', async (liveProcess) => {
    vi.useFakeTimers();
    const taskkill = new EventEmitter() as EventEmitter & WindowsTaskkillProcess;
    taskkill.kill = vi.fn(() => true);
    const descendantPid = process.pid + 10_000;
    let absent = false;
    let outcome = 'pending';
    let complete = (_error: Error | null, _stderr?: string): void => undefined;
    const launchTaskkill = vi.fn((_args: readonly string[], callback: typeof complete) => {
      complete = callback;
      return taskkill;
    });
    try {
      const termination = terminateWindowsProcessTree(process.pid, true, {
        deadlineMs: 500,
        launchTaskkill,
        readProcessIdentity: (pid) => (!absent && pid === (liveProcess === 'root' ? process.pid : descendantPid) ? 'terminating' : null),
      }).then(
        () => {
          outcome = 'closed';
        },
        () => {
          outcome = 'failed';
        },
      );
      complete(new Error('synthetic descendant exit race'), `ERROR: PID ${descendantPid} child of PID ${process.pid} is not running.`);
      taskkill.emit('close');
      await vi.advanceTimersByTimeAsync(100);
      expect(outcome).toBe('pending');
      absent = true;
      await vi.advanceTimersByTimeAsync(100);
      expect(outcome).toBe('closed');
      await termination;
      expect(launchTaskkill).toHaveBeenCalledTimes(1);
      expect(taskkill.kill).not.toHaveBeenCalled();
      expect(taskkill.listenerCount('close')).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('fails closed when any taskkill-referenced descendant is still live', async () => {
    const taskkill = new EventEmitter() as EventEmitter & WindowsTaskkillProcess;
    taskkill.kill = vi.fn(() => true);
    const descendantPid = process.pid + 10_000;
    const termination = terminateWindowsProcessTree(process.pid, true, {
      deadlineMs: 500,
      readProcessIdentity: (pid) => (pid === descendantPid ? 'still-live' : null),
      launchTaskkill: (_args, complete) => {
        queueMicrotask(() => {
          complete(new Error('synthetic live descendant'), `ERROR: PID ${descendantPid} child of PID ${process.pid} is still running.`);
          taskkill.emit('close');
        });
        return taskkill;
      },
    });

    await expect(termination).rejects.toThrow('WINDOWS_PROCESS_TREE_TERMINATION_FAILED');
  });

  it('fails closed when native absence verification cannot be completed', async () => {
    const taskkill = new EventEmitter() as EventEmitter & WindowsTaskkillProcess;
    taskkill.kill = vi.fn(() => true);
    const descendantPid = process.pid + 10_000;
    const termination = terminateWindowsProcessTree(process.pid, true, {
      deadlineMs: 500,
      readProcessIdentity: () => {
        throw new Error('synthetic identity probe failure');
      },
      launchTaskkill: (_args, complete) => {
        queueMicrotask(() => {
          complete(new Error('synthetic taskkill failure'), `ERROR: PID ${descendantPid} child of PID ${process.pid} is not running.`);
          taskkill.emit('close');
        });
        return taskkill;
      },
    });

    await expect(termination).rejects.toThrow('WINDOWS_PROCESS_TREE_TERMINATION_FAILED');
  });

  it('kills and exactly closes a hung taskkill before reporting its deadline', async () => {
    const taskkill = new EventEmitter() as EventEmitter & WindowsTaskkillProcess;
    taskkill.kill = vi.fn(() => {
      queueMicrotask(() => taskkill.emit('close'));
      return true;
    });
    const startedAt = Date.now();

    await expect(
      terminateWindowsProcessTree(process.pid, true, {
        deadlineMs: 50,
        launchTaskkill: () => taskkill,
      }),
    ).rejects.toThrow('WINDOWS_PROCESS_TREE_TERMINATION_DEADLINE');
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(taskkill.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('reports an explicitly unreaped helper instead of abandoning it after kill', async () => {
    const taskkill = new EventEmitter() as EventEmitter & WindowsTaskkillProcess;
    taskkill.kill = vi.fn(() => true);

    await expect(
      terminateWindowsProcessTree(process.pid, true, {
        deadlineMs: 25,
        launchTaskkill: () => taskkill,
      }),
    ).rejects.toThrow('WINDOWS_PROCESS_TREE_HELPER_UNREAPED');
    expect(taskkill.kill).toHaveBeenCalledWith('SIGKILL');
    expect(taskkill.listenerCount('close')).toBe(0);
  });

  it('does not settle a successful taskkill callback before the helper close event', async () => {
    const taskkill = new EventEmitter() as EventEmitter & WindowsTaskkillProcess;
    taskkill.kill = vi.fn(() => true);
    let complete = (_error: Error | null): void => undefined;
    let settled = false;
    const termination = terminateWindowsProcessTree(process.pid, true, {
      deadlineMs: 500,
      launchTaskkill: (_args, callback) => {
        complete = callback;
        return taskkill;
      },
    }).then(() => {
      settled = true;
    });

    complete(null);
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    taskkill.emit('close');
    await termination;
    expect(settled).toBe(true);
    expect(taskkill.listenerCount('close')).toBe(0);
  });

  it('bounds a helper that closes without ever delivering its completion callback', async () => {
    const taskkill = new EventEmitter() as EventEmitter & WindowsTaskkillProcess;
    taskkill.kill = vi.fn(() => true);
    const termination = terminateWindowsProcessTree(process.pid, true, {
      deadlineMs: 25,
      launchTaskkill: () => {
        queueMicrotask(() => taskkill.emit('close'));
        return taskkill;
      },
    });

    await expect(termination).rejects.toThrow('WINDOWS_PROCESS_TREE_TERMINATION_DEADLINE');
    expect(taskkill.kill).toHaveBeenCalledWith('SIGKILL');
    expect(taskkill.listenerCount('close')).toBe(0);
  });

  it.skipIf(process.platform !== 'win32')('does not treat a missing parent as proof that its descendants exited', async () => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', windowsHide: true });
    if (child.pid === undefined) throw new Error('test child pid is unavailable');
    const pid = child.pid;
    await waitForClose(once(child, 'close'), 1_000);

    await expect(terminateWindowsProcessTree(pid, true)).rejects.toThrow('WINDOWS_PROCESS_TREE_TERMINATION_FAILED');
  });

  it.skipIf(process.platform !== 'win32')('terminates a live owned process tree', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000)'], { stdio: 'ignore', windowsHide: true });
    if (child.pid === undefined) throw new Error('test child pid is unavailable');
    const closed = once(child, 'close');
    try {
      await terminateWindowsProcessTree(child.pid, true);
      await waitForClose(closed, 1_000);
      expect(child.exitCode === null && child.signalCode === null).toBe(false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await waitForClose(closed, 1_000);
      }
    }
  });
});
