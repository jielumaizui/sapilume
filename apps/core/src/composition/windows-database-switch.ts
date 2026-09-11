import { existsSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  removeWindowsSqliteFileSet,
  removeWindowsSqliteFileSetAsync,
  WINDOWS_SQLITE_SIDECAR_SUFFIXES,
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
  if (windowsSqliteFileSetPaths(target).some((path) => existsSync(path))) throw new Error(`database move target is occupied: ${target}`);
  const moved: string[] = [];
  try {
    // The main file marks a complete move; interrupted sidecar moves retain
    // it at the source so startup cannot mistake a partial target for a set.
    for (const suffix of [...WINDOWS_SQLITE_SIDECAR_SUFFIXES, '']) {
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
    throw Object.assign(new AggregateError(failures, 'database file-set move and rollback both failed'), { databaseFileRollbackSafe: false });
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

function assertFileSetHasMain(basePath: string, fileSystem: WindowsDatabaseSwitchFileSystem): void {
  if (fileSystem.fileSetExists(basePath) && !fileSystem.mainExists(basePath)) {
    throw new Error(`database file set has sidecars without its main file: ${basePath}`);
  }
}

export function windowsDatabaseFileRollbackBlocked(error: unknown): boolean {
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
  if (fileSystem.fileSetExists(preRestore))
    throw Object.assign(new Error('database precommit recovery is required before adoption'), { databaseFileRollbackSafe: false });
  assertFileSetHasMain(dbPath, fileSystem);
  const hadCurrent = fileSystem.mainExists(dbPath);
  if (!hadCurrent && fileSystem.fileSetExists(committedRetired))
    throw Object.assign(new Error('committed database is missing while its retired files remain'), { databaseFileRollbackSafe: false });
  await fileSystem.removeFileSet(committedRetired);
  let currentMoved = false;
  let validation: WindowsAdoptedDatabaseValidation | void = undefined;
  try {
    if (hadCurrent) {
      fileSystem.moveFileSet(dbPath, preRestore);
      currentMoved = true;
    }
    fileSystem.moveFileSet(stagingPath, dbPath);
    fileSystem.syncDirectory(parent);
    validation = await validate(dbPath);
    if (hadCurrent) {
      fileSystem.moveFileSet(preRestore, committedRetired);
      fileSystem.syncDirectory(parent);
    }
  } catch (error) {
    const failures: unknown[] = [error];
    if (validation !== undefined) {
      try {
        failures.push(...(await validation.rollback()));
      } catch (rollbackError) {
        failures.push(rollbackError);
        if (windowsDatabaseFileRollbackBlocked(rollbackError)) {
          throw new AggregateError(failures, 'restore candidate retirement failed before file rollback');
        }
      }
    }
    if (windowsDatabaseFileRollbackBlocked(error) || (hadCurrent && !currentMoved)) {
      throw failures.length === 1 ? error : new AggregateError(failures, 'restore switch failed before safe file rollback');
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
    throw failures.length === 1 ? error : Object.assign(new AggregateError(failures, 'restore switch rollback failed'), { databaseFileRollbackSafe: false });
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
    if (fileSystem.fileSetExists(committedRetired)) throw new Error('database retirement is split between precommit and committed paths');
    assertFileSetHasMain(dbPath, fileSystem);
    fileSystem.removeFileSetSync(dbPath);
    fileSystem.moveFileSet(preRestore, dbPath);
    fileSystem.removeFileSetSync(committedRetired);
    fileSystem.syncDirectory(dirname(dbPath));
    return;
  }
  if (fileSystem.fileSetExists(committedRetired)) {
    if (!fileSystem.mainExists(dbPath)) throw new Error('committed database is missing while its retired files remain');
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
