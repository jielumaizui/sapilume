import { randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  fsyncSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, dirname, join, resolve, sep } from 'node:path';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import {
  highestAvailableMigrationVersion,
  runMigrations,
} from '../adapters/sqlite/migrations.js';
import {
  checkpointTruncate,
  databaseIntegrityOk,
  databaseReadable,
  forceDefaultDenyPermissions,
  maxAppliedMigrationVersion,
  mergeCurrentSafetyStateIntoStaging,
  readBackupInventory,
  replayDeletionEffects,
} from '../adapters/sqlite/backup-restore-support.js';
import { config } from '../config.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import {
  BACKUP_ARCHIVE_EXTENSION,
  BackupArchiveIncompatible,
  BackupArchiveInvalid,
  decodeBackupArchive,
  encodeBackupArchive,
  ensureBackupKey,
  readBackupKey,
  type BackupInventory,
  type BackupManifest,
} from './backup-archive.js';

/**
 * Encrypted backup / atomic restore orchestration (F0-10).
 *
 * Restore never gambles with the live state. The archive is decrypted and
 * validated into a staging database first (format, key, integrity, schema
 * compatibility), and the staging database is migrated forward so backups
 * from older builds stay restorable. The safety-state merge runs inside the
 * caller's synchronous critical section (consumer paused), and the file
 * switch + reopen happens through adoptStagedDatabase, which always leaves a
 * bootable database in place — the previous file on any failure, the staged
 * one only on success.
 */
export interface BackupRestoreDeps {
  dataDir: string;
  dbPath: string;
  credentials: SecureCredentialStore;
  migrationsDir: string;
  sqliteBusyTimeoutMs: number;
}

/** Backup creation additionally records which installation produced the archive. */
export interface BackupCreateDeps extends BackupRestoreDeps {
  installationId: string;
}

export interface BackupCreateResult {
  path: string;
  createdAtMs: number;
  sizeBytes: number;
}

export interface BackupRestorePreview {
  createdAtMs: number;
  maxMigrationVersion: number;
  installationId: string;
  inventory: BackupInventory;
}

export interface StagedRestore {
  stagingPath: string;
  /** Open handle to the validated staging database; the caller must close it. */
  stagingDb: SqliteDatabase;
  preview: BackupRestorePreview;
}

/** The chosen backup/restore path violates the path rules. */
export class BackupPathInvalid extends Error {
  readonly code = 'BACKUP_PATH_INVALID';

  constructor(detail: string) {
    super(`backup path is invalid: ${detail}`);
    this.name = 'BackupPathInvalid';
  }
}

/**
 * The current database is unreadable, so deletions that happened after the
 * backup cannot be merged. The user must explicitly confirm before old data
 * may be reintroduced; the restored permissions stay default-deny.
 */
export class RestoreMayReintroduceOldData extends Error {
  readonly code = 'RESTORE_MAY_REINTRODUCE_OLD_DATA';

  constructor(readonly backup: BackupRestorePreview) {
    super('restoring requires confirmation: deletions after the backup cannot be known');
    this.name = 'RestoreMayReintroduceOldData';
  }
}

/** The atomic switch itself failed; the previous database is serving again. */
export class RestoreSwitchFailed extends Error {
  readonly code = 'RESTORE_SWITCH_FAILED';

