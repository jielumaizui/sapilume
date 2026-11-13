import type { ChildProcess } from 'node:child_process';
import { databaseBackupEntrypoint } from '../../composition/paths.js';
import type { BeforeDatabaseChildOpen } from './database-child-process-contract.js';
import { observeDatabaseChild, spawnDatabaseChild } from './database-child-process-supervisor.js';
import type { WindowsSqliteReservedBackupTarget } from './windows-sqlite-database-contract.js';

const BACKUP_PROCESS_TIMEOUT_MS = 10 * 60_000;

interface BackupProgress {
  readonly type: 'progress';
  readonly totalPages: number;
  readonly remainingPages: number;
}

interface BackupComplete {
  readonly type: 'complete';
  readonly peakResidentBytes: number;
}

type BackupMessage = BackupProgress | BackupComplete;

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  return Object.keys(value).sort().join('\0') === [...expected].sort().join('\0');
}

export function parseDatabaseBackupMessage(message: unknown): BackupMessage {
  if (typeof message !== 'object' || message === null) throw new Error('SQLITE_BACKUP_PROCESS_PROTOCOL_INVALID');
  const value = message as Record<string, unknown>;
  if (value['type'] === 'complete') {
    if (!exactKeys(value, ['type', 'peakResidentBytes']) || !Number.isSafeInteger(value['peakResidentBytes']) || (value['peakResidentBytes'] as number) <= 0) {
      throw new Error('SQLITE_BACKUP_PROCESS_PROTOCOL_INVALID');
    }
    return value as unknown as BackupComplete;
  }
  if (
    value['type'] !== 'progress' ||
    !exactKeys(value, ['type', 'totalPages', 'remainingPages']) ||
    !Number.isSafeInteger(value['totalPages']) ||
    !Number.isSafeInteger(value['remainingPages']) ||
    (value['totalPages'] as number) < 0 ||
    (value['remainingPages'] as number) < 0 ||
    (value['remainingPages'] as number) > (value['totalPages'] as number)
  ) {
    throw new Error('SQLITE_BACKUP_PROCESS_PROTOCOL_INVALID');
  }
  return value as unknown as BackupProgress;
}

function databaseBackupProtocol(input: {
  readonly onProgress: ((progress: { totalPages: number; remainingPages: number }) => void) | undefined;
  readonly onResourceUsage: ((residentBytes: number) => void) | undefined;
}): {
  readonly onMessage: (message: unknown) => void;
  readonly onClose: (code: number | null, signal: NodeJS.Signals | null) => void;
} {
  let completeSeen = false;
  let peakResidentBytes: number | undefined;
  return {
    onMessage: (message) => {
      const update = parseDatabaseBackupMessage(message);
      if (completeSeen) throw new Error('SQLITE_BACKUP_PROCESS_PROTOCOL_INVALID');
      if (update.type === 'complete') {
        completeSeen = true;
        peakResidentBytes = update.peakResidentBytes;
        return;
      }
      input.onProgress?.({ totalPages: update.totalPages, remainingPages: update.remainingPages });
    },
    onClose: (code, signal) => {
      if (signal !== null) throw new Error(`SQLITE_BACKUP_PROCESS_TERMINATED: ${signal}`);
      if (code !== 0) throw new Error(`SQLITE_BACKUP_PROCESS_FAILED: ${code ?? 'unknown'}`);
      if (!completeSeen || peakResidentBytes === undefined) throw new Error('SQLITE_BACKUP_PROCESS_PROTOCOL_INCOMPLETE');
      input.onResourceUsage?.(peakResidentBytes);
    },
  };
}

export function observeDatabaseBackupProcess(
  child: ChildProcess,
  input: {
    readonly onProgress: ((progress: { totalPages: number; remainingPages: number }) => void) | undefined;
    readonly onResourceUsage: ((residentBytes: number) => void) | undefined;
  },
  timeoutMs = BACKUP_PROCESS_TIMEOUT_MS,
  settlementGraceMs?: number,
): Promise<void> {
  const protocol = databaseBackupProtocol(input);
  return observeDatabaseChild({
    child,
    owner: 'BACKUP',
    timeoutMs,
    ...(settlementGraceMs === undefined ? {} : { settlementGraceMs }),
    ...protocol,
  });
}

export function backupDatabaseFileOnWindows(input: {
  sourcePath: string;
  destinationPath: string;
  targetIdentity: WindowsSqliteReservedBackupTarget;
  busyTimeoutMs: number;
  pagesPerStep: number;
  onProgress: ((progress: { totalPages: number; remainingPages: number }) => void) | undefined;
  onResourceUsage: ((residentBytes: number) => void) | undefined;
  beforeDatabaseOpen?: BeforeDatabaseChildOpen | undefined;
}): Promise<void> {
  let targetDev: bigint;
  let targetIno: bigint;
  try {
    targetDev = BigInt(input.targetIdentity.dev);
    targetIno = BigInt(input.targetIdentity.ino);
  } catch {
    return Promise.reject(new Error('SQLITE_BACKUP_PROCESS_ARGUMENT_INVALID'));
  }
  if (
    input.sourcePath.length === 0 ||
    input.destinationPath.length === 0 ||
    input.targetIdentity.path !== input.destinationPath ||
    input.targetIdentity.size !== 0 ||
    targetDev <= 0n ||
    targetIno <= 0n ||
    typeof input.targetIdentity.mtimeNs !== 'bigint' ||
    input.targetIdentity.mtimeNs < 0n ||
    typeof input.targetIdentity.changeNs !== 'bigint' ||
    input.targetIdentity.changeNs < 0n ||
    !Number.isSafeInteger(input.busyTimeoutMs) ||
    input.busyTimeoutMs < 0 ||
    !Number.isSafeInteger(input.pagesPerStep) ||
    input.pagesPerStep < 1
  ) {
    return Promise.reject(new Error('SQLITE_BACKUP_PROCESS_ARGUMENT_INVALID'));
  }
  const protocol = databaseBackupProtocol(input);
  return spawnDatabaseChild({
    owner: 'BACKUP',
    entrypoint: databaseBackupEntrypoint,
    sourcePath: input.sourcePath,
    arguments: [
      input.destinationPath,
      targetDev.toString(),
      targetIno.toString(),
      String(input.targetIdentity.size),
      input.targetIdentity.mtimeNs.toString(),
      input.targetIdentity.changeNs.toString(),
      String(input.busyTimeoutMs),
      String(input.pagesPerStep),
    ],
    timeoutMs: BACKUP_PROCESS_TIMEOUT_MS,
    beforeDatabaseOpen: input.beforeDatabaseOpen,
    ...protocol,
  });
}
