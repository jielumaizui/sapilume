import { randomBytes, randomUUID } from 'node:crypto';
import { modelProfileCredentialService } from '@sapilume/contracts/credential-account';
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  backupInventoryDisagrees,
  type CurrentSecuritySnapshot,
  captureCurrentSecurityState,
  maxAppliedMigrationVersion,
  readBackupInventory,
  reconcileRestoredDatabase,
  restorableDatabaseStateIssue,
} from '../adapters/sqlite/backup-restore-support.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { databaseFileIntegrityOk, databaseIntegrityCheckDeadlineMs } from '../adapters/sqlite/database-integrity.js';
import { highestAvailableMigrationVersion, runMigrations } from '../adapters/sqlite/migrations.js';
import { config } from '../config.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import {
  BACKUP_ARCHIVE_EXTENSION,
  BackupArchiveInvalid,
  type BackupInventory,
  type BackupManifest,
  BackupResourceLimitExceeded,
  ensureBackupKey,
  inspectBackupArchive,
  readBackupKey,
  restoreBackupArchiveToFile,
  writeBackupArchive,
} from './backup-archive.js';
import { baselineDatabasePlatformPolicy, type DatabasePlatformPolicy } from './database-platform-policy.js';
import {
  createManagedDestination,
  ensureFreeSpace,
  fsyncDirectory,
  publishRegularFileNoFollow,
  regularFileIdentity,
  type TargetDestination,
  unlinkPublishedStagingRegularFileNoFollow,
  unlinkRegularFileNoFollow,
} from './fs-target-discipline.js';

export interface BackupRestoreDeps {
  dataDir: string;
  dbPath: string;
  credentials: SecureCredentialStore;
  migrationsDir: string;
  sqliteBusyTimeoutMs: number;
  physicalFiles: DatabasePhysicalFiles;
  databasePolicy?: DatabasePlatformPolicy | undefined;
}

export interface BackupCreateDeps extends BackupRestoreDeps {
  installationId: string;
}

export interface BackupSnapshotSecurity {
  finalizeClosedSnapshot(path: string): void;
}

export interface DatabasePhysicalFiles {
  readonly fileSetPaths: (basePath: string) => readonly string[];
  readonly cleanupDatabaseFileSet: (basePath: string) => void;
  readonly cleanupDatabaseFileSetAsync: (basePath: string) => Promise<void>;
  readonly sweepBackupScratchFiles: (dataDir: string) => void;
}

export interface BackupCreateResult {
  path: string;
  createdAtMs: number;
  sizeBytes: number;
}

export interface AuthenticatedRollbackBackup {
  readonly manifest: BackupManifest;
}

export interface BackupIoProgress {
  phase: 'SNAPSHOT' | 'ENCRYPT' | 'DECRYPT' | 'VALIDATE' | 'PUBLISH';
  processedBytes: number;
  totalBytes: number | null;
}

export interface BackupResourceUsage {
  owner: 'SQLITE_BACKUP_WORKER';
  residentBytes: number;
}

export interface BackupRestorePreview {
  createdAtMs: number;
  schemaFamily: string;
  schemaVersion: number;
  installationId: string;
  inventory: BackupInventory;
}

export interface StagedRestore {
  stagingPath: string;
  stagingDb: SqliteDatabase;
  preview: BackupRestorePreview;
}

export class BackupPathInvalid extends Error {
  readonly code = 'BACKUP_PATH_INVALID';
  constructor(detail: string) {
    super(`backup path is invalid: ${detail}`);
    this.name = 'BackupPathInvalid';
  }
}

export class RestoreSwitchFailed extends Error {
  readonly code = 'RESTORE_SWITCH_FAILED';
  constructor(cause: unknown) {
    super(`restore switch failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'RestoreSwitchFailed';
    this.cause = cause;
  }
}

export class BackupSecurityReconciliationFailed extends Error {
  readonly code = 'BACKUP_SECURITY_RECONCILIATION_FAILED';
  constructor(cause: unknown) {
    super(`backup security reconciliation failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'BackupSecurityReconciliationFailed';
    this.cause = cause;
  }
}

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
    schemaFamily: manifest.schemaFamily,
    schemaVersion: manifest.schemaVersion,
    installationId: manifest.installationId,
    inventory: manifest.inventory,
  };
}

