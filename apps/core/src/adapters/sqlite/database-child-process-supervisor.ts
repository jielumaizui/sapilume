import { type ChildProcess, spawn } from 'node:child_process';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import {
  type BeforeDatabaseChildOpen,
  type DatabaseChildProcessOwner,
  databaseChildControlFrame,
  isDatabaseChildControlFrame,
} from './database-child-process-contract.js';

import { databaseSourceIdentity } from './database-source-identity.js';

const DATABASE_CHILD_SETTLEMENT_GRACE_MS = 5_000;

/**
 * A kill request is not process-settlement evidence. The caller receives this
 * bounded failure while `settlement` remains the exact close-event fence.
 */
export class DatabaseChildUnreapedError extends Error {
  override readonly name = 'DatabaseChildUnreapedError';
  readonly databaseFileRollbackSafe = false;
  readonly settlement: Promise<void>;
  private closed = false;

  get terminationConfirmed(): boolean {
    return this.closed;
  }

  constructor(
    owner: DatabaseChildProcessOwner,
    settlement: Promise<void>,
    readonly initialFailure: Error,
  ) {
    super(`SQLITE_${owner}_PROCESS_UNREAPED`);
    this.settlement = settlement;
    void settlement.then(
      () => {
        this.closed = true;
      },
      () => undefined,
    );
  }
}

interface ObserveDatabaseChildInput<T> {
  readonly child: ChildProcess;
  readonly owner: DatabaseChildProcessOwner;
  readonly timeoutMs: number;
  readonly settlementGraceMs?: number;
  readonly beforeStart?: () => undefined;
  readonly onMessage: (message: unknown) => void;
  readonly onClose: (code: number | null, signal: NodeJS.Signals | null) => T;
}

type SpawnDatabaseChild = typeof spawn;

const CHILD_ENV_ALLOWLIST = ['SystemRoot', 'WINDIR', 'TEMP', 'TMP'] as const;

export function databaseChildEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    const value = source[key];
    if (value !== undefined) environment[key] = value;
  }
  return environment;
}

/** The platform selects one child executable; a missing native asset is fatal. */
export function databaseChildInvocation(
  owner: DatabaseChildProcessOwner,
  entrypoint: string,
  argumentsList: readonly string[],
  platform: NodeJS.Platform = process.platform,
): { readonly command: string; readonly arguments: string[] } {
  return platform === 'darwin' && owner === 'CHECKPOINT'
    ? { command: entrypoint, arguments: [...argumentsList] }
    : { command: process.execPath, arguments: [entrypoint, ...argumentsList] };
}

