import { statSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import type Database from 'better-sqlite3';
import { SqliteDatabase, type SqliteRunResult, type SqliteValue } from './database.js';
import { CheckpointBurst } from './database-checkpoint-burst.js';
import type { SqliteCheckpointPort } from './database-checkpoint-contract.js';
import { checkpointDatabaseFile, databaseCheckpointComplete } from './database-checkpoint-process.js';
import { CheckpointPublication, SQLITE_CHECKPOINT_QUIET_MS } from './database-checkpoint-publication.js';
import { DatabaseChildUnreapedError } from './database-child-process-supervisor.js';

interface TransactionFrame {
  readonly generationBefore: bigint;
  aborted: boolean;
}

export interface CheckpointSqliteDatabaseDependencies {
  readonly inheritedWriteAheadLog?: boolean;
  readonly checkpointFile?: typeof checkpointDatabaseFile;
}

export function databaseWalBytes(filePath: string): number {
  try {
    return statSync(`${filePath}-wal`).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

/** Owns write generations and bounded checkpoint publication for one Core database. */
export class CheckpointSqliteDatabase extends SqliteDatabase implements SqliteCheckpointPort {
  private readonly checkpointPublication = new CheckpointPublication();
  private readonly checkpointProgressWaiters = new Set<() => void>();
  private readonly transactionFrames: TransactionFrame[] = [];
  private readonly unreapedCheckpointChildren = new Set<Promise<void>>();
  private readonly checkpointFile: typeof checkpointDatabaseFile;
  private checkpoint: Promise<void> | undefined;
  private checkpointBurstGeneration: bigint | undefined;
  private checkpointDelayWake: (() => void) | undefined;
  private checkpointDelayDueAtMonotonicMs: number | undefined;
  private checkpointFailure: { error: Error; targetGeneration: bigint; observed: boolean } | undefined;
  private checkpointForceThroughGeneration: bigint | undefined;
  private checkpointStartedAtMonotonicMs = Number.NEGATIVE_INFINITY;
  private checkpointedWriteGeneration = 0n;
  private checkpointTruncatedWriteGeneration: bigint | undefined;
  private checkpointLifecycle: 'OPEN' | 'DRAINING' | 'QUIESCED' | 'DRAINED' = 'OPEN';
  private automaticCheckpointEnabled = false;
  private asyncTransactionBarrierCount = 0;
  private checkpointRecoveryActive = false;
  private writeGeneration = 0n;
  private writeAheadLogEnabled = false;

  private activeWriteIterators = 0;

  constructor(driver: Database.Database, dependencies: CheckpointSqliteDatabaseDependencies = {}) {
    super(driver);
    if (dependencies.inheritedWriteAheadLog === true) this.writeGeneration = 1n;
    this.checkpointFile = dependencies.checkpointFile ?? checkpointDatabaseFile;
  }

  override exec(sql: string): void {
    this.assertWriteAllowed();
    // exec may commit DDL or PRAGMA statements before a later statement fails.
    // Row counters cannot prove that such a failed batch left no WAL writes.
    let completed = false;
    try {
      super.exec(sql);
      completed = true;
    } finally {
      this.finishWriteAttempt(true, undefined, completed, true);
    }
  }

  override run(sql: string, ...parameters: SqliteValue[]): SqliteRunResult {
    const statement = this.statement(sql);
    const writes = !statement.readonly;
    if (writes) this.assertWriteAllowed();
    const changesBefore = writes ? this.totalChangedRows() : undefined;
    let completed = false;
    try {
      const result = statement.run(...parameters);
      const value = { changes: result.changes, lastInsertRowid: result.lastInsertRowid };
      completed = true;
      return value;
    } finally {
      this.finishWriteAttempt(writes, changesBefore, completed);
    }
  }

  override runMany(sql: string, rows: readonly (readonly SqliteValue[])[]): number {
    this.assertWriteAllowed();
    const statement = this.statement(sql);
    const writes = rows.length > 0 && !statement.readonly;
    const changesBefore = writes ? this.totalChangedRows() : undefined;
    let changes = 0;
    let completed = false;
    try {
      for (const row of rows) changes += statement.run(...row).changes;
      completed = true;
      return changes;
    } finally {
      this.finishWriteAttempt(writes, changesBefore, completed, changes > 0);
    }
  }

  override get<T>(sql: string, ...parameters: SqliteValue[]): T | undefined {
    const statement = this.statement(sql);
    if (statement.readonly) return statement.get(...parameters) as T | undefined;
    this.assertWriteAllowed();
    const changesBefore = this.totalChangedRows();
    let completed = false;
    try {
      const result = statement.get(...parameters) as T | undefined;
      completed = true;
      return result;
    } finally {
      this.finishWriteAttempt(true, changesBefore, completed);
    }
  }

  override all<T>(sql: string, ...parameters: SqliteValue[]): T[] {
    const statement = this.statement(sql);
    if (statement.readonly) return statement.all(...parameters) as T[];
    this.assertWriteAllowed();
    const changesBefore = this.totalChangedRows();
    let completed = false;
    try {
      const result = statement.all(...parameters) as T[];
      completed = true;
      return result;
    } finally {
      this.finishWriteAttempt(true, changesBefore, completed);
    }
  }

  override iterate<T>(sql: string, ...parameters: SqliteValue[]): IterableIterator<T> {
    const statement = this.iteratorStatement(sql);
    if (statement.readonly) return statement.iterate(...parameters) as IterableIterator<T>;
    this.assertWriteAllowed();
    const iterator = statement.iterate(...parameters) as IterableIterator<T>;
    this.activeWriteIterators += 1;
    let active = true;
    let attempted = false;
    const finish = (): void => {
      if (!active) return;
      active = false;
      this.activeWriteIterators -= 1;
      if (attempted) this.recordWrite();
    };
    const advance = (returning: boolean): IteratorResult<T> => {
      if (!active) return { done: true, value: undefined };
      if (!returning) {
        this.assertWriteAllowed();
        attempted = true;
      }
      let result: IteratorResult<T>;
      try {
        result = returning ? iterator.return!() : iterator.next();
      } catch (primary) {
        // Reset the actual native cursor before releasing the close fence.
        // If reset itself fails, its owner remains retained for explicit return.
        try {
          iterator.return!();
        } catch (cleanup) {
          throw new AggregateError([primary, cleanup], 'SQLITE_MUTATING_ITERATOR_CLEANUP_FAILED');
        }
        finish();
        this.observeTransactionState();
        throw primary;
      }
      if (result.done) finish();
      this.assertTransactionHealthy();
      return result;
    };
    return {
      next: () => advance(false),
      return: () => advance(true),
      [Symbol.iterator]() {
        return this;
      },
    };
  }

  override transaction<T>(operation: () => T): T {
    this.assertTransactionEntryAllowed();
    const frame: TransactionFrame = { generationBefore: this.writeGeneration, aborted: false };
    const outermost = this.transactionFrames.length === 0;
    this.transactionFrames.push(frame);
    let committed = false;
    try {
      const result = super.transaction(() => {
        const value = operation();
        if (this.isThenable(value)) {
          this.retainRejectedAsyncTransaction(value);
          throw new Error('SQLITE_ASYNC_TRANSACTION_UNSUPPORTED');
        }
        this.assertTransactionHealthy();
        return value;
      });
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
    const changesBefore = writes ? this.totalChangedRows() : undefined;
    let completed = false;
    try {
      if (!statement.reader) {
        statement.run();
        completed = true;
        return undefined as T;
      }
      const row = statement.get() as Record<string, unknown> | undefined;
      const result = (row === undefined ? undefined : Object.values(row)[0]) as T;
      completed = true;
      return result;
    } finally {
      this.finishWriteAttempt(writes, changesBefore, completed);
    }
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
    if (this.unreapedCheckpointChildren.size !== 0) throw new Error('SQLITE_CHECKPOINT_CHILD_UNREAPED');
    this.checkpointLifecycle = 'DRAINING';
    try {
      await this.waitForWriteAheadLogCheckpoint();
      for (let checkpoint = this.checkpoint; checkpoint !== undefined; checkpoint = this.checkpoint) {
        await checkpoint;
      }
      await this.waitForWriteAheadLogCheckpoint();
      if (this.driver.name !== ':memory:' && this.writeAheadLogEnabled && this.checkpointTruncatedWriteGeneration !== this.writeGeneration) {
        const generation = this.writeGeneration;
        this.trackCheckpoint(async () => {
          this.checkpointBurstGeneration = generation;
          this.checkpointStartedAtMonotonicMs = performance.now();
          const result = await this.checkpointFile(this.driver.name, 0, 'TRUNCATE');
          if (!databaseCheckpointComplete(result, 'TRUNCATE')) {
            throw new Error(`SQLITE_CHECKPOINT_PROCESS_INCOMPLETE:TRUNCATE:${result.busy}:${result.log}:${result.checkpointed}`);
          }
          if (this.writeGeneration !== generation) throw new Error('SQLITE_WRITE_DURING_CHECKPOINT_DRAIN');
          this.checkpointedWriteGeneration = generation;
          this.checkpointTruncatedWriteGeneration = generation;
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

  override close(): void {
    this.assertNoTransactionBarrier();
    if (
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

  protected retiredCheckpointState(): {
    readonly checkpointOutcome: 'DRAINED' | 'QUIESCED';
    readonly writeGeneration: bigint;
    readonly checkpointedWriteGeneration: bigint;
  } {
    this.assertNoTransactionBarrier();
    if (
      (this.checkpointLifecycle !== 'DRAINED' && this.checkpointLifecycle !== 'QUIESCED') ||
      this.checkpoint !== undefined ||
      this.unreapedCheckpointChildren.size !== 0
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
    return { checkpointOutcome, writeGeneration: this.writeGeneration, checkpointedWriteGeneration: this.checkpointedWriteGeneration };
  }

  protected closeRetiredCheckpointConnection(): ReturnType<CheckpointSqliteDatabase['retiredCheckpointState']> {
    const state = this.retiredCheckpointState();
    super.close();
    return state;
  }

  private finishWriteAttempt(writes: boolean, changesBefore: number | undefined, completed: boolean, failedWritePersisted = false): void {
    if (!writes) return;
    if (completed) {
      this.recordWrite();
      this.assertTransactionHealthy();
    } else {
      this.observeTransactionState();
      if (failedWritePersisted || this.changedRowsSince(changesBefore)) this.recordWrite();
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

  protected assertWriteAllowed(): void {
    this.assertTransactionHealthy();
    if (this.asyncTransactionBarrierCount !== 0) throw new Error('SQLITE_ASYNC_TRANSACTION_UNSUPPORTED');
    if (this.checkpointFailure !== undefined) throw new Error('SQLITE_CHECKPOINT_RECOVERY_REQUIRED', { cause: this.checkpointFailure.error });
    if (this.writeAheadLogEnabled && this.checkpointLifecycle !== 'OPEN') {
      throw new Error('SQLITE_WRITE_DURING_CHECKPOINT_DRAIN');
    }
  }

  private assertTransactionEntryAllowed(): void {
    this.assertTransactionHealthy();
    if (this.asyncTransactionBarrierCount !== 0) throw new Error('SQLITE_ASYNC_TRANSACTION_UNSUPPORTED');
  }

  protected assertNoTransactionBarrier(): void {
    if (this.activeWriteIterators !== 0) throw new Error('SQLITE_CHECKPOINT_DURING_MUTATING_ITERATOR');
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
    const now = performance.now();
    this.checkpointPublication.register(generation, now);
    // A write extends quiet time without advancing the first-pending deadline.
    // An already earlier wake will recheck both bounds. A later interval wake
    // must still notice a possible physical-WAL emergency after quiet time.
    if (this.checkpointDelayDueAtMonotonicMs === undefined || this.checkpointDelayDueAtMonotonicMs > now + SQLITE_CHECKPOINT_QUIET_MS) {
      this.checkpointDelayWake?.();
    }
    this.ensureCheckpointPublication();
  }

  private async runCheckpointBurst(): Promise<void> {
    const generation = await this.takeCheckpointPublicationWhenDue();
    this.checkpointBurstGeneration = generation;
    const burst = new CheckpointBurst(generation);
    const mode = this.checkpointLifecycle === 'DRAINING' ? 'TRUNCATE' : 'PASSIVE';
    while (burst.canAttempt) {
      burst.beginAttempt();
      this.checkpointStartedAtMonotonicMs = performance.now();
      try {
        const result = await this.checkpointFile(this.driver.name, mode === 'TRUNCATE' ? 0 : this.pragmaValue<number>('busy_timeout'), mode);
        if (!databaseCheckpointComplete(result, mode)) {
          burst.recordFailure(new Error(`SQLITE_CHECKPOINT_PROCESS_INCOMPLETE:${mode}:${result.busy}:${result.log}:${result.checkpointed}`));
          continue;
        }
        if (mode === 'TRUNCATE') {
          if (this.writeGeneration !== generation) throw new Error('SQLITE_WRITE_DURING_CHECKPOINT_DRAIN');
          this.checkpointTruncatedWriteGeneration = generation;
        }
        if (generation > this.checkpointedWriteGeneration) this.checkpointedWriteGeneration = generation;
        if (this.checkpointForceThroughGeneration !== undefined && this.checkpointedWriteGeneration >= this.checkpointForceThroughGeneration) {
          this.checkpointForceThroughGeneration = undefined;
        }
        this.notifyCheckpointProgress();
        return;
      } catch (error) {
        if (error instanceof DatabaseChildUnreapedError) throw error;
        burst.recordFailure(error);
      }
    }
    throw burst.exhaustedFailure();
  }

  private async takeCheckpointPublicationWhenDue(): Promise<bigint> {
    for (;;) {
      const now = performance.now();
      const physicalWalBytes = databaseWalBytes(this.driver.name);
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
          if (this.checkpointDelayWake === finish) {
            this.checkpointDelayWake = undefined;
            this.checkpointDelayDueAtMonotonicMs = undefined;
          }
          resolve();
        };
        this.checkpointDelayDueAtMonotonicMs = now + Math.ceil(delayMs);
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
        if (failure instanceof DatabaseChildUnreapedError) {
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
