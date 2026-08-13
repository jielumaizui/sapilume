import { randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { databaseFileIntegrityOk } from '../adapters/sqlite/database-integrity.js';
import {
  backupInventoryDisagrees,
  captureCurrentSecurityState,
  checkpointTruncate,
  maxAppliedMigrationVersion,
  readBackupInventory,
  reconcileRestoredDatabase,
  restorableDatabaseStateIssue,
  type CurrentSecuritySnapshot,
} from '../adapters/sqlite/backup-restore-support.js';
import {
  highestAvailableMigrationVersion,
  runMigrations,
} from '../adapters/sqlite/migrations.js';
import { config } from '../config.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import {
  BACKUP_ARCHIVE_EXTENSION,
  BackupArchiveInvalid,
  BackupResourceLimitExceeded,
  ensureBackupKey,
  readBackupKey,
  restoreBackupArchiveToFile,
  writeBackupArchive,
  type BackupInventory,
  type BackupManifest,
} from './backup-archive.js';

export interface BackupRestoreDeps {
  dataDir: string;
  dbPath: string;
  credentials: SecureCredentialStore;
  migrationsDir: string;
  sqliteBusyTimeoutMs: number;
}

export interface BackupCreateDeps extends BackupRestoreDeps {
  installationId: string;
}

export interface BackupCreateResult {
  path: string;
  createdAtMs: number;
  sizeBytes: number;
}

