import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PosixCodexAppServerProcessLifecycle } from './codex-app-server-process-lifecycle.js';

function childWithPid(pid: number): ChildProcessWithoutNullStreams {
  return {
    pid,
    stdin: { end: vi.fn() },
  } as unknown as ChildProcessWithoutNullStreams;
}

function processGone(): NodeJS.ErrnoException {
  return Object.assign(new Error('synthetic process group gone'), { code: 'ESRCH' });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('baseline POSIX Codex app-server process lifecycle', () => {
  it('selects the baseline session envelope', () => {
    expect(new PosixCodexAppServerProcessLifecycle().sessionSettlement).toBe('baseline-posix');
  });

  it('settles on the owned process group without strengthening the baseline to exact child close', async () => {
    vi.useFakeTimers();
    let alive = true;
    const kill = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 0) {
        if (alive) return true;
        throw processGone();
      }
      if (signal === 'SIGTERM') {
        alive = false;
        return true;
      }
      return true;
    });
    const child = childWithPid(41_001);
    const neverCloses = new Promise<void>(() => undefined);

    const termination = new PosixCodexAppServerProcessLifecycle().terminate(child, neverCloses);
    await vi.advanceTimersByTimeAsync(100);
    await termination;

    expect(child.stdin.end).toHaveBeenCalledOnce();
    expect(kill).toHaveBeenCalledWith(-41_001, 'SIGTERM');
    expect(kill).not.toHaveBeenCalledWith(-41_001, 'SIGKILL');
  });

  it('keeps the baseline one-second force fence for a live process group', async () => {
    vi.useFakeTimers();
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const child = childWithPid(41_002);
    const termination = new PosixCodexAppServerProcessLifecycle().terminate(child, new Promise<void>(() => undefined));
    const assertion = expect(termination).rejects.toThrow('CODEX_APP_SERVER_PROCESS_GROUP_DID_NOT_EXIT');

    await vi.advanceTimersByTimeAsync(1_300);
    await assertion;
    expect(kill).toHaveBeenCalledWith(-41_002, 'SIGKILL');
  });
});
