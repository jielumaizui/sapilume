import { existsSync, lstatSync, mkdirSync, statSync } from 'node:fs';
import { dirname, toNamespacedPath } from 'node:path';
import { performance } from 'node:perf_hooks';
import Database from 'better-sqlite3';
import { cleanupAndRethrow } from '../../support/resource-cleanup.js';
import {
  backupPageBatch,
  initializeSqliteReadonlyDriver,
  initializeSqliteWriterDriver,
  initializeTransientScratchDatabaseDriver,
  SqliteDatabase,
  type SqliteRunResult,
  type SqliteValue,
  type TransientScratchDatabaseInput,
  validateTransientScratchDatabaseInput,
} from './database.js';
import { backupDatabaseFileOnWindows } from './database-backup-process.js';
import { WindowsCheckpointBurst } from './database-checkpoint-burst.js';
import { checkpointDatabaseFileOnWindows, databaseCheckpointComplete } from './database-checkpoint-process.js';
import { WindowsCheckpointPublication } from './database-checkpoint-publication.js';
import { WindowsDatabaseChildUnreapedError } from './database-child-process-supervisor.js';
import {
  prepareWindowsSqliteBackupTarget,
  type WindowsSqliteBackupTarget,
  type WindowsSqliteBackupTargetSecurity,
  type WindowsSqliteReservedBackupTarget,
} from './windows-sqlite-backup-target.js';
import type { WindowsClosedWriteAheadLogReceipt, WindowsSqliteBackupPort, WindowsSqliteCheckpointPort } from './windows-sqlite-database-contract.js';
import { windowsSqliteFileSetPaths } from './windows-sqlite-physical-files.js';

const BACKUP_COPY_BATCH_BYTES = 1 * 1024 * 1024;
const BACKUP_PROCESS_THRESHOLD_BYTES = 16 * 1024 * 1024;
const WRITER_PAGE_BYTES = 8 * 1024;
const WRITER_PAGE_CACHE_KIB = 128 * 1024;
const SQLITE_WAL_HEADER_BYTES = 32;
interface WindowsTransactionFrame {
  readonly generationBefore: bigint;
  aborted: boolean;
}

interface WindowsBackupCleanup {
  readonly target: WindowsSqliteBackupTarget;
  settlement: 'PENDING' | 'REAPED' | 'FAILED';
  failure?: Error;
}

interface WindowsSqliteDatabaseDependencies {
  readonly inheritedWriteAheadLog?: boolean;
  readonly checkpointFile?: typeof checkpointDatabaseFileOnWindows;
  readonly backupFile?: typeof backupDatabaseFileOnWindows;
  readonly backupTargetSecurity?: WindowsSqliteBackupTargetSecurity;
}

function nativePath(filePath: string): string {
  return toNamespacedPath(filePath);
}

function closeFailedInitializer(driver: Database.Database, primary: unknown): never {
  cleanupAndRethrow(primary, 'Windows SQLite initialization and driver close both failed', [() => driver.close()]);
}

