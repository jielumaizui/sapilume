import type { SqliteDatabase } from './database.js';

export interface SqliteCheckpointPort {
  readonly isOpen: boolean;
  enableAutomaticWriteAheadLogCheckpoints(): void;
  waitForWriteAheadLogCheckpoint(signal?: AbortSignal): Promise<void>;
  waitForActiveWriteAheadLogCheckpoint(signal: AbortSignal): Promise<void>;
  drainWriteAheadLogCheckpoint(): Promise<void>;
  close(): void;
}

export function requireSqliteCheckpointPort(database: SqliteDatabase): SqliteCheckpointPort {
  const candidate = database as SqliteDatabase & Partial<SqliteCheckpointPort>;
  if (
    typeof candidate.enableAutomaticWriteAheadLogCheckpoints !== 'function' ||
    typeof candidate.waitForWriteAheadLogCheckpoint !== 'function' ||
    typeof candidate.waitForActiveWriteAheadLogCheckpoint !== 'function' ||
    typeof candidate.drainWriteAheadLogCheckpoint !== 'function'
  )
    throw new Error('SQLITE_CHECKPOINT_PORT_REQUIRED');
  return candidate as SqliteDatabase & SqliteCheckpointPort;
}
