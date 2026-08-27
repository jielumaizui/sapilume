import { type ChildProcess, spawn } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';

const WINDOWS_DATABASE_CHILD_SETTLEMENT_GRACE_MS = 5_000;

type DatabaseChildProcessOwner = 'BACKUP' | 'CHECKPOINT';

/**
 * A kill request is not process-settlement evidence. The caller receives this
 * bounded failure while `settlement` remains the exact close-event fence.
 */
export class WindowsDatabaseChildUnreapedError extends Error {
  override readonly name = 'WindowsDatabaseChildUnreapedError';

  constructor(
    owner: DatabaseChildProcessOwner,
    readonly settlement: Promise<void>,
    readonly initialFailure: Error,
  ) {
    super(`SQLITE_${owner}_PROCESS_UNREAPED`);
  }
}

interface ObserveWindowsDatabaseChildInput<T> {
  readonly child: ChildProcess;
  readonly owner: DatabaseChildProcessOwner;
  readonly timeoutMs: number;
  readonly settlementGraceMs?: number;
  readonly onMessage: (message: unknown) => void;
  readonly onClose: (code: number | null, signal: NodeJS.Signals | null) => T;
}

interface WindowsDatabaseSourceIdentity {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

type SpawnDatabaseChild = typeof spawn;

const CHILD_ENV_ALLOWLIST = ['SystemRoot', 'WINDIR', 'TEMP', 'TMP'] as const;

export function windowsDatabaseSourceIdentity(sourcePath: string): WindowsDatabaseSourceIdentity {
  if (sourcePath.length === 0) throw new Error('SQLITE_CHILD_SOURCE_IDENTITY_INVALID');
  try {
    const path = realpathSync.native(sourcePath);
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isFile()) throw new Error('SQLITE_CHILD_SOURCE_IDENTITY_INVALID');
    return Object.freeze({ path, dev: stat.dev, ino: stat.ino });
  } catch (cause) {
    throw new Error('SQLITE_CHILD_SOURCE_IDENTITY_INVALID', { cause });
  }
}

export function assertWindowsDatabaseSourceIdentity(input: {
  readonly sourcePath: string;
  readonly expectedDev: string;
  readonly expectedIno: string;
}): WindowsDatabaseSourceIdentity {
  if (!/^(?:0|[1-9][0-9]*)$/u.test(input.expectedDev) || !/^(?:0|[1-9][0-9]*)$/u.test(input.expectedIno)) {
    throw new Error('SQLITE_CHILD_SOURCE_IDENTITY_INVALID');
  }
  const identity = windowsDatabaseSourceIdentity(input.sourcePath);
  if (identity.dev !== BigInt(input.expectedDev) || identity.ino !== BigInt(input.expectedIno)) {
    throw new Error('SQLITE_CHILD_SOURCE_IDENTITY_CHANGED');
  }
  return identity;
}

export function assertWindowsDatabaseSourceIdentityUnchanged(identity: WindowsDatabaseSourceIdentity): void {
  assertWindowsDatabaseSourceIdentity({
    sourcePath: identity.path,
    expectedDev: identity.dev.toString(),
    expectedIno: identity.ino.toString(),
  });
}

export function windowsDatabaseChildEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    const value = source[key];
    if (value !== undefined) environment[key] = value;
  }
  return environment;
}

/** Owns timeout, kill, and exact close settlement for SQLite helper children. */
export function observeWindowsDatabaseChild<T>(input: ObserveWindowsDatabaseChildInput<T>): Promise<T> {
  if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 0) throw new Error('SQLITE_CHILD_PROCESS_TIMEOUT_INVALID');
  const settlementGraceMs = input.settlementGraceMs ?? WINDOWS_DATABASE_CHILD_SETTLEMENT_GRACE_MS;
  if (!Number.isSafeInteger(settlementGraceMs) || settlementGraceMs < 0) throw new Error('SQLITE_CHILD_PROCESS_SETTLEMENT_GRACE_INVALID');

  let settleChild!: () => void;
  const childSettlement = new Promise<void>((resolve) => {
    settleChild = resolve;
  });

  return new Promise<T>((resolve, reject) => {
    let closed = false;
    let failure: Error | undefined;
    let outcomeSettled = false;
    let reapTimeout: NodeJS.Timeout | undefined;

    const settleOutcome = (operation: () => void): void => {
      if (outcomeSettled) return;
      outcomeSettled = true;
      operation();
    };
    const requestStop = (): void => {
      if (input.child.exitCode !== null || input.child.signalCode !== null) return;
      try {
        input.child.kill();
      } catch {
        // The close event remains the only settlement receipt.
      }
    };
    const fail = (error: Error): void => {
      if (failure !== undefined) return;
      failure = error;
      clearTimeout(operationTimeout);
      requestStop();
      reapTimeout = setTimeout(() => {
        if (closed) return;
        settleOutcome(() => reject(new WindowsDatabaseChildUnreapedError(input.owner, childSettlement, error)));
      }, settlementGraceMs);
    };

    const operationTimeout = setTimeout(() => fail(new Error(`SQLITE_${input.owner}_PROCESS_TIMEOUT`)), input.timeoutMs);
    const onMessage = (message: unknown): void => {
      if (failure !== undefined || outcomeSettled) return;
      try {
        input.onMessage(message);
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    };
    const onError = (error: Error): void => fail(error);
    const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      closed = true;
      clearTimeout(operationTimeout);
      if (reapTimeout !== undefined) clearTimeout(reapTimeout);
      input.child.removeListener('message', onMessage);
      input.child.removeListener('error', onError);
      settleChild();
      settleOutcome(() => {
        if (failure !== undefined) {
          reject(failure);
          return;
        }
        try {
          resolve(input.onClose(code, signal));
        } catch (error) {
          reject(error);
        }
      });
    };
    input.child.on('message', onMessage);
    input.child.once('error', onError);
    input.child.once('close', onClose);
  });
}

/** The only spawn owner used by both Windows SQLite helper protocols. */
export function spawnWindowsDatabaseChild<T>(input: {
  readonly owner: DatabaseChildProcessOwner;
  readonly entrypoint: string;
  readonly sourcePath: string;
  readonly arguments: readonly string[];
  readonly timeoutMs: number;
  readonly settlementGraceMs?: number;
  readonly onMessage: (message: unknown) => void;
  readonly onClose: (code: number | null, signal: NodeJS.Signals | null) => T;
  readonly spawnProcess?: SpawnDatabaseChild;
}): Promise<T> {
  if (process.platform !== 'win32') return Promise.reject(new Error(`SQLITE_WINDOWS_${input.owner}_PROCESS_PLATFORM_MISMATCH`));
  if (input.entrypoint.length === 0 || input.arguments.some((argument) => argument.length === 0)) {
    return Promise.reject(new Error(`SQLITE_${input.owner}_PROCESS_ARGUMENT_INVALID`));
  }
  try {
    const identity = windowsDatabaseSourceIdentity(input.sourcePath);
    const child = (input.spawnProcess ?? spawn)(
      process.execPath,
      [input.entrypoint, identity.path, identity.dev.toString(), identity.ino.toString(), ...input.arguments],
      {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        windowsHide: true,
        detached: false,
        env: windowsDatabaseChildEnvironment(),
      },
    );
    return observeWindowsDatabaseChild({
      child,
      owner: input.owner,
      timeoutMs: input.timeoutMs,
      ...(input.settlementGraceMs === undefined ? {} : { settlementGraceMs: input.settlementGraceMs }),
      onMessage: input.onMessage,
      onClose: input.onClose,
    });
  } catch (error) {
    return Promise.reject(error);
  }
}
