import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { terminateWindowsProcessTree } from '../../agent-connector/windows-process-tree.js';
import { type CodexAppServerProcessLifecycle, waitAtMost } from '../codex-app-server-process-lifecycle.js';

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
    let treeTermination: Promise<void> | null = null;
    if (child.pid === undefined) {
      persistentFailures.push(new Error('CODEX_APP_SERVER_CHILD_PID_MISSING'));
    } else {
      // Launch the one OS tree owner before stdin EOF can let the direct child
      // disappear while leaving an unobservable descendant behind.
      treeTermination = terminateWindowsProcessTree(child.pid, true);
    }
    let treeFailure: unknown | null = null;
    if (treeTermination !== null) {
      try {
        await treeTermination;
      } catch (error) {
        treeFailure = error;
        persistentFailures.push(error);
      }
    }
    if (treeTermination === null || treeFailure !== null) {
      try {
        child.stdin.end();
      } catch (error) {
        persistentFailures.push(error);
      }
      forceDirectChild(child, persistentFailures);
    }
    let childClosed = await waitAtMost(closed, WINDOWS_CHILD_FORCE_EXIT_MAX_MS);
    if (!childClosed) {
      forceDirectChild(child, persistentFailures);
      childClosed = await waitAtMost(closed, WINDOWS_CHILD_FINAL_CLOSE_MAX_MS);
    }
    if (!childClosed) {
      throw lifecycleFailure('CODEX_APP_SERVER_CHILD_DID_NOT_CLOSE', persistentFailures);
    }
    if (treeTermination === null || treeFailure !== null) {
      throw lifecycleFailure('CODEX_APP_SERVER_PROCESS_TREE_TERMINATION_FAILED', persistentFailures);
    }
    if (persistentFailures.length > 0) throw lifecycleFailure('CODEX_APP_SERVER_CHILD_CLEANUP_FAILED', persistentFailures);
  }
}