  constructor(cause: unknown) {
    super(`restore switch failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'RestoreSwitchFailed';
    this.cause = cause;
  }
}

/** A backup or restore is already running; the request was rejected untouched. */
export class BackupOperationInProgress extends Error {
  readonly code = 'BACKUP_OPERATION_IN_PROGRESS';

  constructor() {
    super('another backup or restore operation is already in progress');
    this.name = 'BackupOperationInProgress';
  }
}

function previewOf(manifest: BackupManifest): BackupRestorePreview {
  return {
    createdAtMs: manifest.createdAtMs,
    maxMigrationVersion: manifest.maxMigrationVersion,
    installationId: manifest.installationId,
    inventory: manifest.inventory,
  };
}

const SQLITE_HEADER = Buffer.from('SQLite format 3\u0000', 'latin1');
const MANAGED_BACKUP_NAME = new RegExp(
  `^sapilume-backup-.*\\${BACKUP_ARCHIVE_EXTENSION}$`,
);

function defaultBackupPath(dataDir: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return join(
    dataDir,
    'backups',
    `sapilume-backup-${stamp}-${randomBytes(3).toString('hex')}${BACKUP_ARCHIVE_EXTENSION}`,
  );
}

function resolveCreateDestination(dataDir: string, destinationPath: string | undefined): string {
  if (destinationPath === undefined) {
    const destination = defaultBackupPath(dataDir);
    mkdirSync(join(dataDir, 'backups'), { recursive: true });
    return destination;
  }
  if (!isAbsolute(destinationPath)) {
    throw new BackupPathInvalid('destination must be an absolute path');
  }
  if (!destinationPath.endsWith(BACKUP_ARCHIVE_EXTENSION)) {
    throw new BackupPathInvalid(`destination must end with ${BACKUP_ARCHIVE_EXTENSION}`);
  }
  const resolvedDataDir = resolve(dataDir);
  const resolvedDestination = resolve(destinationPath);
  if (
    resolvedDestination === resolvedDataDir ||
    resolvedDestination.startsWith(resolvedDataDir + sep)
  ) {
    throw new BackupPathInvalid('destination must be outside the Sapilume data directory');
  }
  if (!existsSync(dirname(resolvedDestination))) {
    throw new BackupPathInvalid('destination directory does not exist');
  }
  if (existsSync(resolvedDestination)) {
    throw new BackupPathInvalid('destination already exists; an existing backup is never overwritten');
  }
  return resolvedDestination;
}

function resolveRestoreSource(dbPath: string, path: string): string {
  if (!isAbsolute(path)) {
    throw new BackupPathInvalid('backup path must be absolute');
  }
  const resolved = resolve(path);
  if (resolved === resolve(dbPath)) {
    throw new BackupPathInvalid('cannot restore from the live database file');
  }
  if (!existsSync(resolved) || !statSync(resolved).isFile()) {
    throw new BackupPathInvalid('backup file does not exist');
  }
  return resolved;
}

function writeFileDurably(path: string, bytes: Buffer): void {
  const fd = openSync(path, 'w', 0o600);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function removeDatabaseSideFiles(basePath: string): void {
  rmSync(`${basePath}-wal`, { force: true });
  rmSync(`${basePath}-shm`, { force: true });
}

/** Managed backups rotate: only the newest few live in the data directory. */
function pruneManagedBackups(dataDir: string): void {
  const backupsDir = join(dataDir, 'backups');
  let names: string[];
  try {
    names = readdirSync(backupsDir).filter((name) => MANAGED_BACKUP_NAME.test(name));
  } catch {
    return;
  }
  const keep = config.backupManagedRetentionCount.value;
  if (names.length <= keep) {
    return;
  }
  const oldestFirst = names
    .map((name) => {
      try {
        return { name, mtimeMs: statSync(join(backupsDir, name)).mtimeMs };
      } catch {
        // An entry removed concurrently sorts oldest and is pruned first.
        return { name, mtimeMs: 0 };
      }
    })
    .sort((left, right) => left.mtimeMs - right.mtimeMs);
  for (const entry of oldestFirst.slice(0, oldestFirst.length - keep)) {
    rmSync(join(backupsDir, entry.name), { force: true });
  }
}

/**
 * Boot-time sweep of restore/backup scratch files left behind by a crash
 * (staging copies and snapshot temporaries). Never touches real databases:
 * only the two randomized scratch prefixes are removed.
 */
export function sweepBackupScratchFiles(dataDir: string): void {
  let names: string[];
  try {
    names = readdirSync(dataDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith('sapilume.db.restore-staging-') || name.startsWith('.backup-snapshot-')) {
      rmSync(join(dataDir, name), { force: true });
      removeDatabaseSideFiles(join(dataDir, name));
    }
  }
}

/**
 * Creates an encrypted backup of the live database. The snapshot goes through
 * SQLite's online backup API, so a backup is consistent even while the core
 * is serving. Secrets never enter the archive: the database only stores
 * fingerprints, and the backup key itself stays in the OS credential store.
 */
export async function createBackup(
  deps: BackupCreateDeps,
  liveDb: SqliteDatabase,
  destinationPath?: string,
): Promise<BackupCreateResult> {
  const managed = destinationPath === undefined;
  const destination = resolveCreateDestination(deps.dataDir, destinationPath);
  const key = await ensureBackupKey(deps.credentials);
  const snapshotPath = join(deps.dataDir, `.backup-snapshot-${randomUUID()}.db`);
  try {
    await liveDb.backup(snapshotPath);
    const snapshot = openDatabase(snapshotPath, deps.sqliteBusyTimeoutMs);
    let manifest: BackupManifest;
    try {
      // VACUUM before reading the bytes: SQLite row deletes only mark pages
      // free, so without compaction the portable archive would physically
      // carry deleted content in its free pages.
      snapshot.exec('VACUUM');
      if (!databaseIntegrityOk(snapshot)) {
        throw new Error('backup snapshot failed the SQLite integrity check');
      }
      manifest = {
        formatVersion: 1,
        createdAtMs: Date.now(),
        installationId: deps.installationId,
        maxMigrationVersion: maxAppliedMigrationVersion(snapshot),
        inventory: readBackupInventory(snapshot),
      };
    } finally {
      snapshot.close();
    }
    const archive = encodeBackupArchive(key, manifest, readFileSync(snapshotPath));
    const temporary = `${destination}.tmp-${randomBytes(4).toString('hex')}`;
    try {
      writeFileDurably(temporary, archive);
      renameSync(temporary, destination);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
    if (managed) {
      pruneManagedBackups(deps.dataDir);
    }
    return { path: destination, createdAtMs: manifest.createdAtMs, sizeBytes: archive.length };
  } finally {
    rmSync(snapshotPath, { force: true });
    removeDatabaseSideFiles(snapshotPath);
  }
}

/**
 * Decrypts, validates and migrates the staged database. Purely additive to
 * the caller's world: nothing about the current database is read or written
 * here. The returned staging handle stays open so the caller can run the
 * safety-state merge inside its synchronous critical section.
 */
export async function stageRestoredDatabase(
  deps: BackupRestoreDeps,
  path: string,
): Promise<StagedRestore> {
  const source = resolveRestoreSource(deps.dbPath, path);
  const key = await readBackupKey(deps.credentials);
  const highestAvailable = highestAvailableMigrationVersion(deps.migrationsDir);
  const { manifest, databaseBytes } = decodeBackupArchive(
    key,
    readFileSync(source),
    highestAvailable,
  );
  if (databaseBytes.length < 100 || !databaseBytes.subarray(0, 16).equals(SQLITE_HEADER)) {
    throw new BackupArchiveInvalid('embedded payload is not a SQLite database');
  }
  const preview = previewOf(manifest);

  const stagingPath = join(deps.dataDir, `sapilume.db.restore-staging-${randomUUID()}`);
  writeFileSync(stagingPath, databaseBytes, { mode: 0o600 });
  let staging: SqliteDatabase | null = null;
  try {
    try {
      staging = openDatabase(stagingPath, deps.sqliteBusyTimeoutMs);
    } catch {
      throw new BackupArchiveInvalid('embedded payload cannot be opened as SQLite');
    }
    let integrityOk = false;
    let applied = 0;
    try {
      integrityOk = databaseIntegrityOk(staging);
      if (integrityOk) {
        applied = maxAppliedMigrationVersion(staging);
      }
    } catch {
      throw new BackupArchiveInvalid('embedded database is unreadable');
    }
    if (!integrityOk) {
      throw new BackupArchiveInvalid('embedded database failed the SQLite integrity check');
    }
    if (applied > highestAvailable) {
      throw new BackupArchiveIncompatible(
        `backup schema v${applied} is newer than this build (v${highestAvailable})`,
      );
    }
    // Migrate the staging copy forward so a backup taken on an older build
    // restores against the current schema. The post-switch migration then
    // finds nothing to do.
    runMigrations(staging, deps.migrationsDir);
    return { stagingPath, stagingDb: staging, preview };
  } catch (error) {
    if (staging !== null && staging.isOpen) {
      staging.close();
    }
    rmSync(stagingPath, { force: true });
    removeDatabaseSideFiles(stagingPath);
    throw error;
  }
}

/**
 * The safety merge, designed for the caller's synchronous critical section
 * (consumer paused, current database still open). Returns 'merged' when the
 * current safety state was carried over, 'default-deny' when the current
 * database could not be read and the backup's permissions were suppressed.
 *
 * A merge failure while the current database still reads fine is a genuine
 * defect and is rethrown as-is; only a genuinely unreadable current database
 * falls into the confirmation-gated default-deny path.
 */
export function applyCurrentSafetyStateOrDefaultDeny(
  stagingDb: SqliteDatabase,
  current: { db: SqliteDatabase | null; exists: boolean },
  options: {
    confirmReintroduceOldData?: boolean | undefined;
    preview: BackupRestorePreview;
  },
): 'merged' | 'default-deny' {
  if (current.db !== null) {
    try {
      // Merge and the deletion replay commit atomically: a backup must not
      // resurrect content the current database deleted after the backup.
      stagingDb.transaction(() => {
        mergeCurrentSafetyStateIntoStaging(current.db as SqliteDatabase, stagingDb);
        replayDeletionEffects(stagingDb);
      });
      return 'merged';
    } catch (error) {
      if (databaseReadable(current.db)) {
        throw error;
      }
    }
  }
  // 'exists' distinguishes "a database is there but unreadable" (confirm) from
  // "no database yet" (fresh install, nothing to protect).
  if (current.exists && options.confirmReintroduceOldData !== true) {
    throw new RestoreMayReintroduceOldData(options.preview);
  }
  stagingDb.transaction(() => {
    forceDefaultDenyPermissions(stagingDb, Date.now());
    // The backup's own tombstones may carry an unfinished cascade (a crash
    // between the tombstone commit and propagation); replay is idempotent.
    replayDeletionEffects(stagingDb);
  });
  return 'default-deny';
}

/** Checkpoints and closes the staged database, leaving a single-file image. */
export function sealStagedDatabase(staged: StagedRestore): void {
  // Compact after the merge/replay: row deletes only free pages, and the
  // restored live database should not carry re-deleted content in them.
  staged.stagingDb.exec('VACUUM');
  checkpointTruncate(staged.stagingDb);
  staged.stagingDb.close();
  const leftoverWal = `${staged.stagingPath}-wal`;
  if (existsSync(leftoverWal) && statSync(leftoverWal).size > 0) {
    throw new Error('staged database still has journaled content after checkpoint');
  }
  removeDatabaseSideFiles(staged.stagingPath);
}

/**
 * The synchronous file switch plus adoption: the current file moves aside to
 * `.pre-restore` (only the latest copy is kept, bounding disk growth), the
 * staged file takes its place, and `adopt` reopens and migrates it. Every
 * failure — rename or adopt — puts the previous file back first, so a
 * bootable database is always left behind. Callers must have closed every
 * handle to the current database first.
 */
export function adoptStagedDatabase(
  dbPath: string,
  stagingPath: string,
  adopt: (dbPath: string) => void,
): void {
  const preRestore = `${dbPath}.pre-restore`;
  rmSync(preRestore, { force: true, recursive: true });
  removeDatabaseSideFiles(preRestore);
  let switched = false;
  try {
    if (existsSync(dbPath)) {
      renameSync(dbPath, preRestore);
    }
    removeDatabaseSideFiles(dbPath);
    renameSync(stagingPath, dbPath);
    switched = true;
    adopt(dbPath);
  } catch (error) {
    if (switched) {
      if (existsSync(dbPath)) {
        rmSync(dbPath, { force: true });
      }
      removeDatabaseSideFiles(dbPath);
      if (existsSync(preRestore)) {
        renameSync(preRestore, dbPath);
      }
    } else if (!existsSync(dbPath) && existsSync(preRestore)) {
      renameSync(preRestore, dbPath);
    }
    throw error;
  }
}

/**
 * Boot-time recovery for a crash inside the switch: the database file is
 * gone but the `.pre-restore` copy survived, so put it back instead of
 * letting the core boot into a fresh empty database.
 */
export function recoverInterruptedSwitch(dbPath: string): void {
  if (!existsSync(dbPath) && existsSync(`${dbPath}.pre-restore`)) {
    renameSync(`${dbPath}.pre-restore`, dbPath);
  }
}

/** Removes staging leftovers; safe to call after a successful adoption. */
export function cleanupStagedRestore(stagingPath: string): void {
  rmSync(stagingPath, { force: true });
  removeDatabaseSideFiles(stagingPath);
}
