import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { terminateWindowsProcessTree } from '../../agent-connector/windows-process-tree.js';
import { type CodexAppServerProcessLifecycle, waitAtMost } from '../codex-app-server-process-lifecycle.js';

const CHILD_STDIN_CLOSE_GRACE_MS = 100;
const CHILD_TERMINATION_GRACE_MS = 100;
const WINDOWS_CHILD_GRACEFUL_TREE_MAX_MS = 1_000;
const WINDOWS_CHILD_FORCE_EXIT_MAX_MS = 5_000;
const WINDOWS_CHILD_FINAL_CLOSE_MAX_MS = 1_000;

function lifecycleFailure(code: string, failures: readonly unknown[]): Error {
  return new Error(code, { cause: new AggregateError(failures, code) });
}

function forceDirectChild(child: ChildProcessWithoutNullStreams, failures: unknown[]): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill('SIGKILL');
  } catch (error) {
    failures.push(error);
  }
}

/** Windows Codex lifecycle; the shared tree owner terminates descendants and this consumer proves exact child close. */
export class WindowsCodexAppServerProcessLifecycle implements CodexAppServerProcessLifecycle {
  readonly detached = false;
  readonly sessionSettlement = 'bounded-windows';

  async terminate(child: ChildProcessWithoutNullStreams, closed: Promise<void>): Promise<void> {
    const persistentFailures: unknown[] = [];
    try {
      child.stdin.end();
    } catch (error) {
      persistentFailures.push(error);
    }
    if (await waitAtMost(closed, CHILD_STDIN_CLOSE_GRACE_MS)) {
      if (persistentFailures.length > 0) throw lifecycleFailure('CODEX_APP_SERVER_CHILD_CLEANUP_FAILED', persistentFailures);
      return;
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      if (!(await waitAtMost(closed, WINDOWS_CHILD_FORCE_EXIT_MAX_MS))) {
        forceDirectChild(child, persistentFailures);
        if (!(await waitAtMost(closed, WINDOWS_CHILD_FINAL_CLOSE_MAX_MS))) {
          throw lifecycleFailure('CODEX_APP_SERVER_CHILD_DID_NOT_CLOSE', persistentFailures);
        }
      }
      if (persistentFailures.length > 0) throw lifecycleFailure('CODEX_APP_SERVER_CHILD_CLEANUP_FAILED', persistentFailures);
      return;
    }
    if (child.pid === undefined) {
      persistentFailures.push(new Error('CODEX_APP_SERVER_CHILD_PID_MISSING'));
      forceDirectChild(child, persistentFailures);
      if (!(await waitAtMost(closed, WINDOWS_CHILD_FINAL_CLOSE_MAX_MS))) {
        throw lifecycleFailure('CODEX_APP_SERVER_CHILD_DID_NOT_CLOSE', persistentFailures);
      }
      throw lifecycleFailure('CODEX_APP_SERVER_CHILD_CLEANUP_FAILED', persistentFailures);
    }
    let gracefulFailed = false;
    let gracefulFailure: unknown;
    try {
      await terminateWindowsProcessTree(child.pid, false, { deadlineMs: WINDOWS_CHILD_GRACEFUL_TREE_MAX_MS });
    } catch (error) {
      gracefulFailed = true;
      gracefulFailure = error;
    }
    if (await waitAtMost(closed, CHILD_TERMINATION_GRACE_MS)) {
      if (gracefulFailed) {
        throw lifecycleFailure('CODEX_APP_SERVER_PROCESS_TREE_TERMINATION_FAILED', [...persistentFailures, gracefulFailure]);
      }
      if (persistentFailures.length > 0) throw lifecycleFailure('CODEX_APP_SERVER_CHILD_CLEANUP_FAILED', persistentFailures);
      return;
    }
    let forceFailed = false;
    let forceFailure: unknown;
    try {
      await terminateWindowsProcessTree(child.pid, true);
    } catch (error) {
      forceFailed = true;
      forceFailure = error;
    }
    const treeFailures = [...(gracefulFailed ? [gracefulFailure] : []), ...(forceFailed ? [forceFailure] : [])];
    if (treeFailures.length > 0) forceDirectChild(child, persistentFailures);
    let childClosed = await waitAtMost(closed, WINDOWS_CHILD_FORCE_EXIT_MAX_MS);
    if (!childClosed) {
      forceDirectChild(child, persistentFailures);
      childClosed = await waitAtMost(closed, WINDOWS_CHILD_FINAL_CLOSE_MAX_MS);
    }
    if (!childClosed) {
      throw lifecycleFailure('CODEX_APP_SERVER_CHILD_DID_NOT_CLOSE', [...persistentFailures, ...treeFailures]);
    }
    if (forceFailed) {
      throw lifecycleFailure('CODEX_APP_SERVER_PROCESS_TREE_TERMINATION_FAILED', [...persistentFailures, ...treeFailures]);
    }
    if (persistentFailures.length > 0) throw lifecycleFailure('CODEX_APP_SERVER_CHILD_CLEANUP_FAILED', persistentFailures);
  }
}
