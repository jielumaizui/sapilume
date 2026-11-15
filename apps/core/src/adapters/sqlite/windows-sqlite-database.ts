import { existsSync, mkdirSync } from 'node:fs';
import { dirname, toNamespacedPath } from 'node:path';
import Database from 'better-sqlite3';
import { cleanupAndRethrow } from '../../support/resource-cleanup.js';
import {
  backupPageBatch,
  initializeSqliteWriterDriver,
  initializeTransientScratchDatabaseDriver,
  SqliteDatabase,
  type SqliteValue,
  type TransientScratchDatabaseInput,
  validateTransientScratchDatabaseInput,
} from './database.js';
import { backupDatabaseFileOnWindows } from './database-backup-process.js';
import type { BeforeDatabaseChildOpen } from './database-child-process-contract.js';
import { DatabaseChildUnreapedError } from './database-child-process-supervisor.js';
import { prepareWindowsSqliteBackupTarget, type WindowsSqliteBackupTarget, type WindowsSqliteBackupTargetSecurity } from './windows-sqlite-backup-target.js';
import type {
  WindowsClosedWriteAheadLogReceipt,
  WindowsSqliteBackupPort,
  WindowsSqliteCheckpointPort,
  WindowsSqliteReservedBackupTarget,
} from './windows-sqlite-database-contract.js';
import { closedPhysicalFileIdentity, windowsSqliteFileSetPaths } from './windows-sqlite-physical-files.js';

import { CheckpointSqliteDatabase, databaseWalBytes, type CheckpointSqliteDatabaseDependencies } from './checkpoint-sqlite-database.js';
const BACKUP_COPY_BATCH_BYTES = 1 * 1024 * 1024;
const BACKUP_PROCESS_THRESHOLD_BYTES = 16 * 1024 * 1024;
const WRITER_PAGE_BYTES = 8 * 1024;
const WRITER_PAGE_CACHE_KIB = 128 * 1024;
const SQLITE_WAL_HEADER_BYTES = 32;
interface WindowsBackupCleanup {
  readonly target: WindowsSqliteBackupTarget;
  settlement: 'PENDING' | 'REAPED' | 'FAILED';
  failure?: Error;
}

interface WindowsSqliteDatabaseDependencies extends CheckpointSqliteDatabaseDependencies {
  readonly backupFile?: typeof backupDatabaseFileOnWindows;
  readonly backupTargetSecurity?: WindowsSqliteBackupTargetSecurity;
}

function nativePath(filePath: string): string {
  return toNamespacedPath(filePath);
}

function closeFailedInitializer(driver: Database.Database, primary: unknown): never {
  cleanupAndRethrow(primary, 'Windows SQLite initialization and driver close both failed', [() => driver.close()]);
}

/** Windows backup security and physical-file retirement extend the shared checkpoint owner. */
export class WindowsSqliteDatabase extends CheckpointSqliteDatabase implements WindowsSqliteCheckpointPort {
  private readonly backupCleanups = new Set<WindowsBackupCleanup>();
  private readonly backupFile: typeof backupDatabaseFileOnWindows;
  private readonly backupTargetSecurity: WindowsSqliteBackupTargetSecurity | undefined;

  constructor(driver: Database.Database, dependencies: WindowsSqliteDatabaseDependencies = {}) {
    super(driver, dependencies);
    this.backupFile = dependencies.backupFile ?? backupDatabaseFileOnWindows;
    this.backupTargetSecurity = dependencies.backupTargetSecurity;
  }

  override runMany(sql: string, rows: readonly (readonly SqliteValue[])[]): number {
    this.assertWriteAllowed();
    if (!this.driver.inTransaction) throw new Error('SQLITE_BULK_WRITE_REQUIRES_TRANSACTION');
    return super.runMany(sql, rows);
  }

  override async drainWriteAheadLogCheckpoint(): Promise<void> {
    this.assertNoTransactionBarrier();
    this.retryBackupCleanup();
    await super.drainWriteAheadLogCheckpoint();
  }

  override async backup(
    filePath: string,
    onProgress?: (progress: { totalPages: number; remainingPages: number }) => void,
    onResourceUsage?: (residentBytes: number) => void,
    beforeDatabaseOpen?: BeforeDatabaseChildOpen,
  ): Promise<void> {
    await this.backupTarget(filePath, undefined, onProgress, onResourceUsage, beforeDatabaseOpen);
  }

  async backupOwnedTarget(
    target: WindowsSqliteReservedBackupTarget,
    onProgress?: (progress: { totalPages: number; remainingPages: number }) => void,
    onResourceUsage?: (residentBytes: number) => void,
    beforeDatabaseOpen?: BeforeDatabaseChildOpen,
  ): Promise<void> {
    await this.backupTarget(target.path, target, onProgress, onResourceUsage, beforeDatabaseOpen);
  }

