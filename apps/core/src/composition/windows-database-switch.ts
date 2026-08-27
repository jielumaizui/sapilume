import { existsSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  removeWindowsSqliteFileSet,
  removeWindowsSqliteFileSetAsync,
  WINDOWS_SQLITE_FILE_SUFFIXES,
  windowsSqliteFileSetPaths,
} from '../adapters/sqlite/windows-sqlite-physical-files.js';
import { fsyncDirectory } from './fs-target-discipline.js';

export interface WindowsDatabaseSwitchFileSystem {
  readonly fileSetExists: (basePath: string) => boolean;
  readonly mainExists: (basePath: string) => boolean;
  readonly removeFileSet: (basePath: string) => Promise<void>;
  readonly removeFileSetSync: (basePath: string) => void;
  readonly moveFileSet: (source: string, target: string) => void;
  readonly syncDirectory: (path: string) => void;
}

function moveFileSet(source: string, target: string): void {
  if (!existsSync(source)) throw new Error(`database file is missing: ${source}`);
  const moved: string[] = [];
  try {
    for (const suffix of WINDOWS_SQLITE_FILE_SUFFIXES) {
      if (!existsSync(`${source}${suffix}`)) continue;
      renameSync(`${source}${suffix}`, `${target}${suffix}`);
      moved.push(suffix);
    }
  } catch (error) {
    const failures: unknown[] = [error];
    for (const suffix of moved.reverse()) {
      try {
        renameSync(`${target}${suffix}`, `${source}${suffix}`);
      } catch (rollbackError) {
        failures.push(rollbackError);
      }
    }
    if (failures.length === 1) throw error;
    throw new AggregateError(failures, 'database file-set move and rollback both failed');
  }
}

export const windowsDatabaseSwitchFileSystem: WindowsDatabaseSwitchFileSystem = {
  fileSetExists: (basePath) => windowsSqliteFileSetPaths(basePath).some((path) => existsSync(path)),
  mainExists: existsSync,
  removeFileSet: removeWindowsSqliteFileSetAsync,
  removeFileSetSync: removeWindowsSqliteFileSet,
  moveFileSet,
  syncDirectory: fsyncDirectory,
};