export interface BackupIoProgress {
  phase: 'SNAPSHOT' | 'ENCRYPT' | 'DECRYPT' | 'VALIDATE' | 'PUBLISH';
  processedBytes: number;
  totalBytes: number | null;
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

interface DirectoryIdentity {
  path: string;
  dev: number | bigint;
  ino: number | bigint;
}

function directoryIdentity(path: string): DirectoryIdentity {
  const canonical = realpathSync.native(path);
  const metadata = statSync(canonical, { bigint: true });
  if (!metadata.isDirectory()) throw new BackupPathInvalid('destination parent is not a directory');
  return { path: canonical, dev: metadata.dev, ino: metadata.ino };
}

function sameDirectory(left: DirectoryIdentity, right: DirectoryIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function sameRegularFile(leftPath: string, rightPath: string): boolean {
  try {
    const left = lstatSync(leftPath, { bigint: true });
    const right = lstatSync(rightPath, { bigint: true });
    return left.isFile() && right.isFile() && left.dev === right.dev && left.ino === right.ino;
  } catch {
    return false;
  }
}

function inside(candidate: string, parent: string): boolean {
  return candidate === parent || candidate.startsWith(parent + sep);
}

function fsyncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function ensureFreeSpace(path: string, requiredBytes: number): void {
  const filesystem = statfsSync(path);
  const available = Number(filesystem.bavail) * Number(filesystem.bsize);
  if (!Number.isSafeInteger(available) || available < requiredBytes) {
    throw new BackupResourceLimitExceeded(`filesystem needs ${requiredBytes} free bytes`);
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

function defaultBackupPath(dataDir: string): string {
  const backups = join(dataDir, 'backups');
  mkdirSync(backups, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return join(backups, `sapilume-backup-${stamp}-${randomBytes(3).toString('hex')}.sapbk`);
}

function createDestination(dataDir: string, requested: string | undefined): {
  path: string;
  parent: DirectoryIdentity;
  managed: boolean;
} {
  const destination = requested === undefined ? defaultBackupPath(dataDir) : requested;
  if (!isAbsolute(destination)) throw new BackupPathInvalid('destination must be absolute');
  if (!destination.endsWith(BACKUP_ARCHIVE_EXTENSION)) {
    throw new BackupPathInvalid(`destination must end with ${BACKUP_ARCHIVE_EXTENSION}`);
  }
  if (existsSync(destination)) throw new BackupPathInvalid('destination already exists');
  const parent = directoryIdentity(dirname(destination));
  const data = directoryIdentity(dataDir);
  const managed = requested === undefined;
  if (!managed && inside(parent.path, data.path)) {
    throw new BackupPathInvalid('custom destination must be outside the Sapilume data directory');
  }
  const leaf = resolve(destination);
  if (dirname(leaf) !== resolve(dirname(destination))) {
    throw new BackupPathInvalid('destination leaf is not stable');
  }
  return { path: leaf, parent, managed };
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

export async function createBackup(
  deps: BackupCreateDeps,
  liveDb: SqliteDatabase,
  destinationPath?: string,
  onProgress?: (progress: BackupIoProgress) => void,
): Promise<BackupCreateResult> {
  const destination = createDestination(deps.dataDir, destinationPath);
  const dbBytes = statSync(deps.dbPath).size;
  const required = dbBytes * 2 + 1024 * 1024 * 1024;
  ensureFreeSpace(deps.dataDir, required);
  ensureFreeSpace(destination.parent.path, required);
  const snapshotPath = join(deps.dataDir, `.sapilume-snapshot-${randomUUID()}.db`);
  const archiveTemporary = join(destination.parent.path, `.sapilume-backup-${randomUUID()}.tmp`);
  let destinationLinked = false;
  let published = false;
  try {
    const pageSize = liveDb.pragmaValue<number>('page_size');
    await liveDb.backup(snapshotPath, ({ totalPages, remainingPages }) => {
      onProgress?.({
        phase: 'SNAPSHOT',
        processedBytes: (totalPages - remainingPages) * pageSize,
        totalBytes: totalPages * pageSize,
      });
    });
    onProgress?.({ phase: 'VALIDATE', processedBytes: 0, totalBytes: statSync(snapshotPath).size });
    const snapshot = openDatabase(snapshotPath, deps.sqliteBusyTimeoutMs);
    let inventory: BackupInventory;
    let schemaVersion: number;
    try {
      if (!await databaseFileIntegrityOk(snapshotPath)) {
        throw new BackupArchiveInvalid('snapshot failed integrity validation');
      }
      const issue = restorableDatabaseStateIssue(snapshot, deps.installationId);
      if (issue !== null) throw new BackupArchiveInvalid(issue);
      inventory = readBackupInventory(snapshot);
      schemaVersion = maxAppliedMigrationVersion(snapshot);
    } finally {
      snapshot.close();
    }
    const createdAtMs = Date.now();
    const key = await ensureBackupKey(deps.credentials);
    await writeBackupArchive({
      key,
      databasePath: snapshotPath,
      archivePath: archiveTemporary,
      manifest: { createdAtMs, installationId: deps.installationId, schemaVersion, inventory },
      onProgress: (processedBytes, totalBytes) =>
        onProgress?.({ phase: 'ENCRYPT', processedBytes, totalBytes }),
    });
    if (!sameDirectory(destination.parent, directoryIdentity(dirname(destination.path)))) {
      throw new BackupPathInvalid('destination parent changed during backup');
    }
    linkSync(archiveTemporary, destination.path);
    destinationLinked = true;
    if (
      !sameDirectory(destination.parent, directoryIdentity(dirname(destination.path))) ||
      !sameRegularFile(archiveTemporary, destination.path)
    ) {
      throw new BackupPathInvalid('destination identity changed during publication');
    }
    onProgress?.({ phase: 'PUBLISH', processedBytes: 0, totalBytes: statSync(archiveTemporary).size });
    fsyncDirectory(destination.parent.path);
    if (
      !sameDirectory(destination.parent, directoryIdentity(dirname(destination.path))) ||
      !sameRegularFile(archiveTemporary, destination.path)
    ) {
      throw new BackupPathInvalid('destination identity changed before durable publication');
    }
    published = true;
    unlinkSync(archiveTemporary);
    fsyncDirectory(destination.parent.path);
    if (destination.managed) pruneManagedBackups(deps.dataDir);
    return { path: destination.path, createdAtMs, sizeBytes: statSync(destination.path).size };
  } finally {
    removeDatabaseFileSet(snapshotPath);
    if (!published && destinationLinked && sameRegularFile(archiveTemporary, destination.path)) {
      rmSync(destination.path, { force: true });
    }
    rmSync(archiveTemporary, { force: true });
  }
}

export async function stageRestoredDatabase(
  deps: BackupRestoreDeps,
  requestedPath: string,
  onProgress?: (progress: BackupIoProgress) => void,
): Promise<StagedRestore> {
  const source = restoreSource(deps.dbPath, requestedPath);
  const archiveBytes = statSync(source).size;
  ensureFreeSpace(deps.dataDir, archiveBytes * 2 + 1024 * 1024 * 1024);
  const stagingPath = join(deps.dataDir, `.sapilume-restore-${randomUUID()}.db`);
  try {
    const key = await readBackupKey(deps.credentials);
    const manifest = await restoreBackupArchiveToFile({
      key,
      archivePath: source,
      databasePath: stagingPath,
      maxSchemaVersion: highestAvailableMigrationVersion(deps.migrationsDir),
      onProgress: (processedBytes, totalBytes) =>
        onProgress?.({ phase: 'DECRYPT', processedBytes, totalBytes }),
    });
    onProgress?.({ phase: 'VALIDATE', processedBytes: 0, totalBytes: statSync(stagingPath).size });
    const stagingDb = openDatabase(stagingPath, deps.sqliteBusyTimeoutMs);
    try {
      runMigrations(stagingDb, deps.migrationsDir);
      if (backupInventoryDisagrees(stagingDb, manifest.inventory)) {
        throw new BackupArchiveInvalid('authenticated inventory does not match owner tables');
      }
      if (!await databaseFileIntegrityOk(stagingPath)) {
        throw new BackupArchiveInvalid('restored database failed integrity validation');
      }
      const issue = restorableDatabaseStateIssue(stagingDb, manifest.installationId);
      if (issue !== null) throw new BackupArchiveInvalid(issue);
      return { stagingPath, stagingDb, preview: previewOf(manifest) };
    } catch (error) {
      stagingDb.close();
      throw error;
    }
  } catch (error) {
    removeDatabaseFileSet(stagingPath);
    throw error;
  }
}

export function reconcileStagedRestore(input: {
  staged: StagedRestore;
  currentDb: SqliteDatabase | null;
  installationId: string;
  controlCenterPort: number;
}): { outcome: 'merged' | 'default-deny'; snapshot: CurrentSecuritySnapshot | null } {
  let snapshot: CurrentSecuritySnapshot | null = null;
  try {
    snapshot = input.currentDb === null ? null : captureCurrentSecurityState(input.currentDb);
    const result = reconcileRestoredDatabase({
      staging: input.staged.stagingDb,
      current: snapshot,
      installationId: input.installationId,
      controlCenterPort: input.controlCenterPort,
    });
    return { outcome: result.outcome, snapshot };
  } catch (error) {
    throw new BackupSecurityReconciliationFailed(error);
  }
}

export function assertCurrentRestoreFence(
  currentDb: SqliteDatabase,
  snapshot: CurrentSecuritySnapshot,
): void {
  const latest = captureCurrentSecurityState(currentDb);
  const frozen = JSON.stringify(snapshot, (_key, value) => typeof value === 'bigint' ? value.toString() : value);
  const current = JSON.stringify(latest, (_key, value) => typeof value === 'bigint' ? value.toString() : value);
  if (current !== frozen) throw new BackupSecurityReconciliationFailed('current security state changed inside restore fence');
}

export async function sealStagedDatabase(staged: StagedRestore): Promise<void> {
  checkpointTruncate(staged.stagingDb);
  staged.stagingDb.close();
  if (!await databaseFileIntegrityOk(staged.stagingPath)) {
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
