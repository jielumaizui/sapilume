import { randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  fsyncSync,
  linkSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, dirname, join, resolve, sep } from 'node:path';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import {
  highestAvailableMigrationVersion,
  runMigrations,
} from '../adapters/sqlite/migrations.js';
import {
  backupInventoryDisagrees,
  checkpointTruncate,
  databaseIntegrityOk,
  databaseReadable,
  forceDefaultDenyPermissions,
  maxAppliedMigrationVersion,
  mergeCurrentSafetyStateIntoStaging,
  readBackupInventory,
  restorableDatabaseIssue,
} from '../adapters/sqlite/backup-restore-support.js';
import { config } from '../config.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import type {
  CodexInstallationProbe,
  CodexPluginProbe,
} from '../gateway/local-agent-gateway/local-agent-gateway.js';
import { ActivityLog } from '../support/activity-log.js';
import { cleanupAndRethrow } from '../support/resource-cleanup.js';
import { buildCoreStack } from './core-stack.js';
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
  } catch (error) {
    cleanupAndRethrow(error, 'durable file write failed and the descriptor could not close', [
      () => closeSync(fd),
    ]);
  }
  closeSync(fd);
}

function removeDatabaseSideFiles(basePath: string): void {
  removeDatabasePaths(
    [`${basePath}-wal`, `${basePath}-shm`],
    'one or more SQLite sidecars could not be removed',
  );
}

function removeDatabaseFileSet(basePath: string): void {
  removeDatabasePaths(
    [basePath, `${basePath}-wal`, `${basePath}-shm`],
    'one or more SQLite database files could not be removed',
  );
}

