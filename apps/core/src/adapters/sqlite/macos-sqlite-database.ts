import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { cleanupAndRethrow } from '../../support/resource-cleanup.js';
import { CheckpointSqliteDatabase, databaseWalBytes, type CheckpointSqliteDatabaseDependencies } from './checkpoint-sqlite-database.js';
import { initializeSqliteWriterDriver } from './database.js';

/** Keeps macOS page/cache/backup policy while owning checkpoint publication off-thread. */
export function openMacOSDatabase(
  filePath: string,
  busyTimeoutMs: number,
  dependencies: Omit<CheckpointSqliteDatabaseDependencies, 'inheritedWriteAheadLog'> = {},
): CheckpointSqliteDatabase {
  mkdirSync(dirname(filePath), { recursive: true });
  const inheritedWriteAheadLog = databaseWalBytes(filePath) > 32;
  const driver = new Database(filePath);
  try {
    initializeSqliteWriterDriver(driver, busyTimeoutMs);
    return new CheckpointSqliteDatabase(driver, { ...dependencies, inheritedWriteAheadLog });
  } catch (error) {
    cleanupAndRethrow(error, 'macOS SQLite initialization and driver close both failed', [() => driver.close()]);
  }
}