/** Owns timeout, kill, and exact close settlement for SQLite helper children. */
export function observeDatabaseChild<T>(input: ObserveDatabaseChildInput<T>): Promise<T> {
  if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 0) throw new Error('SQLITE_CHILD_PROCESS_TIMEOUT_INVALID');
  const settlementGraceMs = input.settlementGraceMs ?? DATABASE_CHILD_SETTLEMENT_GRACE_MS;
  if (!Number.isSafeInteger(settlementGraceMs) || settlementGraceMs < 0) throw new Error('SQLITE_CHILD_PROCESS_SETTLEMENT_GRACE_INVALID');

  let settleChild!: () => void;
  const childSettlement = new Promise<void>((resolve) => {
    settleChild = resolve;
  });

  return new Promise<T>((resolve, reject) => {
    const deadline = performance.now() + input.timeoutMs;
    let closed = false;
    let failure: Error | undefined;
    let outcomeSettled = false;
    let reapTimeout: NodeJS.Timeout | undefined;
    let readySeen = false;
    let started = false;

    const settleOutcome = (operation: () => void): void => {
      if (outcomeSettled) return;
      outcomeSettled = true;
      operation();
    };
    const requestStop = (): void => {
      if (input.child.exitCode !== null || input.child.signalCode !== null) return;
      try {
        input.child.kill('SIGKILL');
      } catch {
        // The close event remains the only settlement receipt.
      }
    };
    const fail = (error: Error): void => {
      if (closed || outcomeSettled || failure !== undefined) return;
      failure = error;
      clearTimeout(operationTimeout);
      requestStop();
      reapTimeout = setTimeout(() => {
        if (closed) return;
        settleOutcome(() => reject(new DatabaseChildUnreapedError(input.owner, childSettlement, error)));
      }, settlementGraceMs);
    };

    const operationTimeout = setTimeout(() => fail(new Error(`SQLITE_${input.owner}_PROCESS_TIMEOUT`)), input.timeoutMs);
    const start = (): void => {
      if (closed || failure !== undefined || outcomeSettled) return;
      try {
        if (!input.child.connected) throw new Error('SQLITE_CHILD_IPC_CLOSED');
        started = true;
        input.child.send(databaseChildControlFrame(input.owner, 'START'), (error) => {
          if (error !== null && !closed) fail(error);
        });
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    };
    const onMessage = (message: unknown): void => {
      if (failure !== undefined || outcomeSettled) return;
      try {
        if (isDatabaseChildControlFrame(message, input.owner, 'READY')) {
          if (readySeen) throw new Error('SQLITE_CHILD_CONTROL_PROTOCOL_INVALID');
          readySeen = true;
          input.beforeStart?.();
          if (performance.now() >= deadline) fail(new Error(`SQLITE_${input.owner}_PROCESS_TIMEOUT`));
          else start();
          return;
        }
        if (!started) throw new Error('SQLITE_CHILD_CONTROL_PROTOCOL_INVALID');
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
          if (!started && code === 0 && signal === null) throw new Error('SQLITE_CHILD_CONTROL_PROTOCOL_INCOMPLETE');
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

/** One spawn owner for checkpoint helpers on both hosts and Windows backup helpers. */
export function spawnDatabaseChild<T>(input: {
  readonly owner: DatabaseChildProcessOwner;
  readonly entrypoint: string;
  readonly sourcePath: string;
  readonly arguments: readonly string[];
  readonly timeoutMs: number;
  readonly settlementGraceMs?: number;
  readonly beforeDatabaseOpen?: BeforeDatabaseChildOpen | undefined;
  readonly onMessage: (message: unknown) => void;
  readonly onClose: (code: number | null, signal: NodeJS.Signals | null) => T;
  readonly spawnProcess?: SpawnDatabaseChild;
}): Promise<T> {
  if (process.platform !== 'win32' && !(process.platform === 'darwin' && input.owner === 'CHECKPOINT')) {
    return Promise.reject(new Error(`SQLITE_${input.owner}_PROCESS_PLATFORM_MISMATCH`));
  }
  if (input.entrypoint.length === 0 || input.arguments.some((argument) => argument.length === 0)) {
    return Promise.reject(new Error(`SQLITE_${input.owner}_PROCESS_ARGUMENT_INVALID`));
  }
  try {
    const identity = databaseSourceIdentity(input.sourcePath);
    const invocation = databaseChildInvocation(input.owner, input.entrypoint, [
      identity.path,
      identity.dev.toString(),
      identity.ino.toString(),
      ...input.arguments,
    ]);
    const child = (input.spawnProcess ?? spawn)(invocation.command, invocation.arguments, {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true,
      detached: false,
      env: databaseChildEnvironment(),
    });
    return observeDatabaseChild({
      child,
      owner: input.owner,
      timeoutMs: input.timeoutMs,
      ...(input.settlementGraceMs === undefined ? {} : { settlementGraceMs: input.settlementGraceMs }),
      beforeStart: () => {
        if (input.beforeDatabaseOpen === undefined) return;
        const pid = child.pid;
        if (pid === undefined || !Number.isSafeInteger(pid) || pid < 1) throw new Error('SQLITE_CHILD_PROCESS_IDENTITY_UNAVAILABLE');
        const processIdentity = secureNativeFiles.windowsProcessIdentity(pid);
        if (processIdentity === null) throw new Error('SQLITE_CHILD_PROCESS_IDENTITY_UNAVAILABLE');
        return input.beforeDatabaseOpen(Object.freeze({ owner: input.owner, pid, processIdentity }));
      },
      onMessage: input.onMessage,
      onClose: input.onClose,
    });
  } catch (error) {
    return Promise.reject(error);
  }
}
