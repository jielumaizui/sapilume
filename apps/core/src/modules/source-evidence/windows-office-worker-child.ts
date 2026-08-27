import type { ChildProcess } from 'node:child_process';
import { SourceFileParserUnavailable } from './source-evidence-values.js';

const SIGKILL_GRACE_MS = 100;

export interface WindowsOfficeLauncherPin {
  readonly startedAt: string;
  readonly handle: object;
}

export interface WindowsOfficeProcessOwner {
  readonly pinLauncher: (pid: number) => WindowsOfficeLauncherPin | null;
  readonly settleLauncher: (handle: object, timeoutMs: number) => boolean;
  readonly terminateLauncher: (handle: object, profileName: string) => void;
}

export interface ExactChildSettlement {
  failure: Error | null;
  ipcDisconnected: boolean;
  launcher: WindowsOfficeLauncherPin | null;
  nativeReaped: boolean;
  settled: boolean;
  readonly closed: Promise<void>;
  probe: () => void;
}

export interface OwnedOfficeChild {
  readonly child: ChildProcess;
  readonly settlement: ExactChildSettlement;
  readonly stagingDir: string;
  terminationRequested: boolean;
  killTimer: NodeJS.Timeout | null;
  readonly terminationFailures: unknown[];
}

export function observeExactChildSettlement(child: ChildProcess, owner: WindowsOfficeProcessOwner): ExactChildSettlement {
  let resolveClosed!: () => void;
  const settlement: ExactChildSettlement = {
    closed: new Promise<void>((resolve) => {
      resolveClosed = resolve;
    }),
    failure: null,
    ipcDisconnected: !child.connected,
    launcher: null,
    nativeReaped: false,
    probe: () => undefined,
    settled: false,
  };
  const observeFailure = (failure: Error): void => {
    settlement.failure ??= failure;
  };
  const finish = (): void => {
    if (settlement.settled) return;
    settlement.settled = true;
    child.off('close', probe);
    child.off('disconnect', probe);
    child.off('error', observeFailure);
    child.off('exit', probe);
    resolveClosed();
  };
  const probe = (): void => {
    settlement.ipcDisconnected ||= !child.connected;
    if (!settlement.nativeReaped && settlement.launcher !== null) {
      try {
        settlement.nativeReaped = owner.settleLauncher(settlement.launcher.handle, 0);
      } catch (failure) {
        observeFailure(failure instanceof Error ? failure : new SourceFileParserUnavailable(failure));
      }
    }
    if (settlement.nativeReaped && settlement.ipcDisconnected) finish();
  };
  settlement.probe = probe;
  child.on('error', observeFailure);
  child.on('close', probe);
  child.on('disconnect', probe);
  child.on('exit', probe);
  return settlement;
}

export function waitForExactChildClose(settlement: ExactChildSettlement, deadlineMs: number): Promise<void> {
  if (settlement.settled) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let finished = false;
    const finish = (failure?: Error): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearInterval(poll);
      if (failure === undefined) resolve();
      else reject(failure);
    };
    const timer = setTimeout(() => finish(new SourceFileParserUnavailable()), deadlineMs);
    const poll = setInterval(settlement.probe, Math.min(25, Math.max(1, deadlineMs)));
    settlement.probe();
    void settlement.closed.then(() => finish());
  });
}

export function pinOwnedOfficeChild(child: OwnedOfficeChild, owner: WindowsOfficeProcessOwner): boolean {
  if (child.settlement.launcher !== null) return true;
  if (!Number.isSafeInteger(child.child.pid) || child.child.pid === undefined || child.child.pid < 1) return false;
  const launcher = owner.pinLauncher(child.child.pid);
  if (launcher === null) return false;
  child.settlement.launcher = launcher;
  child.settlement.probe();
  return true;
}

export function terminateOwnedOfficeChild(child: OwnedOfficeChild, profileName: string, owner: WindowsOfficeProcessOwner): void {
  if (child.settlement.settled || child.settlement.nativeReaped) return;
  let nativeTerminated = false;
  try {
    if (!pinOwnedOfficeChild(child, owner) || child.settlement.launcher === null || profileName.length === 0) {
      throw new SourceFileParserUnavailable();
    }
    owner.terminateLauncher(child.settlement.launcher.handle, profileName);
    child.settlement.probe();
    if (!child.settlement.nativeReaped) throw child.settlement.failure ?? new SourceFileParserUnavailable();
    nativeTerminated = true;
  } catch (error) {
    if (child.settlement.launcher !== null && error !== child.settlement.failure) child.terminationFailures.push(error);
  }
  if (!nativeTerminated && !child.terminationRequested) {
    child.terminationRequested = true;
    fallbackKill(child);
  }
  if (child.settlement.settled || child.killTimer !== null) return;
  child.killTimer = setTimeout(() => {
    child.killTimer = null;
    if (!child.settlement.settled) fallbackKill(child);
  }, SIGKILL_GRACE_MS);
  child.killTimer.unref();
}

function fallbackKill(child: OwnedOfficeChild): void {
  if (child.child.connected) {
    try {
      child.child.disconnect();
    } catch (error) {
      child.terminationFailures.push(error);
    }
  }
  try {
    const signaled = child.child.kill('SIGKILL');
    if (!signaled && !child.settlement.settled) child.terminationFailures.push(new SourceFileParserUnavailable());
  } catch (error) {
    child.terminationFailures.push(error);
  }
}
