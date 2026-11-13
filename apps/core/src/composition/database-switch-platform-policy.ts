import { baselineDatabasePhysicalFiles, adoptStagedDatabase, recoverInterruptedSwitch, type DatabasePhysicalFiles } from './backup-restore.js';
import {
  removeWindowsSqliteFileSet,
  removeWindowsSqliteFileSetAsync,
  sweepWindowsSqliteBackupScratchFiles,
  windowsSqliteFileSetPaths,
} from '../adapters/sqlite/windows-sqlite-physical-files.js';
import { adoptStagedDatabaseOnWindows, recoverInterruptedWindowsSwitch } from './windows-database-switch.js';
import type { AdoptedDatabaseCommit } from './database-switch-contract.js';

export interface DatabaseSwitchPlatformPolicy {
  readonly physicalFiles: DatabasePhysicalFiles;
  recover(dbPath: string): void;
  adopt(
    dbPath: string,
    stagingPath: string,
    validate: (adoptedPath: string) => void | Promise<void>,
    canRollback?: () => boolean,
  ): Promise<AdoptedDatabaseCommit>;
}

export const baselineDatabaseSwitchPlatformPolicy: DatabaseSwitchPlatformPolicy = Object.freeze({
  physicalFiles: baselineDatabasePhysicalFiles,
  recover: recoverInterruptedSwitch,
  adopt: adoptStagedDatabase,
});

export const windowsDatabasePhysicalFiles: DatabasePhysicalFiles = Object.freeze({
  fileSetPaths: windowsSqliteFileSetPaths,
  cleanupDatabaseFileSet: removeWindowsSqliteFileSet,
  cleanupDatabaseFileSetAsync: removeWindowsSqliteFileSetAsync,
  sweepBackupScratchFiles: sweepWindowsSqliteBackupScratchFiles,
});

export const windowsDatabaseSwitchPlatformPolicy: DatabaseSwitchPlatformPolicy = Object.freeze({
  physicalFiles: windowsDatabasePhysicalFiles,
  recover: recoverInterruptedWindowsSwitch,
  adopt: (dbPath: string, stagingPath: string, validate: (adoptedPath: string) => void | Promise<void>, canRollback?: () => boolean) =>
    adoptStagedDatabaseOnWindows(dbPath, stagingPath, validate, undefined, canRollback),
});

/** The only host selector for startup recovery and offline database adoption. */
export function databaseSwitchPlatformPolicyFor(platformKind: string): DatabaseSwitchPlatformPolicy {
  return platformKind === 'windows' || platformKind === 'win32' ? windowsDatabaseSwitchPlatformPolicy : baselineDatabaseSwitchPlatformPolicy;
}