function removeDatabasePaths(paths: string[], message: string): void {
  const failures: unknown[] = [];
  for (const path of paths) {
    try {
      rmSync(path, { force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, message);
  }
}

/** Moves the SQLite main file and any WAL/SHM sidecars as one recoverable set. */
function moveDatabaseFileSet(sourceBase: string, targetBase: string): void {
  if (!existsSync(sourceBase)) {
    throw new Error(`database file is missing: ${sourceBase}`);
  }
  const movedSuffixes: string[] = [];
  try {
    for (const suffix of ['', '-wal', '-shm']) {
      const source = `${sourceBase}${suffix}`;
      if (!existsSync(source)) {
        continue;
      }
      renameSync(source, `${targetBase}${suffix}`);
      movedSuffixes.push(suffix);
    }
  } catch (error) {
    const rollbackFailures: unknown[] = [];
    for (const suffix of movedSuffixes.reverse()) {
      try {
        renameSync(`${targetBase}${suffix}`, `${sourceBase}${suffix}`);
      } catch (rollbackError) {
        rollbackFailures.push(rollbackError);
      }
    }
    if (rollbackFailures.length > 0) {
      throw new AggregateError(
        [error, ...rollbackFailures],
        'SQLite file-set move failed and one or more moved files could not be rolled back',
      );
    }
    throw error;
  }
}

interface DatabaseSwitch {
  readonly preRestore: string;
  readonly hadCurrent: boolean;
}

function switchToStagedDatabase(dbPath: string, stagingPath: string): DatabaseSwitch {
  const preRestore = `${dbPath}.pre-restore`;
  removeDatabaseFileSet(preRestore);
  const hadCurrent = existsSync(dbPath);
  if (hadCurrent) {
    moveDatabaseFileSet(dbPath, preRestore);
  } else {
    // An interrupted external cleanup can leave sidecars without a main file;
    // they cannot belong to the incoming staged database.
    removeDatabaseSideFiles(dbPath);
  }
  try {
    moveDatabaseFileSet(stagingPath, dbPath);
  } catch (error) {
    if (hadCurrent) {
      try {
        moveDatabaseFileSet(preRestore, dbPath);
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          'staged database switch failed and the previous file set could not be restored',
        );
      }
    }
    throw error;
  }
  return { preRestore, hadCurrent };
}

function rollBackDatabaseSwitch(dbPath: string, switched: DatabaseSwitch): void {
  const rollbackFailures: unknown[] = [];
  try {
    removeDatabaseFileSet(dbPath);
  } catch (error) {
    rollbackFailures.push(error);
  }
  if (switched.hadCurrent) {
    try {
      moveDatabaseFileSet(switched.preRestore, dbPath);
    } catch (error) {
      rollbackFailures.push(error);
    }
  }
  if (rollbackFailures.length > 0) {
    throw new AggregateError(
      rollbackFailures,
      'one or more SQLite files could not be restored after adoption failure',
    );
  }
}

/** Managed backups rotate: only the newest few live in the data directory. */
function pruneManagedBackups(dataDir: string): void {
  const backupsDir = join(dataDir, 'backups');
  let names: string[];
  try {
    names = readdirSync(backupsDir).filter((name) => MANAGED_BACKUP_NAME.test(name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw error;
  }
  const keep = config.backupManagedRetentionCount.value;
  if (names.length <= keep) {
    return;
  }
  const oldestFirst = names
    .flatMap((name) => {
      try {
        return [{ name, mtimeMs: statSync(join(backupsDir, name)).mtimeMs }];
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          // A concurrently removed entry no longer counts toward retention.
          return [];
        }
        throw error;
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
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw error;
  }
  for (const name of names) {
    if (name.startsWith('sapilume.db.restore-staging-') || name.startsWith('.backup-snapshot-')) {
      removeDatabaseFileSet(join(dataDir, name));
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
  let result: BackupCreateResult;
  let destinationCommitted = false;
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
      const semanticIssue = restorableDatabaseIssue(snapshot, deps.installationId);
      if (semanticIssue !== null) {
        throw new Error(`backup snapshot is not restorable: ${semanticIssue}`);
      }
      manifest = {
        formatVersion: 1,
        createdAtMs: Date.now(),
        installationId: deps.installationId,
        maxMigrationVersion: maxAppliedMigrationVersion(snapshot),
        inventory: readBackupInventory(snapshot),
      };
    } catch (error) {
      cleanupAndRethrow(error, 'backup snapshot failed and its database could not close', [
        () => snapshot.close(),
      ]);
    }
    snapshot.close();
    const archive = encodeBackupArchive(key, manifest, readFileSync(snapshotPath));
    const temporary = `${destination}.tmp-${randomBytes(4).toString('hex')}`;
    try {
      writeFileDurably(temporary, archive);
      // The earlier existence check is only user feedback; the hard-link
      // publication is the actual no-clobber boundary. A file created by
      // another process during snapshotting wins instead of being replaced.
      linkSync(temporary, destination);
      destinationCommitted = true;
      unlinkSync(temporary);
    } catch (error) {
      cleanupAndRethrow(error, 'backup archive write failed and its temporary file remained', [
        () => rmSync(temporary, { force: true }),
      ]);
    }
    if (managed) {
      pruneManagedBackups(deps.dataDir);
    }
    removeDatabaseFileSet(snapshotPath);
    result = { path: destination, createdAtMs: manifest.createdAtMs, sizeBytes: archive.length };
  } catch (error) {
    cleanupAndRethrow(error, 'backup failed and one or more output or snapshot files remained', [
      () => removeDatabaseFileSet(snapshotPath),
      () => {
        if (destinationCommitted) {
          rmSync(destination);
        }
      },
    ]);
  }
  return result;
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
  let staging: SqliteDatabase | null = null;
  try {
    writeFileSync(stagingPath, databaseBytes, { mode: 0o600 });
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
    if (applied !== manifest.maxMigrationVersion) {
      throw new BackupArchiveInvalid(
        'manifest schema version does not match the embedded database',
      );
    }
    if (applied >= 4) {
      const actualProjects =
        staging.get<{ n: number }>('SELECT COUNT(*) AS n FROM uc_projects')?.n ?? 0;
      if (actualProjects !== manifest.inventory.projects) {
        throw new BackupArchiveInvalid('manifest project inventory does not match the database');
      }
      if (applied >= 8) {
        if (backupInventoryDisagrees(staging, manifest.inventory)) {
          throw new BackupArchiveInvalid('manifest inventory does not match the database');
        }
      }
    }
    // Migrate the staging copy forward so a backup taken on an older build
    // restores against the current schema. The post-switch migration then
    // finds nothing to do.
    runMigrations(staging, deps.migrationsDir);
    if (maxAppliedMigrationVersion(staging) !== highestAvailable) {
      throw new BackupArchiveInvalid('embedded database did not migrate to the current schema');
    }
    const semanticIssue = restorableDatabaseIssue(staging, manifest.installationId);
    if (semanticIssue !== null) {
      throw new BackupArchiveInvalid(semanticIssue);
    }
    return { stagingPath, stagingDb: staging, preview };
  } catch (error) {
    cleanupAndRethrow(error, 'restore staging failed and one or more resources remained', [
      () => {
        if (staging !== null && staging.isOpen) {
          staging.close();
        }
      },
      () => removeDatabaseFileSet(stagingPath),
    ]);
  }
}

/**
 * The staging owner-graph dependencies: staging reconciliation builds the
 * same CoreStack (and therefore the same lifecycle/owner-work registries)
 * as first boot and the atomic restore switch. The runner it builds is
 * never started on staging.
 */
export interface StagingOwnerReconcileDeps {
  requestedDataDir: string;
  installationId: string | null;
  credentials: SecureCredentialStore;
  codexProbe?: CodexInstallationProbe | undefined;
  codexPluginProbe?: CodexPluginProbe | undefined;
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
  reconcile: StagingOwnerReconcileDeps,
): 'merged' | 'default-deny' {
  if (current.db !== null) {
    try {
      // Merge and the deletion replay commit atomically: a backup must not
      // resurrect content the current database deleted after the backup.
      // The replay runs through the same owner registry as a live boot.
      stagingDb.transaction(() => {
        // Replacing the current grant set can briefly leave a staged manual
        // import operation pointing at its historical grant. That is a real
        // foreign-key relationship, not something to disable: defer it only
        // for this outer atomic restore so owner-driven deletion replay can
        // remove a post-backup import before SQLite validates the final
        // graph at commit. Any unresolved reference still aborts the restore.
        stagingDb.exec('PRAGMA defer_foreign_keys = ON');
        mergeCurrentSafetyStateIntoStaging(current.db as SqliteDatabase, stagingDb);
        buildCoreStack({
          database: stagingDb,
          installationId: reconcile.installationId,
          requestedDataDir: reconcile.requestedDataDir,
          credentials: reconcile.credentials,
          codexProbe: reconcile.codexProbe,
          codexPluginProbe: reconcile.codexPluginProbe,
        }).dataLifecycle.replayDeletionBarriers();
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
    // The backup's own tombstones may carry an unfinished cascade, and
    // accepted payloads from an unverified lineage cannot be executed
    // safely. Both are resolved through the same owner registry as a live
    // boot: the capture owner discards its own buffer with an audit record,
    // then the lifecycle owners replay their barriers.
    const stagingStack = buildCoreStack({
      database: stagingDb,
      installationId: reconcile.installationId,
      requestedDataDir: reconcile.requestedDataDir,
      credentials: reconcile.credentials,
      codexProbe: reconcile.codexProbe,
      codexPluginProbe: reconcile.codexPluginProbe,
    });
    const discarded = stagingStack.connectorInbox.discardUnverifiedAccepted(Date.now());
    if (discarded > 0) {
      new ActivityLog(stagingDb).record(
        'RESTORE_UNVERIFIED_INBOX_DISCARDED',
        'connector-inbox',
        'restore',
        `${discarded} unverified accepted event(s) discarded`,
      );
    }
    stagingStack.dataLifecycle.replayDeletionBarriers();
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
  const switched = switchToStagedDatabase(dbPath, stagingPath);
  try {
    adopt(dbPath);
  } catch (error) {
    try {
      rollBackDatabaseSwitch(dbPath, switched);
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        'database adoption failed and the previous file set could not be restored',
      );
    }
    throw error;
  }
}

/** Async adoption variant: validation/synchronization can fail before the new
 * database is published; any such failure restores the previous file. */
export async function adoptStagedDatabaseAsync(
  dbPath: string,
  stagingPath: string,
  adopt: (dbPath: string) => Promise<void>,
): Promise<void> {
  const switched = switchToStagedDatabase(dbPath, stagingPath);
  try {
    await adopt(dbPath);
  } catch (error) {
    try {
      rollBackDatabaseSwitch(dbPath, switched);
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        'database adoption failed and the previous file set could not be restored',
      );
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
    const preRestore = `${dbPath}.pre-restore`;
    // moveDatabaseFileSet moves main, WAL and SHM separately. A crash can
    // therefore leave the main file under `.pre-restore` while one or both
    // sidecars still sit at the live path. Reassemble that exact old set;
    // never delete a sidecar that may contain uncheckpointed transactions.
    for (const suffix of ['-wal', '-shm']) {
      const remainder = `${dbPath}${suffix}`;
      if (!existsSync(remainder)) {
        continue;
      }
      const recovered = `${preRestore}${suffix}`;
      if (existsSync(recovered)) {
        throw new Error(
          `interrupted restore has conflicting SQLite sidecars: ${remainder} and ${recovered}`,
        );
      }
      renameSync(remainder, recovered);
    }
    moveDatabaseFileSet(preRestore, dbPath);
  }
}

/** Removes staging leftovers; safe to call after a successful adoption. */
export function cleanupStagedRestore(stagingPath: string): void {
  removeDatabaseFileSet(stagingPath);
}