function walBytes(filePath: string): number {
  try {
    return statSync(`${filePath}-wal`).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

function closedPhysicalFileIdentity(path: string): WindowsClosedWriteAheadLogReceipt['physicalFiles'][number] {
  const identity = lstatSync(path, { bigint: true });
  if (!identity.isFile() || identity.isSymbolicLink()) throw new Error('SQLITE_CLOSED_WAL_RECEIPT_INVALID');
  return Object.freeze({ path, device: identity.dev, inode: identity.ino, bytes: identity.size });
}

/** The sole owner of the Windows SQLite write/checkpoint/backup lifecycle. */
export class WindowsSqliteDatabase extends SqliteDatabase implements WindowsSqliteCheckpointPort {
  private readonly checkpointPublication = new WindowsCheckpointPublication();
  private readonly checkpointProgressWaiters = new Set<() => void>();
  private readonly transactionFrames: WindowsTransactionFrame[] = [];
  private readonly unreapedCheckpointChildren = new Set<Promise<void>>();
  private readonly backupCleanups = new Set<WindowsBackupCleanup>();
  private readonly checkpointFile: typeof checkpointDatabaseFileOnWindows;
  private readonly backupFile: typeof backupDatabaseFileOnWindows;
  private readonly backupTargetSecurity: WindowsSqliteBackupTargetSecurity | undefined;
  private checkpoint: Promise<void> | undefined;
  private checkpointBurstGeneration: bigint | undefined;
  private checkpointDelayWake: (() => void) | undefined;
  private checkpointFailure: { error: Error; targetGeneration: bigint; observed: boolean } | undefined;
  private checkpointForceThroughGeneration: bigint | undefined;
  private checkpointStartedAtMonotonicMs = Number.NEGATIVE_INFINITY;
  private checkpointedWriteGeneration = 0n;
  private checkpointLifecycle: 'OPEN' | 'DRAINING' | 'QUIESCED' | 'DRAINED' = 'OPEN';
  private automaticCheckpointEnabled = false;
  private asyncTransactionBarrierCount = 0;
  private checkpointRecoveryActive = false;
  private writeGeneration = 0n;
  private writeAheadLogEnabled = false;

  constructor(driver: Database.Database, dependencies: WindowsSqliteDatabaseDependencies = {}) {
    super(driver);
    if (dependencies.inheritedWriteAheadLog === true) this.writeGeneration = 1n;
    this.checkpointFile = dependencies.checkpointFile ?? checkpointDatabaseFileOnWindows;
    this.backupFile = dependencies.backupFile ?? backupDatabaseFileOnWindows;
    this.backupTargetSecurity = dependencies.backupTargetSecurity;
  }

  override exec(sql: string): void {
    this.assertWriteAllowed();
    this.performWriteAttempt(true, () => super.exec(sql));
  }

  override run(sql: string, ...parameters: SqliteValue[]): SqliteRunResult {
    const statement = this.statement(sql);
    const writes = !statement.readonly;
    if (writes) this.assertWriteAllowed();
    return this.performWriteAttempt(writes, () => {
      const result = statement.run(...parameters);
      return { changes: result.changes, lastInsertRowid: result.lastInsertRowid };
    });
  }

  override runMany(sql: string, rows: readonly (readonly SqliteValue[])[]): number {
    this.assertWriteAllowed();
    if (!this.driver.inTransaction) throw new Error('SQLITE_BULK_WRITE_REQUIRES_TRANSACTION');
    const statement = this.statement(sql);
    const writes = rows.length > 0 && !statement.readonly;
    let changes = 0;
    return this.performWriteAttempt(
      writes,
      () => {
        for (const row of rows) changes += statement.run(...row).changes;
        return changes;
      },
      (changesBefore) => changes > 0 || this.changedRowsSince(changesBefore),
    );
  }

  override get<T>(sql: string, ...parameters: SqliteValue[]): T | undefined {
    const statement = this.statement(sql);
    const writes = !statement.readonly;
    if (writes) this.assertWriteAllowed();
    return this.performWriteAttempt(writes, () => statement.get(...parameters) as T | undefined);
  }

  override all<T>(sql: string, ...parameters: SqliteValue[]): T[] {
    const statement = this.statement(sql);
    const writes = !statement.readonly;
    if (writes) this.assertWriteAllowed();
    return this.performWriteAttempt(writes, () => statement.all(...parameters) as T[]);
  }

  override iterate<T>(sql: string, ...parameters: SqliteValue[]): IterableIterator<T> {
    const statement = this.iteratorStatement(sql);
    if (!statement.readonly) throw new Error('SQLITE_MUTATING_ITERATOR_REJECTED');
    return statement.iterate(...parameters) as IterableIterator<T>;
  }

  override transaction<T>(operation: () => T): T {
    this.assertTransactionEntryAllowed();
    const frame: WindowsTransactionFrame = { generationBefore: this.writeGeneration, aborted: false };
    const outermost = this.transactionFrames.length === 0;
    this.transactionFrames.push(frame);
    let committed = false;
    try {
      const result = this.driver.transaction(() => {
        const value = operation();
        if (this.isThenable(value)) {
          this.retainRejectedAsyncTransaction(value);
          throw new Error('SQLITE_ASYNC_TRANSACTION_UNSUPPORTED');
        }
        this.assertTransactionHealthy();
        return value;
      })();
      committed = true;
      return result;
    } catch (error) {
      this.writeGeneration = frame.generationBefore;
      throw error;
    } finally {
      if (this.transactionFrames.pop() !== frame) throw new Error('SQLITE_TRANSACTION_OWNER_INVALID');
      if (committed && outermost && this.automaticCheckpointEnabled && this.writeGeneration !== frame.generationBefore) {
        this.requestWriteAheadLogCheckpoint();
      }
    }
  }

  override pragmaValue<T>(source: string): T {
    const statement = this.statement(`PRAGMA ${source}`);
    const writes = !statement.readonly;
    if (writes) this.assertWriteAllowed();
    return this.performWriteAttempt(writes, () => {
      if (!statement.reader) {
        statement.run();
        return undefined as T;
      }
      const row = statement.get() as Record<string, unknown> | undefined;
      return (row === undefined ? undefined : Object.values(row)[0]) as T;
    });
  }

  override enableWriteAheadLog(): void {
    const journalMode = this.driver.pragma('journal_mode = WAL', { simple: true });
    this.driver.pragma('synchronous = FULL');
    this.driver.pragma('wal_autocheckpoint = 0');
    if (
      journalMode !== 'wal' ||
      this.driver.pragma('synchronous', { simple: true }) !== 2 ||
      this.driver.pragma('wal_autocheckpoint', { simple: true }) !== 0
    ) {
      throw new Error('SQLITE_WAL_POLICY_REJECTED');
    }
    this.writeAheadLogEnabled = true;
  }

  override checkpointWriteAheadLog(): void {
    this.assertNoTransactionBarrier();
    this.assertNoActiveCheckpoint();
    super.checkpointWriteAheadLog();
    this.checkpointedWriteGeneration = this.writeGeneration;
    this.checkpointPublication.acknowledgeThrough(this.checkpointedWriteGeneration);
  }

  enableAutomaticWriteAheadLogCheckpoints(): void {
    if (this.driver.name === ':memory:') return;
    if (!this.writeAheadLogEnabled) throw new Error('SQLITE_CHECKPOINT_REQUIRES_WAL');
    if (this.checkpointLifecycle !== 'OPEN') throw new Error('SQLITE_CHECKPOINT_OWNER_DRAINING');
    if (this.automaticCheckpointEnabled) return;
    this.automaticCheckpointEnabled = true;
    if (this.writeGeneration > this.checkpointedWriteGeneration) this.registerCheckpointPublication(this.writeGeneration);
  }

  /** A sustained importer leaves the active child a quiet cut without blocking the event loop. */
  async waitForActiveWriteAheadLogCheckpoint(signal: AbortSignal): Promise<void> {
    this.assertNoTransactionBarrier();
    signal.throwIfAborted();
    if (this.checkpointBurstGeneration !== undefined) await this.waitForWriteAheadLogCheckpoint(signal);
  }

  async waitForWriteAheadLogCheckpoint(signal?: AbortSignal): Promise<void> {
    this.assertNoTransactionBarrier();
    signal?.throwIfAborted();
    const targetGeneration = this.writeGeneration;
    if (this.checkpointedWriteGeneration < targetGeneration) this.forceCheckpointThrough(targetGeneration);
    for (;;) {
      signal?.throwIfAborted();
      const failure = this.checkpointFailure;
      if (failure !== undefined && !this.checkpointRecoveryActive) {
        if (!failure.observed) {
          failure.observed = true;
          throw failure.error;
        }
        if (this.unreapedCheckpointChildren.size !== 0) throw new Error('SQLITE_CHECKPOINT_CHILD_UNREAPED');
        this.checkpointRecoveryActive = true;
        this.forceCheckpointThrough(failure.targetGeneration > targetGeneration ? failure.targetGeneration : targetGeneration);
      }
      if (this.checkpointedWriteGeneration >= targetGeneration && this.checkpointFailure === undefined) return;
      const checkpoint = this.checkpoint;
      if (checkpoint !== undefined) {
        await this.waitForCheckpointProgress(checkpoint, signal);
        continue;
      }
      this.ensureCheckpointPublication();
      if (this.checkpoint === undefined) throw new Error('SQLITE_CHECKPOINT_PUBLICATION_ABSENT');
    }
  }

  async drainWriteAheadLogCheckpoint(): Promise<void> {
    this.assertNoTransactionBarrier();
    if (this.checkpointLifecycle === 'DRAINED') return;
    if (this.checkpointLifecycle === 'DRAINING') throw new Error('SQLITE_CHECKPOINT_OWNER_DRAIN_INVALID');
    this.retryBackupCleanup();
    if (this.unreapedCheckpointChildren.size !== 0) throw new Error('SQLITE_CHECKPOINT_CHILD_UNREAPED');
    this.checkpointLifecycle = 'DRAINING';
    try {
      await this.waitForWriteAheadLogCheckpoint();
      for (let checkpoint = this.checkpoint; checkpoint !== undefined; checkpoint = this.checkpoint) {
        await checkpoint;
      }
      await this.waitForWriteAheadLogCheckpoint();
      if (this.driver.name !== ':memory:' && this.writeAheadLogEnabled) {
        const generation = this.writeGeneration;
        this.trackCheckpoint(async () => {
          this.checkpointBurstGeneration = generation;
          this.checkpointStartedAtMonotonicMs = performance.now();
          await this.checkpointFile(this.driver.name, 0, 'TRUNCATE');
          if (this.writeGeneration !== generation) throw new Error('SQLITE_WRITE_DURING_CHECKPOINT_DRAIN');
          this.checkpointedWriteGeneration = generation;
        });
        const drainCheckpoint = this.checkpoint;
        if (drainCheckpoint === undefined) throw new Error('SQLITE_CHECKPOINT_PUBLICATION_ABSENT');
        await drainCheckpoint;
        await this.waitForWriteAheadLogCheckpoint();
      }
      this.checkpointLifecycle = 'DRAINED';
    } catch (error) {
      this.checkpointLifecycle = 'QUIESCED';
      throw error;
    }
  }

  override disableWriteAheadLog(): void {
    super.disableWriteAheadLog();
    this.automaticCheckpointEnabled = false;
    this.writeAheadLogEnabled = false;
  }

  override async backup(
    filePath: string,
    onProgress?: (progress: { totalPages: number; remainingPages: number }) => void,
    onResourceUsage?: (residentBytes: number) => void,
  ): Promise<void> {
    await this.backupTarget(filePath, undefined, onProgress, onResourceUsage);
  }

  async backupOwnedTarget(
    target: WindowsSqliteReservedBackupTarget,
    onProgress?: (progress: { totalPages: number; remainingPages: number }) => void,
    onResourceUsage?: (residentBytes: number) => void,
  ): Promise<void> {
    await this.backupTarget(target.path, target, onProgress, onResourceUsage);
  }

  private async backupTarget(
    filePath: string,
    reservedTarget: WindowsSqliteReservedBackupTarget | undefined,
    onProgress: ((progress: { totalPages: number; remainingPages: number }) => void) | undefined,
    onResourceUsage: ((residentBytes: number) => void) | undefined,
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
      if (error instanceof WindowsDatabaseChildUnreapedError) {
        this.retainBackupCleanup(target, error);
        throw error;
      }
      cleanupAndRethrow(error, 'Windows SQLite backup and destination cleanup both failed', [() => target.cleanup()]);
    }
  }

  override close(): void {
    this.assertNoTransactionBarrier();
    this.retryBackupCleanup();
    if (
      this.backupCleanups.size !== 0 ||
      this.unreapedCheckpointChildren.size !== 0 ||
      this.checkpoint !== undefined ||
      this.checkpointFailure !== undefined ||
      this.checkpointLifecycle === 'DRAINING' ||
      this.checkpointLifecycle === 'QUIESCED' ||
      this.checkpointPublication.pending ||
      (this.automaticCheckpointEnabled && this.checkpointLifecycle !== 'DRAINED')
    ) {
      throw new Error('SQLITE_CHECKPOINT_ACTIVE_ON_CLOSE');
    }
    super.close();
  }

  closeRetiredWriteAheadLog(): WindowsClosedWriteAheadLogReceipt {
    this.assertNoTransactionBarrier();
    this.retryBackupCleanup();
    if (
      (this.checkpointLifecycle !== 'DRAINED' && this.checkpointLifecycle !== 'QUIESCED') ||
      this.checkpoint !== undefined ||
      this.unreapedCheckpointChildren.size !== 0 ||
      this.backupCleanups.size !== 0
    ) {
      throw new Error('SQLITE_RETIRED_WAL_CLOSE_NOT_READY');
    }
    if (
      this.checkpointLifecycle === 'DRAINED' &&
      (this.checkpointFailure !== undefined || this.checkpointPublication.pending || this.checkpointedWriteGeneration < this.writeGeneration)
    ) {
      throw new Error('SQLITE_DRAINED_WAL_RECEIPT_INVALID');
    }
    const checkpointOutcome = this.checkpointLifecycle;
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
    super.close();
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
      checkpointOutcome,
      databasePath,
      writeGeneration: this.writeGeneration,
      checkpointedWriteGeneration: this.checkpointedWriteGeneration,
      physicalFiles: Object.freeze(physicalFiles),
    });
  }

  private retainBackupCleanup(target: WindowsSqliteBackupTarget, error: WindowsDatabaseChildUnreapedError): void {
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

  private performWriteAttempt<T>(
    writes: boolean,
    operation: () => T,
    failedWritePersisted = (changesBefore: number | undefined): boolean => this.changedRowsSince(changesBefore),
  ): T {
    if (!writes) return operation();
    const changesBefore = this.totalChangedRows();
    let completed = false;
    try {
      const result = operation();
      completed = true;
      return result;
    } finally {
      if (completed) {
        this.recordWrite();
        this.assertTransactionHealthy();
      } else {
        this.observeTransactionState();
        if (failedWritePersisted(changesBefore)) this.recordWrite();
      }
    }
  }

  private totalChangedRows(): number | undefined {
    try {
      const row = this.statement('SELECT total_changes() AS changes').get() as { changes?: unknown } | undefined;
      return typeof row?.changes === 'number' && Number.isSafeInteger(row.changes) ? row.changes : undefined;
    } catch {
      return undefined;
    }
  }

  private changedRowsSince(changesBefore: number | undefined): boolean {
    const changesAfter = this.totalChangedRows();
    return changesBefore === undefined || changesAfter === undefined || changesAfter > changesBefore;
  }

  private recordWrite(): void {
    if (!this.writeAheadLogEnabled) return;
    this.writeGeneration += 1n;
    if (this.transactionFrames.length !== 0) {
      this.observeTransactionState();
      return;
    }
    if (this.automaticCheckpointEnabled && !this.driver.inTransaction) this.requestWriteAheadLogCheckpoint();
  }

  private assertWriteAllowed(): void {
    this.assertTransactionHealthy();
    if (this.asyncTransactionBarrierCount !== 0) throw new Error('SQLITE_ASYNC_TRANSACTION_UNSUPPORTED');
    if (this.checkpointFailure !== undefined) throw new Error('SQLITE_CHECKPOINT_RECOVERY_REQUIRED');
    if (this.writeAheadLogEnabled && this.checkpointLifecycle !== 'OPEN') {
      throw new Error('SQLITE_WRITE_DURING_CHECKPOINT_DRAIN');
    }
  }

  private assertTransactionEntryAllowed(): void {
    this.assertTransactionHealthy();
    if (this.asyncTransactionBarrierCount !== 0) throw new Error('SQLITE_ASYNC_TRANSACTION_UNSUPPORTED');
  }

  private assertNoTransactionBarrier(): void {
    this.assertTransactionHealthy();
    if (this.transactionFrames.length !== 0) throw new Error('SQLITE_CHECKPOINT_DURING_TRANSACTION');
    if (this.asyncTransactionBarrierCount !== 0) throw new Error('SQLITE_ASYNC_TRANSACTION_UNSUPPORTED');
  }

  private assertTransactionHealthy(): void {
    this.observeTransactionState();
    if (this.transactionFrames.some((frame) => frame.aborted)) throw new Error('SQLITE_TRANSACTION_ABORTED');
  }

  private observeTransactionState(): void {
    if (this.transactionFrames.length === 0 || this.driver.inTransaction) return;
    for (const frame of this.transactionFrames) frame.aborted = true;
  }

  private isThenable(value: unknown): value is PromiseLike<unknown> {
    return (typeof value === 'object' && value !== null) || typeof value === 'function'
      ? typeof (value as { readonly then?: unknown }).then === 'function'
      : false;
  }

  private retainRejectedAsyncTransaction(value: PromiseLike<unknown>): void {
    this.asyncTransactionBarrierCount += 1;
    void Promise.resolve(value)
      .catch(() => undefined)
      .finally(() => {
        this.asyncTransactionBarrierCount -= 1;
      });
  }

  private requestWriteAheadLogCheckpoint(): void {
    if (this.checkpointLifecycle !== 'OPEN') throw new Error('SQLITE_CHECKPOINT_OWNER_DRAINING');
    if (this.writeGeneration === this.checkpointedWriteGeneration) return;
    this.registerCheckpointPublication(this.writeGeneration);
  }

  private assertNoActiveCheckpoint(): void {
    if (
      this.unreapedCheckpointChildren.size !== 0 ||
      this.checkpoint !== undefined ||
      this.checkpointFailure !== undefined ||
      this.checkpointPublication.pending
    ) {
      throw new Error('SQLITE_CHECKPOINT_OWNER_ALREADY_ACTIVE');
    }
  }

  private registerCheckpointPublication(generation: bigint): void {
    this.checkpointPublication.register(generation, performance.now());
    this.checkpointDelayWake?.();
    this.ensureCheckpointPublication();
  }

  private async runCheckpointBurst(): Promise<void> {
    const generation = await this.takeCheckpointPublicationWhenDue();
    this.checkpointBurstGeneration = generation;
    const burst = new WindowsCheckpointBurst(generation);
    while (burst.canAttempt) {
      burst.beginAttempt();
      this.checkpointStartedAtMonotonicMs = performance.now();
      try {
        const result = await this.checkpointFile(this.driver.name, this.pragmaValue<number>('busy_timeout'), 'PASSIVE');
        if (!databaseCheckpointComplete(result, 'PASSIVE')) {
          burst.recordFailure(new Error(`SQLITE_CHECKPOINT_PROCESS_INCOMPLETE:PASSIVE:${result.busy}:${result.log}:${result.checkpointed}`));
          continue;
        }
        if (generation > this.checkpointedWriteGeneration) this.checkpointedWriteGeneration = generation;
        if (this.checkpointForceThroughGeneration !== undefined && this.checkpointedWriteGeneration >= this.checkpointForceThroughGeneration) {
          this.checkpointForceThroughGeneration = undefined;
        }
        this.notifyCheckpointProgress();
        return;
      } catch (error) {
        if (error instanceof WindowsDatabaseChildUnreapedError) throw error;
        burst.recordFailure(error);
      }
    }
    throw burst.exhaustedFailure();
  }

  private async takeCheckpointPublicationWhenDue(): Promise<bigint> {
    for (;;) {
      const now = performance.now();
      const physicalWalBytes = walBytes(this.driver.name);
      if (this.checkpointForceThroughGeneration !== undefined && this.checkpointedWriteGeneration < this.checkpointForceThroughGeneration) {
        const forcedGeneration = this.checkpointPublication.takeNow(physicalWalBytes);
        if (forcedGeneration !== undefined) return forcedGeneration;
      }
      const generation = this.checkpointPublication.takeDue(now, this.checkpointStartedAtMonotonicMs, physicalWalBytes);
      if (generation !== undefined) return generation;
      const delayMs = this.checkpointPublication.dueInMs(now, this.checkpointStartedAtMonotonicMs, physicalWalBytes);
      if (delayMs === undefined) throw new Error('SQLITE_CHECKPOINT_PUBLICATION_ABSENT');
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (this.checkpointDelayWake === finish) this.checkpointDelayWake = undefined;
          resolve();
        };
        const timer = setTimeout(finish, Math.ceil(delayMs));
        this.checkpointDelayWake = finish;
      });
    }
  }

  private ensureCheckpointPublication(): void {
    if (
      this.checkpoint !== undefined ||
      this.unreapedCheckpointChildren.size !== 0 ||
      this.checkpointLifecycle === 'QUIESCED' ||
      this.checkpointLifecycle === 'DRAINED' ||
      !this.checkpointPublication.pending ||
      (this.checkpointFailure !== undefined && !this.checkpointRecoveryActive)
    )
      return;
    this.trackCheckpoint(() => this.runCheckpointBurst());
  }

  private trackCheckpoint(operation: () => Promise<void>): void {
    if (this.checkpoint !== undefined) throw new Error('SQLITE_CHECKPOINT_OWNER_ALREADY_ACTIVE');
    const checkpoint = Promise.resolve()
      .then(operation)
      .then(() => {
        const failure = this.checkpointFailure;
        if (this.checkpointRecoveryActive && failure !== undefined && this.checkpointedWriteGeneration >= failure.targetGeneration) {
          this.checkpointFailure = undefined;
          this.checkpointRecoveryActive = false;
        }
      })
      .catch((error: unknown) => {
        const failure = error instanceof Error ? error : new Error(String(error));
        const targetGeneration = this.checkpointBurstGeneration ?? this.writeGeneration;
        this.checkpointPublication.restore(targetGeneration, performance.now());
        this.checkpointFailure = { error: failure, targetGeneration, observed: false };
        this.checkpointRecoveryActive = false;
        if (failure instanceof WindowsDatabaseChildUnreapedError) {
          const settlement = failure.settlement;
          this.unreapedCheckpointChildren.add(settlement);
          void settlement.then(
            () => this.unreapedCheckpointChildren.delete(settlement),
            (settlementFailure: unknown) => {
              const error = settlementFailure instanceof Error ? settlementFailure : new Error(String(settlementFailure));
              this.checkpointFailure = { error, targetGeneration, observed: false };
            },
          );
        }
      })
      .finally(() => {
        this.checkpoint = undefined;
        this.checkpointBurstGeneration = undefined;
        this.notifyCheckpointProgress();
        this.ensureCheckpointPublication();
      });
    this.checkpoint = checkpoint;
  }

  private forceCheckpointThrough(targetGeneration: bigint): void {
    if (targetGeneration <= this.checkpointedWriteGeneration) return;
    if (this.checkpointForceThroughGeneration === undefined || targetGeneration > this.checkpointForceThroughGeneration) {
      this.checkpointForceThroughGeneration = targetGeneration;
    }
    if (!this.checkpointPublication.pending) this.checkpointPublication.register(targetGeneration, performance.now());
    this.checkpointDelayWake?.();
    this.ensureCheckpointPublication();
  }

  private waitForCheckpointProgress(checkpoint: Promise<void>, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error?: unknown): void => {
        if (settled) return;
        settled = true;
        this.checkpointProgressWaiters.delete(finish);
        signal?.removeEventListener('abort', abort);
        if (error === undefined) resolve();
        else reject(error);
      };
      const abort = (): void => finish(signal?.reason);
      if (signal?.aborted) return abort();
      this.checkpointProgressWaiters.add(finish);
      signal?.addEventListener('abort', abort, { once: true });
      void checkpoint.then(finish);
    });
  }

  private notifyCheckpointProgress(): void {
    for (const waiter of [...this.checkpointProgressWaiters]) waiter();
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
  const inheritedWriteAheadLog = walBytes(filePath) > SQLITE_WAL_HEADER_BYTES;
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

export function openWindowsReadonlyDatabase(filePath: string, busyTimeoutMs: number): SqliteDatabase {
  const driver = new Database(nativePath(filePath), { readonly: true, fileMustExist: true });
  try {
    initializeSqliteReadonlyDriver(driver, busyTimeoutMs);
    return new SqliteDatabase(driver);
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