const MANAGED_BACKUP_NAME = /^sapilume-backup-.*\.sapbk$/;

const backupInvalid = (detail: string): BackupPathInvalid => new BackupPathInvalid(detail);

const integrityCheckOptions = (databasePath: string, signal: AbortSignal | undefined) => ({
  deadlineMs: databaseIntegrityCheckDeadlineMs(statSync(databasePath).size),
  signal: signal ?? new AbortController().signal,
});

const ensureBackupFreeSpace = (path: string, requiredBytes: number): void =>
  ensureFreeSpace(path, requiredBytes, (detail) => new BackupResourceLimitExceeded(detail));

function defaultBackupPath(dataDir: string): string {
  const backups = join(dataDir, 'backups');
  mkdirSync(backups, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return join(backups, `sapilume-backup-${stamp}-${randomBytes(3).toString('hex')}.sapbk`);
}

function createDestination(dataDir: string, requested: string | undefined): TargetDestination {
  return createManagedDestination({
    dataDir,
    requested,
    defaultPath: () => defaultBackupPath(dataDir),
    invalid: backupInvalid,
    requiredExtension: BACKUP_ARCHIVE_EXTENSION,
  });
}

function restoreSource(dbPath: string, requested: string): string {
  if (!isAbsolute(requested)) throw new BackupPathInvalid('backup path must be absolute');
  if (!existsSync(requested) || !lstatSync(requested).isFile()) {
    throw new BackupPathInvalid('backup source must be an existing regular file, not a symlink');
  }
  const canonical = realpathSync.native(requested);
  if (canonical === (existsSync(dbPath) ? realpathSync.native(dbPath) : resolve(dbPath))) {
    throw new BackupPathInvalid('cannot restore from the live database');
  }
  return canonical;
}

function databaseFileSetPaths(basePath: string): string[] {
  return ['', '-wal', '-shm'].map((suffix) => `${basePath}${suffix}`);
}

function removeDatabaseFileSet(basePath: string): void {
  for (const path of databaseFileSetPaths(basePath)) rmSync(path, { force: true });
}

async function removeDatabaseFileSetAsync(basePath: string): Promise<void> {
  for (const path of databaseFileSetPaths(basePath)) await rm(path, { force: true });
}

function moveDatabaseFileSet(source: string, target: string): void {
  if (!existsSync(source)) throw new Error(`database file is missing: ${source}`);
  const moved: string[] = [];
  try {
    for (const suffix of ['', '-wal', '-shm']) {
      if (!existsSync(`${source}${suffix}`)) continue;
      renameSync(`${source}${suffix}`, `${target}${suffix}`);
      moved.push(suffix);
    }
  } catch (error) {
    for (const suffix of moved.reverse()) renameSync(`${target}${suffix}`, `${source}${suffix}`);
    throw error;
  }
}

function pruneManagedBackups(dataDir: string): void {
  const backups = join(dataDir, 'backups');
  if (!existsSync(backups)) return;
  const entries = readdirSync(backups)
    .filter((name) => MANAGED_BACKUP_NAME.test(name))
    .map((name) => ({ name, mtimeMs: statSync(join(backups, name)).mtimeMs }))
    .sort((left, right) => left.mtimeMs - right.mtimeMs);
  for (const entry of entries.slice(0, Math.max(0, entries.length - config.backupManagedRetentionCount.value))) {
    rmSync(join(backups, entry.name), { force: true });
  }
  fsyncDirectory(backups);
}

export function sweepBackupScratchFiles(dataDir: string): void {
  if (!existsSync(dataDir)) return;
  for (const name of readdirSync(dataDir)) {
    if (/^\.sapilume-(?:snapshot|restore)-[a-f0-9-]+(?:\.db)?$/.test(name)) {
      removeDatabaseFileSet(join(dataDir, name));
    }
  }
}

export const baselineDatabasePhysicalFiles: DatabasePhysicalFiles = Object.freeze({
  fileSetPaths: databaseFileSetPaths,
  cleanupDatabaseFileSet: removeDatabaseFileSet,
  cleanupDatabaseFileSetAsync: removeDatabaseFileSetAsync,
  sweepBackupScratchFiles,
});

/**
 * Shared SAPBK02 creation owner for lifecycle consumers. It snapshots the live
 * SQLite connection first, derives the manifest from that immutable snapshot,
 * then independently authenticates the archive before returning it.
 */
export async function createAuthenticatedRollbackBackup(input: {
  readonly liveDatabase: SqliteDatabase;
  readonly snapshotSecurity: BackupSnapshotSecurity;
  readonly physicalFiles: DatabasePhysicalFiles;
  readonly databasePolicy?: DatabasePlatformPolicy | undefined;
  readonly scratchRoot: string;
  readonly snapshotLeaf: string;
  readonly archivePath: string;
  readonly key: Buffer;
  readonly installationId: string;
  readonly createdAtMs: number;
  readonly signal?: AbortSignal | undefined;
}): Promise<AuthenticatedRollbackBackup> {
  if (!/^\.sapilume-package-snapshot-[0-9a-f-]{36}\.db$/u.test(input.snapshotLeaf)) {
    throw new BackupArchiveInvalid('rollback snapshot leaf is invalid');
  }
  const snapshotPath = join(input.scratchRoot, input.snapshotLeaf);
  const databasePolicy = input.databasePolicy ?? baselineDatabasePlatformPolicy;
  let cleanupRetainedByDatabase = false;
  let primaryFailure: unknown = undefined;
  let failed = false;
  let validationFailureCleanupClaimed = false;
  try {
    await databasePolicy.backupSnapshot({
      database: input.liveDatabase,
      destinationPath: snapshotPath,
      onProgress: undefined,
      onResourceUsage: undefined,
    });
    input.snapshotSecurity.finalizeClosedSnapshot(snapshotPath);
    if (!(await databaseFileIntegrityOk(snapshotPath, integrityCheckOptions(snapshotPath, input.signal)))) {
      throw new BackupArchiveInvalid('rollback snapshot failed integrity validation');
    }
    const snapshot = databasePolicy.openDatabase(snapshotPath, 5_000);
    const manifestInput = (() => {
      let snapshotCloseAttempted = false;
      try {
        const issue = restorableDatabaseStateIssue(snapshot, input.installationId);
        if (issue !== null) throw new BackupArchiveInvalid(issue);
        const validated = {
          createdAtMs: input.createdAtMs,
          installationId: input.installationId,
          schemaVersion: maxAppliedMigrationVersion(snapshot),
          inventory: readBackupInventory(snapshot),
        };
        snapshot.disableWriteAheadLog();
        snapshotCloseAttempted = true;
        snapshot.close();
        return validated;
      } catch (primary) {
        return databasePolicy.rethrowValidationFailure({
          database: snapshot,
          primary,
          closeAttempted: snapshotCloseAttempted,
          failureCleanups: [
            () => {
              validationFailureCleanupClaimed = true;
              input.physicalFiles.cleanupDatabaseFileSet(snapshotPath);
            },
          ],
        });
      }
    })();
    const manifest = await writeBackupArchive({
      key: input.key,
      databasePath: snapshotPath,
      archivePath: input.archivePath,
      manifest: manifestInput,
    });
    const authenticated = await inspectBackupArchive({
      key: input.key,
      archivePath: input.archivePath,
      maxSchemaVersion: manifest.schemaVersion,
    });
    if (canonicalJsonScj1(authenticated) !== canonicalJsonScj1(manifest)) {
      throw new BackupArchiveInvalid('rollback archive changed during authentication');
    }
    return Object.freeze({ manifest });
  } catch (error) {
    cleanupRetainedByDatabase = databasePolicy.backupCleanupRetained(error);
    primaryFailure = error;
    failed = true;
    throw error;
  } finally {
    if (!cleanupRetainedByDatabase && !validationFailureCleanupClaimed) {
      if (!failed) {
        input.physicalFiles.cleanupDatabaseFileSet(snapshotPath);
      } else {
        databasePolicy.settleOperation({
          failed,
          primary: primaryFailure,
          cleanups: [() => input.physicalFiles.cleanupDatabaseFileSet(snapshotPath)],
        });
      }
    }
  }
}

export async function createBackup(
  deps: BackupCreateDeps,
  liveDb: SqliteDatabase,
  destinationPath?: string,
  onProgress?: (progress: BackupIoProgress) => void,
  onResourceUsage?: (usage: BackupResourceUsage) => void,
  signal?: AbortSignal,
): Promise<BackupCreateResult> {
  const destination = createDestination(deps.dataDir, destinationPath);
  const databasePolicy = deps.databasePolicy ?? baselineDatabasePlatformPolicy;
  const dbBytes = statSync(deps.dbPath).size;
  const required = dbBytes * 2 + 1024 * 1024 * 1024;
  ensureBackupFreeSpace(deps.dataDir, required);
  ensureBackupFreeSpace(destination.parent.path, required);
  const snapshotPath = join(deps.dataDir, `.sapilume-snapshot-${randomUUID()}.db`);
  const archiveTemporary = join(destination.parent.path, `.sapilume-backup-${randomUUID()}.tmp`);
  let published = false;
  let cleanupRetainedByDatabase = false;
  let primaryFailure: unknown = undefined;
  let failed = false;
  let validationFailureCleanupClaimed = false;
  const cleanupSnapshot = (): void => deps.physicalFiles.cleanupDatabaseFileSet(snapshotPath);
  const cleanupUnpublishedArchive = (): void => {
    if (published || !existsSync(archiveTemporary)) return;
    const temporary = regularFileIdentity(archiveTemporary, backupInvalid, { ownerOnly: true });
    unlinkRegularFileNoFollow(archiveTemporary, temporary, backupInvalid);
  };
  try {
    const pageSize = liveDb.pragmaValue<number>('page_size');
    const observeProgress = ({ totalPages, remainingPages }: { totalPages: number; remainingPages: number }): void => {
      onProgress?.({
        phase: 'SNAPSHOT',
        processedBytes: (totalPages - remainingPages) * pageSize,
        totalBytes: totalPages * pageSize,
      });
    };
    await databasePolicy.backupSnapshot({
      database: liveDb,
      destinationPath: snapshotPath,
      onProgress: observeProgress,
      onResourceUsage: (residentBytes) => onResourceUsage?.({ owner: 'SQLITE_BACKUP_WORKER', residentBytes }),
    });
    liveDb.pragmaValue<void>('shrink_memory');
    onProgress?.({ phase: 'VALIDATE', processedBytes: 0, totalBytes: statSync(snapshotPath).size });
    const snapshot = databasePolicy.openDatabase(snapshotPath, deps.sqliteBusyTimeoutMs);
    let snapshotCloseAttempted = false;
    let inventory!: BackupInventory;
    let schemaVersion!: number;
    try {
      if (!(await databaseFileIntegrityOk(snapshotPath, integrityCheckOptions(snapshotPath, signal)))) {
        throw new BackupArchiveInvalid('snapshot failed integrity validation');
      }
      const issue = restorableDatabaseStateIssue(snapshot, deps.installationId);
      if (issue !== null) throw new BackupArchiveInvalid(issue);
      inventory = readBackupInventory(snapshot);
      schemaVersion = maxAppliedMigrationVersion(snapshot);
      snapshotCloseAttempted = true;
      snapshot.close();
    } catch (primary) {
      databasePolicy.rethrowValidationFailure({
        database: snapshot,
        primary,
        closeAttempted: snapshotCloseAttempted,
        failureCleanups: [
          () => {
            validationFailureCleanupClaimed = true;
            cleanupSnapshot();
          },
          cleanupUnpublishedArchive,
        ],
      });
    }
    const createdAtMs = Date.now();
    const key = await ensureBackupKey(deps.credentials);
    await writeBackupArchive({
      key,
      databasePath: snapshotPath,
      archivePath: archiveTemporary,
      manifest: { createdAtMs, installationId: deps.installationId, schemaVersion, inventory },
      onProgress: (processedBytes, totalBytes) => onProgress?.({ phase: 'ENCRYPT', processedBytes, totalBytes }),
    });
    const staged = regularFileIdentity(archiveTemporary, backupInvalid, {
      ownerOnly: true,
      requireSingleLink: true,
    });
    const publishedFile = publishRegularFileNoFollow({
      stagingPath: archiveTemporary,
      stagingIdentity: staged,
      destination,
      invalid: backupInvalid,
    });
    published = true;
    onProgress?.({ phase: 'PUBLISH', processedBytes: 0, totalBytes: publishedFile.size });
    unlinkPublishedStagingRegularFileNoFollow(archiveTemporary, publishedFile, backupInvalid);
    fsyncDirectory(destination.parent.path);
    if (destination.managed) pruneManagedBackups(deps.dataDir);
    return { path: destination.path, createdAtMs, sizeBytes: publishedFile.size };
  } catch (error) {
    cleanupRetainedByDatabase = databasePolicy.backupCleanupRetained(error);
    primaryFailure = error;
    failed = true;
    throw error;
  } finally {
    if (!validationFailureCleanupClaimed) {
      if (!failed) {
        await deps.physicalFiles.cleanupDatabaseFileSetAsync(snapshotPath);
      } else {
        const cleanups: Array<() => void> = [];
        if (!cleanupRetainedByDatabase) cleanups.push(cleanupSnapshot);
        if (!published) cleanups.push(cleanupUnpublishedArchive);
        databasePolicy.settleOperation({ failed, primary: primaryFailure, cleanups });
      }
    }
  }
}

export async function stageRestoredDatabase(
  deps: BackupRestoreDeps,
  requestedPath: string,
  onProgress?: (progress: BackupIoProgress) => void,
  signal?: AbortSignal,
): Promise<StagedRestore> {
  const source = restoreSource(deps.dbPath, requestedPath);
  const databasePolicy = deps.databasePolicy ?? baselineDatabasePlatformPolicy;
  const archiveBytes = statSync(source).size;
  ensureBackupFreeSpace(deps.dataDir, archiveBytes * 2 + 1024 * 1024 * 1024);
  const stagingPath = join(deps.dataDir, `.sapilume-restore-${randomUUID()}.db`);
  let validationFailureCleanupClaimed = false;
  try {
    const key = await readBackupKey(deps.credentials);
    const manifest = await restoreBackupArchiveToFile({
      key,
      archivePath: source,
      databasePath: stagingPath,
      maxSchemaVersion: highestAvailableMigrationVersion(deps.migrationsDir),
      onProgress: (processedBytes, totalBytes) => onProgress?.({ phase: 'DECRYPT', processedBytes, totalBytes }),
    });
    onProgress?.({ phase: 'VALIDATE', processedBytes: 0, totalBytes: statSync(stagingPath).size });
    const stagingDb = databasePolicy.openDatabase(stagingPath, deps.sqliteBusyTimeoutMs);
    try {
      runMigrations(stagingDb, deps.migrationsDir);
      if (backupInventoryDisagrees(stagingDb, manifest.inventory)) {
        throw new BackupArchiveInvalid('authenticated inventory does not match owner tables');
      }
      if (!(await databaseFileIntegrityOk(stagingPath, integrityCheckOptions(stagingPath, signal)))) {
        throw new BackupArchiveInvalid('restored database failed integrity validation');
      }
      const issue = restorableDatabaseStateIssue(stagingDb, manifest.installationId);
      if (issue !== null) throw new BackupArchiveInvalid(issue);
      return { stagingPath, stagingDb, preview: previewOf(manifest) };
    } catch (primary) {
      return databasePolicy.rethrowValidationFailure({
        database: stagingDb,
        primary,
        closeAttempted: false,
        failureCleanups: [
          () => {
            validationFailureCleanupClaimed = true;
            deps.physicalFiles.cleanupDatabaseFileSet(stagingPath);
          },
        ],
      });
    }
  } catch (error) {
    if (validationFailureCleanupClaimed) throw error;
    databasePolicy.settleOperation({
      failed: true,
      primary: error,
      cleanups: [() => deps.physicalFiles.cleanupDatabaseFileSet(stagingPath)],
    });
    throw error;
  }
}

export function reconcileStagedRestore(input: {
  staged: StagedRestore;
  currentDb: SqliteDatabase | null;
  installationId: string;
  controlCenterPort: number;
  credentials?: SecureCredentialStore;
}): {
  outcome: 'merged' | 'default-deny';
  snapshot: CurrentSecuritySnapshot | null;
} {
  let snapshot: CurrentSecuritySnapshot | null = null;
  try {
    snapshot = input.currentDb === null ? null : captureCurrentSecurityState(input.currentDb);
    const result = reconcileRestoredDatabase({
      staging: input.staged.stagingDb,
      current: snapshot,
      installationId: input.installationId,
      controlCenterPort: input.controlCenterPort,
      credentialPresent: (credentialRef) => input.credentials?.isPresent?.(modelProfileCredentialService('LLM'), credentialRef) ?? false,
    });
    return { outcome: result.outcome, snapshot };
  } catch (error) {
    throw new BackupSecurityReconciliationFailed(error);
  }
}

export function assertCurrentRestoreFence(currentDb: SqliteDatabase, snapshot: CurrentSecuritySnapshot): void {
  const latest = captureCurrentSecurityState(currentDb);
  const frozen = JSON.stringify(snapshot, (_key, value) => (typeof value === 'bigint' ? value.toString() : value));
  const current = JSON.stringify(latest, (_key, value) => (typeof value === 'bigint' ? value.toString() : value));
  if (current !== frozen) throw new BackupSecurityReconciliationFailed('current security state changed inside restore fence');
}

export async function sealStagedDatabase(staged: StagedRestore, signal?: AbortSignal): Promise<void> {
  staged.stagingDb.checkpointWriteAheadLog();
  staged.stagingDb.close();
  if (!(await databaseFileIntegrityOk(staged.stagingPath, integrityCheckOptions(staged.stagingPath, signal)))) {
    throw new BackupArchiveInvalid('reconciled database failed integrity validation');
  }
}

export function cleanupStagedRestore(stagingPath: string): void {
  removeDatabaseFileSet(stagingPath);
}

export async function adoptStagedDatabase(
  dbPath: string,
  stagingPath: string,
  validate: (adoptedPath: string) => void | Promise<void>,
  canRollback: () => boolean = () => true,
): Promise<void> {
  const parent = dirname(dbPath);
  const preRestore = `${dbPath}.pre-restore`;
  await removeDatabaseFileSetAsync(preRestore);
  const hadCurrent = existsSync(dbPath);
  try {
    if (hadCurrent) moveDatabaseFileSet(dbPath, preRestore);
    moveDatabaseFileSet(stagingPath, dbPath);
    fsyncDirectory(parent);
    await validate(dbPath);
    await removeDatabaseFileSetAsync(preRestore);
    fsyncDirectory(parent);
  } catch (error) {
    // A live candidate still owns these files. Preserve both generations for
    // retirement and the existing interrupted-switch recovery on the next boot.
    if (!canRollback()) throw error;
    const failures: unknown[] = [error];
    try {
      await removeDatabaseFileSetAsync(dbPath);
      if (hadCurrent && existsSync(preRestore)) moveDatabaseFileSet(preRestore, dbPath);
      fsyncDirectory(parent);
    } catch (rollbackError) {
      failures.push(rollbackError);
    }
    throw failures.length === 1 ? error : new AggregateError(failures, 'restore switch rollback failed');
  }
}

export function recoverInterruptedSwitch(dbPath: string): void {
  const preRestore = `${dbPath}.pre-restore`;
  if (!existsSync(preRestore)) return;
  removeDatabaseFileSet(dbPath);
  moveDatabaseFileSet(preRestore, dbPath);
  fsyncDirectory(dirname(dbPath));
}