  private async backupTarget(
    filePath: string,
    reservedTarget: WindowsSqliteReservedBackupTarget | undefined,
    onProgress: ((progress: { totalPages: number; remainingPages: number }) => void) | undefined,
    onResourceUsage: ((residentBytes: number) => void) | undefined,
    beforeDatabaseOpen: BeforeDatabaseChildOpen | undefined,
  ): Promise<void> {
    this.retryBackupCleanup();
    const pageSizeBytes = this.pragmaValue<number>('page_size');
    const pagesPerStep = backupPageBatch(pageSizeBytes, BACKUP_COPY_BATCH_BYTES);
    const logicalBytes = this.pragmaValue<number>('page_count') * pageSizeBytes;
    const target = prepareWindowsSqliteBackupTarget({
      sourcePath: this.driver.name,
      destinationPath: filePath,
      ...(reservedTarget === undefined ? {} : { reservedTarget }),
      ...(this.backupTargetSecurity === undefined ? {} : { security: this.backupTargetSecurity }),
    });
    try {
      if (this.driver.name !== ':memory:' && logicalBytes >= BACKUP_PROCESS_THRESHOLD_BYTES) {
        await this.backupFile({
          sourcePath: this.driver.name,
          destinationPath: target.destinationPath,
          targetIdentity: target.reservedIdentity,
          busyTimeoutMs: this.pragmaValue<number>('busy_timeout'),
          pagesPerStep,
          onProgress,
          onResourceUsage,
          beforeDatabaseOpen,
        });
      } else {
        await this.driver.backup(
          nativePath(target.destinationPath),
          onProgress === undefined
            ? undefined
            : {
                progress: (progress) => {
                  onProgress(progress);
                  return pagesPerStep;
                },
              },
        );
      }
      target.complete();
    } catch (error) {
      if (error instanceof DatabaseChildUnreapedError) {
        this.retainBackupCleanup(target, error);
        throw error;
      }
      cleanupAndRethrow(error, 'Windows SQLite backup and destination cleanup both failed', [() => target.cleanup()]);
    }
  }

  override iterate<T>(sql: string, ...parameters: SqliteValue[]): IterableIterator<T> {
    const statement = this.iteratorStatement(sql);
    if (!statement.readonly) throw new Error('SQLITE_MUTATING_ITERATOR_REJECTED');
    return statement.iterate(...parameters) as IterableIterator<T>;
  }

  override close(): void {
    this.assertNoTransactionBarrier();
    this.retryBackupCleanup();
    if (this.backupCleanups.size !== 0) throw new Error('SQLITE_CHECKPOINT_ACTIVE_ON_CLOSE');
    super.close();
  }

  closeRetiredWriteAheadLog(): WindowsClosedWriteAheadLogReceipt {
    this.assertNoTransactionBarrier();
    this.retryBackupCleanup();
    if (this.backupCleanups.size !== 0) throw new Error('SQLITE_RETIRED_WAL_CLOSE_NOT_READY');
    this.retiredCheckpointState();
    const databasePath = this.driver.name;
    const paths = windowsSqliteFileSetPaths(databasePath);
    const beforeClose = new Map(
      paths
        .filter((path) => existsSync(path))
        .map((path) => {
          const identity = closedPhysicalFileIdentity(path);
          return [path, identity] as const;
        }),
    );
    if (!beforeClose.has(databasePath)) throw new Error('SQLITE_CLOSED_WAL_RECEIPT_INVALID');
    const checkpointState = this.closeRetiredCheckpointConnection();
    const physicalFiles = paths
      .filter((path) => existsSync(path))
      .map((path) => {
        const identity = closedPhysicalFileIdentity(path);
        const openedIdentity = beforeClose.get(path);
        if (openedIdentity === undefined || openedIdentity.device !== identity.device || openedIdentity.inode !== identity.inode) {
          throw new Error('SQLITE_CLOSED_WAL_RECEIPT_IDENTITY_CHANGED');
        }
        return identity;
      });
    if (physicalFiles.length === 0 || physicalFiles[0]?.path !== databasePath) throw new Error('SQLITE_CLOSED_WAL_RECEIPT_INVALID');
    return Object.freeze({
      kind: 'WINDOWS_SQLITE_CLOSED_WAL' as const,
      checkpointOutcome: checkpointState.checkpointOutcome,
      databasePath,
      writeGeneration: checkpointState.writeGeneration,
      checkpointedWriteGeneration: checkpointState.checkpointedWriteGeneration,
      physicalFiles: Object.freeze(physicalFiles),
    });
  }

