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
import { databaseFileIntegrityOk, databaseIntegrityCheckDeadlineMs, pendingDatabaseChildren } from '../adapters/sqlite/database-integrity.js';
import { highestAvailableMigrationVersion, runMigrations, validatedRuntimeSchemaVersion } from '../adapters/sqlite/migrations.js';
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
import { type AdoptedDatabaseCommit, BackupFileRetirementFailed, databaseFileRollbackBlocked } from './database-switch-contract.js';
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

function databaseFileSetExists(basePath: string): boolean {
  return databaseFileSetPaths(basePath).some((path) => existsSync(path));
}

function assertDatabaseFileSetHasMain(basePath: string): void {
  if (databaseFileSetExists(basePath) && !existsSync(basePath)) {
    throw Object.assign(new Error(`database file set has sidecars without its main file: ${basePath}`), { databaseFileRollbackSafe: false });
  }
}

function removeDatabaseFileSet(basePath: string): void {
  for (const path of databaseFileSetPaths(basePath)) rmSync(path, { force: true });
}

async function removeDatabaseFileSetAsync(basePath: string): Promise<void> {
  for (const path of databaseFileSetPaths(basePath)) await rm(path, { force: true });
}

function moveDatabaseFileSet(source: string, target: string): void {
  if (!existsSync(source)) throw new Error(`database file is missing: ${source}`);
  if (databaseFileSetExists(target)) {
    throw Object.assign(new Error(`database move target is occupied: ${target}`), { databaseFileRollbackSafe: false });
  }
  const moved: string[] = [];
  try {
    // The main file is published last, so a partial move cannot look complete.
    for (const suffix of ['-wal', '-shm', '']) {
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
          databasePath: snapshotPath,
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
    cleanupRetainedByDatabase = databasePolicy.backupCleanupRetained(error) || pendingDatabaseChildren(error).length > 0;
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
        databasePath: snapshotPath,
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
    cleanupRetainedByDatabase = databasePolicy.backupCleanupRetained(error) || pendingDatabaseChildren(error).length > 0;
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
  let stagingDb: SqliteDatabase | null = null;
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
    stagingDb = databasePolicy.openDatabase(stagingPath, deps.sqliteBusyTimeoutMs);
    if (validatedRuntimeSchemaVersion(stagingDb, deps.migrationsDir) !== manifest.schemaVersion)
      throw new BackupArchiveInvalid('authenticated schema version does not match the runtime ledger');
    if (backupInventoryDisagrees(stagingDb, manifest.inventory)) {
      throw new BackupArchiveInvalid('authenticated inventory does not match owner tables');
    }
    runMigrations(stagingDb, deps.migrationsDir);
    if (!(await databaseFileIntegrityOk(stagingPath, integrityCheckOptions(stagingPath, signal)))) {
      throw new BackupArchiveInvalid('restored database failed integrity validation');
    }
    const issue = restorableDatabaseStateIssue(stagingDb, manifest.installationId);
    if (issue !== null) throw new BackupArchiveInvalid(issue);
    return { stagingPath, stagingDb, preview: previewOf(manifest) };
  } catch (error) {
    const failures: unknown[] = [error];
    try {
      if (stagingDb?.isOpen) stagingDb.close();
    } catch (closeError) {
      failures.push(closeError);
    }
    if (stagingDb?.isOpen) throw new BackupFileRetirementFailed(stagingPath, stagingDb, failures);
    if (pendingDatabaseChildren(error).length === 0) {
      try {
        deps.physicalFiles.cleanupDatabaseFileSet(stagingPath);
      } catch (cleanupError) {
        failures.push(cleanupError);
      }
    }
    throw failures.length === 1 ? error : new AggregateError(failures, 'restore staging validation and cleanup failed');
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
): Promise<AdoptedDatabaseCommit> {
  const parent = dirname(dbPath);
  const preRestore = `${dbPath}.pre-restore`;
  const committedRetired = `${dbPath}.pre-restore-committed`;
  recoverInterruptedSwitch(dbPath);
  const hadCurrent = existsSync(dbPath);
  let currentMoved = false;
  try {
    if (hadCurrent) {
      moveDatabaseFileSet(dbPath, preRestore);
      currentMoved = true;
    }
    moveDatabaseFileSet(stagingPath, dbPath);
    fsyncDirectory(parent);
    await validate(dbPath);
    if (hadCurrent) moveDatabaseFileSet(preRestore, committedRetired);
    // This barrier commits the validated generation, including a fresh restore.
    fsyncDirectory(parent);
  } catch (error) {
    // A live candidate still owns these files. Preserve both generations for
    // retirement and the existing interrupted-switch recovery on the next boot.
    if (!canRollback()) {
      throw Object.assign(new Error(`restore candidate is still live: ${error instanceof Error ? error.message : String(error)}`, { cause: error }), {
        databaseFileRollbackSafe: false,
      });
    }
    if (databaseFileRollbackBlocked(error) || (hadCurrent && !currentMoved)) throw error;
    const failures: unknown[] = [error];
    try {
      if (hadCurrent) {
        if (!databaseFileSetExists(preRestore) && databaseFileSetExists(committedRetired)) {
          assertDatabaseFileSetHasMain(committedRetired);
          moveDatabaseFileSet(committedRetired, preRestore);
        }
        assertDatabaseFileSetHasMain(preRestore);
        if (!existsSync(preRestore)) throw new Error('restore rollback has no complete previous database');
      }
      await removeDatabaseFileSetAsync(dbPath);
      if (hadCurrent) moveDatabaseFileSet(preRestore, dbPath);
      fsyncDirectory(parent);
    } catch (rollbackError) {
      failures.push(rollbackError);
    }
    throw failures.length === 1 ? error : Object.assign(new AggregateError(failures, 'restore switch rollback failed'), { databaseFileRollbackSafe: false });
  }

  if (!hadCurrent) return { committed: true, cleanupPending: null };
  let cleanupError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await removeDatabaseFileSetAsync(committedRetired);
      fsyncDirectory(parent);
      return { committed: true, cleanupPending: null };
    } catch (error) {
      cleanupError = error;
    }
  }
  return { committed: true, cleanupPending: { path: committedRetired, error: cleanupError } };
}

export function recoverInterruptedSwitch(dbPath: string): void {
  const preRestore = `${dbPath}.pre-restore`;
  const committedRetired = `${dbPath}.pre-restore-committed`;
  try {
    assertDatabaseFileSetHasMain(dbPath);
    if (databaseFileSetExists(preRestore)) {
      assertDatabaseFileSetHasMain(preRestore);
      if (databaseFileSetExists(committedRetired)) throw new Error('database retirement is split between precommit and committed paths');
      removeDatabaseFileSet(dbPath);
      moveDatabaseFileSet(preRestore, dbPath);
      fsyncDirectory(dirname(dbPath));
      return;
    }
    if (databaseFileSetExists(committedRetired)) {
      if (!existsSync(dbPath)) throw new Error('committed database is missing while its retired files remain');
      // A cleanup interrupted after unlinking the old main may leave sidecars.
      removeDatabaseFileSet(committedRetired);
      fsyncDirectory(dirname(dbPath));
    }
  } catch (error) {
    throw Object.assign(new Error(`database switch recovery failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error }), {
      databaseFileRollbackSafe: false,
    });
  }
}
