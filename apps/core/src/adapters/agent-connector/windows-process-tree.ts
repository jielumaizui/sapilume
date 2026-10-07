import { execFile } from 'node:child_process';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';

const WINDOWS_PID_MAX = 0xffff_ffff;
const WINDOWS_PROCESS_TREE_TERMINATION_MAX_MS = 5_000;
const WINDOWS_TASKKILL_HELPER_CLOSE_MAX_MS = 1_000;
export const WINDOWS_PROCESS_TREE_SETTLEMENT_MAX_MS = WINDOWS_PROCESS_TREE_TERMINATION_MAX_MS + WINDOWS_TASKKILL_HELPER_CLOSE_MAX_MS;

export interface WindowsTaskkillProcess {
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: 'close', listener: () => void): WindowsTaskkillProcess;
  off(event: 'close', listener: () => void): WindowsTaskkillProcess;
}

export interface WindowsProcessTreeTerminationOptions {
  readonly deadlineMs?: number | undefined;
  readonly launchTaskkill?: ((args: readonly string[], complete: (error: Error | null, stderr?: string) => void) => WindowsTaskkillProcess) | undefined;
  readonly readProcessIdentity?: ((pid: number) => string | null) | undefined;
}

function launchTaskkill(args: readonly string[], complete: (error: Error | null, stderr?: string) => void): WindowsTaskkillProcess {
  return execFile('taskkill.exe', [...args], { windowsHide: true }, (error, _stdout, stderr) => complete(error, stderr)) as WindowsTaskkillProcess;
}

/** The one bounded Windows process-tree termination primitive. */
export function terminateWindowsProcessTree(pid: number, force: boolean, options: WindowsProcessTreeTerminationOptions = {}): Promise<void> {
  if (!Number.isInteger(pid) || pid < 2 || pid > WINDOWS_PID_MAX) {
    return Promise.reject(new Error('WINDOWS_PROCESS_TREE_PID_INVALID'));
  }
  const deadlineMs = options.deadlineMs ?? WINDOWS_PROCESS_TREE_TERMINATION_MAX_MS;
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > WINDOWS_PROCESS_TREE_TERMINATION_MAX_MS) {
    return Promise.reject(new Error('WINDOWS_PROCESS_TREE_DEADLINE_INVALID'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let taskkill: WindowsTaskkillProcess | undefined;
    let taskkillClosed = false;
    let taskkillResult: Error | null | undefined;
    let deadlineFailure: Error | null = null;
    let helperCloseDeadline: NodeJS.Timeout | undefined;
    let absenceCheck: NodeJS.Timeout | undefined;
    let referencedPids: number[] = [];
    const helperClosed = (): void => {
      taskkillClosed = true;
      settleCompletedHelper();
    };
    const cleanup = (): void => {
      clearTimeout(deadline);
      if (helperCloseDeadline !== undefined) clearTimeout(helperCloseDeadline);
      if (absenceCheck !== undefined) clearTimeout(absenceCheck);
      taskkill?.off('close', helperClosed);
    };
    const finish = (error: Error | null, failureCode = 'WINDOWS_PROCESS_TREE_TERMINATION_FAILED'): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error === null) {
        resolve();
        return;
      }
      reject(new Error(failureCode, { cause: error }));
    };
    const settleCompletedHelper = (): void => {
      if (settled || !taskkillClosed) return;
      if (deadlineFailure !== null) {
        finish(deadlineFailure, deadlineFailure.message);
        return;
      }
      if (taskkillResult === undefined) return;
      if (taskkillResult !== null && referencedPids.length > 1) {
        try {
          const readIdentity = options.readProcessIdentity ?? ((referencedPid: number) => secureNativeFiles.windowsProcessIdentity(referencedPid));
          if (!referencedPids.every((referencedPid) => readIdentity(referencedPid) === null)) {
            absenceCheck = setTimeout(settleCompletedHelper, 20);
            return;
          }
        } catch (verificationError) {
          finish(new AggregateError([taskkillResult, verificationError], 'WINDOWS_PROCESS_TREE_TERMINATION_VERIFICATION_FAILED'));
          return;
        }
        finish(null);
        return;
      }
      finish(taskkillResult);
    };
    const deadline = setTimeout(() => {
      if (taskkillClosed && taskkillResult instanceof Error) {
        finish(taskkillResult);
        return;
      }
      let killError: unknown;
      try {
        taskkill?.kill('SIGKILL');
      } catch (error) {
        killError = error;
      }
      deadlineFailure =
        killError === undefined
          ? new Error('WINDOWS_PROCESS_TREE_TERMINATION_DEADLINE')
          : new Error('WINDOWS_PROCESS_TREE_TERMINATION_DEADLINE', { cause: killError });
      if (taskkillClosed) {
        settleCompletedHelper();
        return;
      }
      helperCloseDeadline = setTimeout(() => {
        const unreaped = new Error('WINDOWS_PROCESS_TREE_HELPER_UNREAPED', { cause: deadlineFailure });
        finish(unreaped, unreaped.message);
      }, WINDOWS_TASKKILL_HELPER_CLOSE_MAX_MS);
    }, deadlineMs);
    try {
      taskkill = (options.launchTaskkill ?? launchTaskkill)(['/PID', String(pid), '/T', ...(force ? ['/F'] : [])], (error, stderr = '') => {
        taskkillResult = error;
        if (error !== null) {
          referencedPids = [...new Set([pid, ...[...stderr.matchAll(/\bPID\s+(\d+)\b/gu)].map((match) => Number(match[1]))])];
        }
        settleCompletedHelper();
      });
      taskkill.once('close', helperClosed);
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
