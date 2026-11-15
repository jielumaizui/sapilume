import { toNamespacedPath } from 'node:path';
import Database from 'better-sqlite3';
import { cleanupAndRethrow } from '../../support/resource-cleanup.js';
import { SqliteDatabase } from './database.js';

function initializeSqliteReadonlyDriver(driver: Database.Database, busyTimeoutMs: number): void {
  driver.pragma('foreign_keys = ON');
  driver.pragma('query_only = ON');
  driver.pragma(`busy_timeout = ${Math.trunc(busyTimeoutMs)}`);
}

/** Existing file only; Context workers and snapshot readers cannot create or write it. */
export function openReadonlyDatabase(filePath: string, busyTimeoutMs: number): SqliteDatabase {
  const driver = new Database(filePath, { readonly: true, fileMustExist: true });
  try {
    initializeSqliteReadonlyDriver(driver, busyTimeoutMs);
    return new SqliteDatabase(driver);
  } catch (error) {
    driver.close();
    throw error;
  }
}

export function openWindowsReadonlyDatabase(filePath: string, busyTimeoutMs: number): SqliteDatabase {
  const driver = new Database(toNamespacedPath(filePath), { readonly: true, fileMustExist: true });
  try {
    initializeSqliteReadonlyDriver(driver, busyTimeoutMs);
    return new SqliteDatabase(driver);
  } catch (error) {
    cleanupAndRethrow(error, 'Windows SQLite initialization and driver close both failed', [() => driver.close()]);
  }
}
