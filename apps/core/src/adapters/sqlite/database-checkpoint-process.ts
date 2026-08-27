import type { ChildProcess } from 'node:child_process';
import { databaseCheckpointEntrypoint } from '../../composition/paths.js';
import { observeWindowsDatabaseChild, spawnWindowsDatabaseChild } from './database-child-process-supervisor.js';

const CHECKPOINT_PROCESS_TIMEOUT_MS = 60_000;
const CHECKPOINT_PROCESS_SETTLEMENT_GRACE_MS = 5_000;

export interface DatabaseCheckpointResult {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
  readonly journalMode: 'wal';
  readonly synchronous: 2;
}

export function parseDatabaseCheckpointResult(message: unknown): DatabaseCheckpointResult {
  if (typeof message !== 'object' || message === null) throw new Error('SQLITE_CHECKPOINT_PROCESS_PROTOCOL_INVALID');
  const value = message as Record<string, unknown>;
  const keys = Object.keys(value).sort();
  if (keys.join('\0') !== ['busy', 'checkpointed', 'journalMode', 'log', 'synchronous', 'type'].join('\0') || value['type'] !== 'complete') {
    throw new Error('SQLITE_CHECKPOINT_PROCESS_PROTOCOL_INVALID');
  }
  const [busy, log, checkpointed] = [value['busy'], value['log'], value['checkpointed']];
  const noWal = log === -1 && checkpointed === -1;
  if (
    (busy !== 0 && busy !== 1) ||
    !Number.isSafeInteger(log) ||
    !Number.isSafeInteger(checkpointed) ||
    value['journalMode'] !== 'wal' ||
    value['synchronous'] !== 2 ||
    (!noWal && ((log as number) < 0 || (checkpointed as number) < 0 || (checkpointed as number) > (log as number)))
  )
    throw new Error('SQLITE_CHECKPOINT_PROCESS_PROTOCOL_INVALID');
  return { busy: busy as number, log: log as number, checkpointed: checkpointed as number, journalMode: 'wal', synchronous: 2 };
}

export function databaseCheckpointComplete(result: DatabaseCheckpointResult, mode: 'PASSIVE' | 'TRUNCATE'): boolean {
  if (result.busy !== 0) return false;
  if (result.log === -1) return true;
  if (mode === 'TRUNCATE') return result.log === 0 && result.checkpointed === 0;
  return result.log === result.checkpointed;
}

function databaseCheckpointProtocol(mode: 'PASSIVE' | 'TRUNCATE'): {
  readonly onMessage: (message: unknown) => void;
  readonly onClose: (code: number | null, signal: NodeJS.Signals | null) => DatabaseCheckpointResult;
} {
  let result: DatabaseCheckpointResult | undefined;
  let messageSeen = false;
  return {
    onMessage: (message) => {
      if (messageSeen) throw new Error('SQLITE_CHECKPOINT_PROCESS_PROTOCOL_INVALID');
      messageSeen = true;
      result = parseDatabaseCheckpointResult(message);
    },
    onClose: (code, signal) => {
      if (signal !== null) throw new Error(`SQLITE_CHECKPOINT_PROCESS_TERMINATED: ${signal}`);
      if (code !== 0 || result === undefined) throw new Error(`SQLITE_CHECKPOINT_PROCESS_FAILED: ${code ?? 'unknown'}`);
      if (mode === 'TRUNCATE' && !databaseCheckpointComplete(result, mode)) {
        throw new Error(`SQLITE_CHECKPOINT_PROCESS_INCOMPLETE: ${mode}:${result.busy}:${result.log}:${result.checkpointed}`);
      }
      return result;
    },
  };
}

export function observeDatabaseCheckpointProcess(
  child: ChildProcess,
  mode: 'PASSIVE' | 'TRUNCATE',
  timeoutMs = CHECKPOINT_PROCESS_TIMEOUT_MS,
  settlementGraceMs = CHECKPOINT_PROCESS_SETTLEMENT_GRACE_MS,
): Promise<DatabaseCheckpointResult> {
  return observeWindowsDatabaseChild({
    child,
    owner: 'CHECKPOINT',
    timeoutMs,
    settlementGraceMs,
    ...databaseCheckpointProtocol(mode),
  });
}

export function checkpointDatabaseFileOnWindows(sourcePath: string, busyTimeoutMs: number, mode: 'PASSIVE' | 'TRUNCATE'): Promise<DatabaseCheckpointResult> {
  if (sourcePath.length === 0 || !Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    return Promise.reject(new Error('SQLITE_CHECKPOINT_PROCESS_ARGUMENT_INVALID'));
  }
  return spawnWindowsDatabaseChild({
    owner: 'CHECKPOINT',
    entrypoint: databaseCheckpointEntrypoint,
    sourcePath,
    arguments: [String(busyTimeoutMs), mode],
    timeoutMs: Math.min(CHECKPOINT_PROCESS_TIMEOUT_MS, busyTimeoutMs + CHECKPOINT_PROCESS_SETTLEMENT_GRACE_MS),
    settlementGraceMs: CHECKPOINT_PROCESS_SETTLEMENT_GRACE_MS,
    ...databaseCheckpointProtocol(mode),
  });
}