  private retainBackupCleanup(target: WindowsSqliteBackupTarget, error: DatabaseChildUnreapedError): void {
    const cleanup: WindowsBackupCleanup = { target, settlement: 'PENDING' };
    this.backupCleanups.add(cleanup);
    void error.settlement.then(
      () => {
        cleanup.settlement = 'REAPED';
        try {
          this.retryBackupCleanup();
        } catch {
          // The retained record is the retry receipt consumed by drain/close.
        }
      },
      (failure: unknown) => {
        cleanup.settlement = 'FAILED';
        cleanup.failure = failure instanceof Error ? failure : new Error(String(failure));
      },
    );
  }

  private retryBackupCleanup(): void {
    for (const cleanup of this.backupCleanups) {
      if (cleanup.settlement !== 'REAPED') continue;
      try {
        cleanup.target.cleanup();
        this.backupCleanups.delete(cleanup);
      } catch (error) {
        cleanup.failure = error instanceof Error ? error : new Error(String(error));
      }
    }
    const pending = [...this.backupCleanups];
    if (pending.some((cleanup) => cleanup.settlement === 'PENDING')) throw new Error('SQLITE_BACKUP_CHILD_UNREAPED');
    const failures = pending.flatMap((cleanup) => (cleanup.failure === undefined ? [] : [cleanup.failure]));
    if (failures.length > 0) throw new AggregateError(failures, 'SQLITE_BACKUP_DESTINATION_CLEANUP_FAILED');
  }
}

export function requireWindowsSqliteCheckpointPort(database: SqliteDatabase): WindowsSqliteCheckpointPort {
  const candidate = database as SqliteDatabase & Partial<WindowsSqliteCheckpointPort>;
  if (
    typeof candidate.enableAutomaticWriteAheadLogCheckpoints !== 'function' ||
    typeof candidate.waitForWriteAheadLogCheckpoint !== 'function' ||
    typeof candidate.waitForActiveWriteAheadLogCheckpoint !== 'function' ||
    typeof candidate.drainWriteAheadLogCheckpoint !== 'function' ||
    typeof candidate.closeRetiredWriteAheadLog !== 'function'
  ) {
    throw new Error('WINDOWS_SQLITE_CHECKPOINT_PORT_REQUIRED');
  }
  return candidate as SqliteDatabase & WindowsSqliteCheckpointPort;
}

export function requireWindowsSqliteBackupPort(database: SqliteDatabase): WindowsSqliteBackupPort {
  const candidate = database as SqliteDatabase & Partial<WindowsSqliteBackupPort>;
  if (typeof candidate.backupOwnedTarget !== 'function') throw new Error('WINDOWS_SQLITE_BACKUP_PORT_REQUIRED');
  return candidate as SqliteDatabase & WindowsSqliteBackupPort;
}

export function openWindowsDatabase(
  filePath: string,
  busyTimeoutMs: number,
  dependencies: Omit<WindowsSqliteDatabaseDependencies, 'inheritedWriteAheadLog'> = {},
): WindowsSqliteDatabase {
  mkdirSync(dirname(filePath), { recursive: true });
  const inheritedWriteAheadLog = databaseWalBytes(filePath) > SQLITE_WAL_HEADER_BYTES;
  const driver = new Database(nativePath(filePath));
  try {
    if (driver.pragma('page_count', { simple: true }) === 0) {
      driver.pragma(`page_size = ${WRITER_PAGE_BYTES}`);
      if (driver.pragma('page_size', { simple: true }) !== WRITER_PAGE_BYTES) {
        throw new Error('SQLITE_PAGE_SIZE_POLICY_REJECTED');
      }
    }
    initializeSqliteWriterDriver(driver, busyTimeoutMs);
    driver.pragma(`cache_size = -${WRITER_PAGE_CACHE_KIB}`);
    if (driver.pragma('cache_size', { simple: true }) !== -WRITER_PAGE_CACHE_KIB) {
      throw new Error('SQLITE_CACHE_SIZE_POLICY_REJECTED');
    }
    return new WindowsSqliteDatabase(driver, { ...dependencies, inheritedWriteAheadLog });
  } catch (error) {
    closeFailedInitializer(driver, error);
  }
}

export function openWindowsTransientScratchDatabase(input: TransientScratchDatabaseInput): SqliteDatabase {
  validateTransientScratchDatabaseInput(input);
  const driver = new Database(nativePath(input.filePath), { fileMustExist: true });
  try {
    initializeTransientScratchDatabaseDriver(driver, input);
    driver.pragma('synchronous = OFF');
    return new SqliteDatabase(driver);
  } catch (error) {
    closeFailedInitializer(driver, error);
  }
}