async function removeIndependentFileSets(basePaths: readonly string[], fileSystem: WindowsDatabaseSwitchFileSystem): Promise<void> {
  const failures: unknown[] = [];
  for (const basePath of basePaths) {
    try {
      await fileSystem.removeFileSet(basePath);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'restore switch preparation cleanup failed');
}

function assertFileSetHasMain(basePath: string, fileSystem: WindowsDatabaseSwitchFileSystem): void {
  if (fileSystem.fileSetExists(basePath) && !fileSystem.mainExists(basePath)) {
    throw new Error(`database file set has sidecars without its main file: ${basePath}`);
  }
}

function rollbackBlocked(error: unknown): boolean {
  const pending = [error];
  const visited = new Set<object>();
  while (pending.length > 0) {
    const candidate = pending.pop();
    if (candidate === null || typeof candidate !== 'object' || visited.has(candidate)) continue;
    visited.add(candidate);
    if ((candidate as { readonly databaseFileRollbackSafe?: unknown }).databaseFileRollbackSafe === false) return true;
    const nested = (candidate as { readonly errors?: unknown }).errors;
    if (Array.isArray(nested)) pending.push(...nested);
  }
  return false;
}

export interface WindowsAdoptedDatabaseValidation {
  /** Retires the activated candidate before the file owner rolls back. */
  readonly rollback: () => Promise<readonly unknown[]>;
}

export interface WindowsAdoptedDatabaseCommit {
  readonly cleanupPending: { readonly path: string; readonly error: unknown } | null;
}

/** Windows-only transaction owner for the precommit, validation, commit and cleanup markers. */
export async function adoptStagedDatabaseOnWindows(
  dbPath: string,
  stagingPath: string,
  validate: (adoptedPath: string) => void | WindowsAdoptedDatabaseValidation | Promise<void | WindowsAdoptedDatabaseValidation>,
  fileSystem: WindowsDatabaseSwitchFileSystem = windowsDatabaseSwitchFileSystem,
): Promise<WindowsAdoptedDatabaseCommit> {
  const parent = dirname(dbPath);
  const preRestore = `${dbPath}.pre-restore`;
  const committedRetired = `${dbPath}.pre-restore-committed`;
  await removeIndependentFileSets([preRestore, committedRetired], fileSystem);
  assertFileSetHasMain(dbPath, fileSystem);
  const hadCurrent = fileSystem.mainExists(dbPath);
  let validation: WindowsAdoptedDatabaseValidation | void = undefined;
  try {
    if (hadCurrent) fileSystem.moveFileSet(dbPath, preRestore);
    fileSystem.moveFileSet(stagingPath, dbPath);
    fileSystem.syncDirectory(parent);
    validation = await validate(dbPath);
    if (hadCurrent) {
      fileSystem.moveFileSet(preRestore, committedRetired);
      fileSystem.syncDirectory(parent);
    }
  } catch (error) {
    const failures: unknown[] = [error];
    if (rollbackBlocked(error)) throw error;
    if (validation !== undefined) {
      try {
        failures.push(...(await validation.rollback()));
      } catch (rollbackError) {
        failures.push(rollbackError);
        if (rollbackBlocked(rollbackError)) {
          throw new AggregateError(failures, 'restore candidate retirement failed before file rollback');
        }
      }
    }
    try {
      if (hadCurrent && !fileSystem.fileSetExists(preRestore) && fileSystem.fileSetExists(committedRetired)) {
        assertFileSetHasMain(committedRetired, fileSystem);
        fileSystem.moveFileSet(committedRetired, preRestore);
      }
      await fileSystem.removeFileSet(dbPath);
      if (hadCurrent && fileSystem.fileSetExists(preRestore)) {
        assertFileSetHasMain(preRestore, fileSystem);
        fileSystem.moveFileSet(preRestore, dbPath);
      }
      fileSystem.syncDirectory(parent);
    } catch (rollbackError) {
      failures.push(rollbackError);
    }
    throw failures.length === 1 ? error : new AggregateError(failures, 'restore switch rollback failed');
  }

  let cleanupError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await fileSystem.removeFileSet(committedRetired);
      fileSystem.syncDirectory(parent);
      return { cleanupPending: null };
    } catch (error) {
      cleanupError = error;
    }
  }
  return { cleanupPending: { path: committedRetired, error: cleanupError } };
}

/** Startup recovery for the Windows precommit and committed-cleanup markers. */
export function recoverInterruptedWindowsSwitch(dbPath: string, fileSystem: WindowsDatabaseSwitchFileSystem = windowsDatabaseSwitchFileSystem): void {
  const preRestore = `${dbPath}.pre-restore`;
  const committedRetired = `${dbPath}.pre-restore-committed`;
  if (fileSystem.fileSetExists(preRestore)) {
    assertFileSetHasMain(preRestore, fileSystem);
    fileSystem.removeFileSetSync(dbPath);
    fileSystem.moveFileSet(preRestore, dbPath);
    fileSystem.removeFileSetSync(committedRetired);
    fileSystem.syncDirectory(dirname(dbPath));
    return;
  }
  if (fileSystem.fileSetExists(committedRetired)) {
    fileSystem.removeFileSetSync(committedRetired);
    fileSystem.syncDirectory(dirname(dbPath));
  }
}

/** Consumes a committed cleanup receipt transferred to the Windows root lifecycle. */
export function cleanupRetiredWindowsDatabaseArtifact(path: string, fileSystem: WindowsDatabaseSwitchFileSystem = windowsDatabaseSwitchFileSystem): void {
  if (!path.endsWith('.pre-restore-committed')) throw new Error('WINDOWS_RETIRED_DATABASE_ARTIFACT_INVALID');
  fileSystem.removeFileSetSync(path);
  fileSystem.syncDirectory(dirname(path));
}
