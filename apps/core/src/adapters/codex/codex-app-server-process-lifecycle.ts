import type { ChildProcessWithoutNullStreams } from 'node:child_process';

const CHILD_STDIN_CLOSE_GRACE_MS = 100;
const CHILD_TERMINATION_GRACE_MS = 100;
const POSIX_CHILD_FORCE_EXIT_MAX_MS = 1_000;

export interface CodexAppServerProcessLifecycle {
  readonly detached: boolean;
  readonly sessionSettlement: 'baseline-posix' | 'bounded-windows';
  terminate(child: ChildProcessWithoutNullStreams, closed: Promise<void>): Promise<void>;
}

export function waitAtMost(completion: Promise<void>, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    void completion.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function processGroupAlive(processGroupId: number): boolean {
  try {
    process.kill(-processGroupId, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw error;
  }
}

function signalProcessGroup(processGroupId: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-processGroupId, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

async function waitForProcessGroupExit(processGroupId: number, timeoutMs: number): Promise<boolean> {
  const deadlineAtMs = Date.now() + timeoutMs;
  while (processGroupAlive(processGroupId)) {
    if (Date.now() >= deadlineAtMs) return false;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return true;
}

/** Baseline POSIX process-group ownership and its exact one-second force fence. */
export class PosixCodexAppServerProcessLifecycle implements CodexAppServerProcessLifecycle {
  readonly detached = true;
  readonly sessionSettlement = 'baseline-posix';

  async terminate(child: ChildProcessWithoutNullStreams, closed: Promise<void>): Promise<void> {
    child.stdin.end();
    if (child.pid === undefined) throw new Error('CODEX_APP_SERVER_CHILD_PID_MISSING');
    await waitAtMost(closed, CHILD_STDIN_CLOSE_GRACE_MS);
    if (!processGroupAlive(child.pid)) return;
    signalProcessGroup(child.pid, 'SIGTERM');
    if (await waitForProcessGroupExit(child.pid, CHILD_TERMINATION_GRACE_MS)) return;
    signalProcessGroup(child.pid, 'SIGKILL');
    if (!(await waitForProcessGroupExit(child.pid, POSIX_CHILD_FORCE_EXIT_MAX_MS))) {
      throw new Error('CODEX_APP_SERVER_PROCESS_GROUP_DID_NOT_EXIT');
    }
  }
}
