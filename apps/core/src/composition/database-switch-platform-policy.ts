import { baselineDatabasePhysicalFiles, adoptStagedDatabase, recoverInterruptedSwitch, type DatabasePhysicalFiles } from './backup-restore.js';
import {
  removeWindowsSqliteFileSet,
  removeWindowsSqliteFileSetAsync,
  sweepWindowsSqliteBackupScratchFiles,
  windowsSqliteFileSetPaths,
} from '../adapters/sqlite/windows-sqlite-physical-files.js';
import { adoptStagedDatabaseOnWindows, recoverInterruptedWindowsSwitch } from './windows-database-switch.js';

export interface DatabaseSwitchPlatformPolicy {
  readonly physicalFiles: DatabasePhysicalFiles;
  recover(dbPath: string): void;
  adopt(dbPath: string, stagingPath: string, validate: (adoptedPath: string) => void | Promise<void>): Promise<void>;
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
  adopt: async (dbPath: string, stagingPath: string, validate: (adoptedPath: string) => void | Promise<void>) => {
    const adoption = await adoptStagedDatabaseOnWindows(dbPath, stagingPath, validate);
    if (adoption.cleanupPending !== null) {
      const { path, error } = adoption.cleanupPending;
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`RESTORE_COMMITTED_CLEANUP_PENDING: ${path} (${message})`);
    }
  },
});

/** The only host selector for startup recovery and offline database adoption. */
export function databaseSwitchPlatformPolicyFor(platformKind: string): DatabaseSwitchPlatformPolicy {
  return platformKind === 'windows' || platformKind === 'win32' ? windowsDatabaseSwitchPlatformPolicy : baselineDatabaseSwitchPlatformPolicy;
}
