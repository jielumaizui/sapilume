import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import type { BeforeDatabaseChildOpen } from './database-child-process-contract.js';

export type SqliteValue = string | number | bigint | Buffer | null;

export interface GroupedTuplePage {
  readonly rowCount: number;
  readonly lastKey: string | null;
  readonly selectedCount: number;
  readonly members: string;
  readonly counts: Readonly<Record<string, number>>;
  readonly prefixes: readonly [string, string, string, string];
  readonly prefixCounts: readonly [number, number, number, number];
}

// Bound the synchronous native copy between event-loop yields.
const BACKUP_COPY_BATCH_BYTES = 4 * 1024 * 1024;
const WRITER_PAGE_CACHE_KIB = 64 * 1024;
const WAL_AUTOCHECKPOINT_PAGES = 3_072;
const PREPARED_STATEMENT_CACHE_LIMIT = 512;
const SQLITE_VEC_VERSION = 'v0.1.9';

function loadVectorExtension(driver: Database.Database): void {
  sqliteVec.load(driver);
  const loaded = driver.prepare('SELECT vec_version() AS version').get() as {
    version?: unknown;
  };
  if (loaded.version !== SQLITE_VEC_VERSION) {
    throw new Error('SQLITE_VEC_VERSION_MISMATCH');
  }
}

export function initializeSqliteWriterDriver(driver: Database.Database, busyTimeoutMs: number): void {
  driver.pragma('foreign_keys = ON');
  driver.pragma(`busy_timeout = ${Math.trunc(busyTimeoutMs)}`);
  // The one Core writer alternates bounded FTS and read-model transactions.
  // SQLite's tiny default page cache repeatedly evicts those two working
  // sets; keep a fixed memory-bounded cache instead of moving the work into
  // another connection or weakening the maintenance responsiveness gates.
  driver.pragma(`cache_size = -${WRITER_PAGE_CACHE_KIB}`);
  // Keep temporary work used by bounded owner transactions off the filesystem.
  driver.pragma('temp_store = MEMORY');
  if (driver.pragma('temp_store', { simple: true }) !== 2) {
    throw new Error('SQLITE_TEMP_STORE_POLICY_REJECTED');
  }
}

export function backupPageBatch(pageSizeBytes: number, copyBatchBytes: number): number {
  if (!Number.isSafeInteger(pageSizeBytes) || pageSizeBytes <= 0 || !Number.isSafeInteger(copyBatchBytes) || copyBatchBytes <= 0) {
    throw new Error('SQLITE_PAGE_SIZE_INVALID');
  }
  return Math.max(1, Math.min(0x7fffffff, Math.floor(copyBatchBytes / pageSizeBytes)));
}

export interface TransientScratchDatabaseInput {
  readonly filePath: string;
  readonly busyTimeoutMs: number;
  readonly maximumBytes: number;
}

export function validateTransientScratchDatabaseInput(input: TransientScratchDatabaseInput): void {
  if (
    !Number.isSafeInteger(input.busyTimeoutMs) ||
    input.busyTimeoutMs < 0 ||
    !Number.isSafeInteger(input.maximumBytes) ||
    input.maximumBytes < 4 * 1024 ||
    input.maximumBytes % (4 * 1024) !== 0
  )
    throw new Error('SQLITE_TRANSIENT_SCRATCH_LIMIT_INVALID');
}

export function initializeTransientScratchDatabaseDriver(driver: Database.Database, input: TransientScratchDatabaseInput): void {
  if (driver.pragma('page_count', { simple: true }) !== 0) {
    throw new Error('SQLITE_TRANSIENT_SCRATCH_NOT_EMPTY');
  }
  driver.pragma('foreign_keys = ON');
  driver.pragma(`busy_timeout = ${input.busyTimeoutMs}`);
  driver.pragma('journal_mode = MEMORY');
  driver.pragma('temp_store = MEMORY');
  driver.pragma('cache_size = -8192');
  // The caller reserves an empty operation file. Fix the page geometry and
  // hard cap before it can receive any derived relationship data.
  driver.pragma('page_size = 4096');
  driver.pragma(`max_page_count = ${input.maximumBytes / (4 * 1024)}`);
}

export interface SqliteRunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

/** Shared snapshot operation shape; host-specific resource observation remains optional. */
export interface SqliteSnapshotBackupPort {
  backup(
    filePath: string,
    onProgress?: (progress: { totalPages: number; remainingPages: number }) => void,
    onResourceUsage?: (residentBytes: number) => void,
    beforeDatabaseOpen?: BeforeDatabaseChildOpen,
  ): Promise<void>;
}

/**
 * Adapter-private wrapper. It deliberately does not expose better-sqlite3
 * types or prepared statements; SQLite repositories keep SQL and driver
 * mechanics on this side of the seam.
 */
export class SqliteDatabase {
  private readonly statements = new Map<string, Database.Statement<SqliteValue[], unknown>>();
  private vectorExtensionLoaded = false;

  private readonly invokeTransaction: Database.Transaction<<T>(operation: () => T) => T>;

  constructor(protected readonly driver: Database.Database) {
    this.invokeTransaction = driver.transaction(<T>(operation: () => T): T => operation());
  }

  get isOpen(): boolean {
    return this.driver.open;
  }

  get inTransaction(): boolean {
    return this.driver.inTransaction;
  }

  /** Native scoring is needed only by the exact eligible vector query consumer. */
  initializeVectorSearch(): void {
    if (this.vectorExtensionLoaded) return;
    loadVectorExtension(this.driver);
    this.vectorExtensionLoaded = true;
  }

  exec(sql: string): void {
    // exec owns schema/DDL batches as well as data scripts. Never let a
    // previously compiled query plan survive an index/table mutation and turn
    // an invariant probe into a stale-plan false green.
    this.statements.clear();
    this.driver.exec(sql);
  }

  run(sql: string, ...parameters: SqliteValue[]): SqliteRunResult {
    const result = this.statement(sql).run(...parameters);
    return { changes: result.changes, lastInsertRowid: result.lastInsertRowid };
  }

  /** Prepares once for a bounded owner-local bulk insert/update inside a caller transaction. */
  runMany(sql: string, rows: readonly (readonly SqliteValue[])[]): number {
    const statement = this.statement(sql);
    let changes = 0;
    for (const row of rows) changes += statement.run(...row).changes;
    return changes;
  }

  get<T>(sql: string, ...parameters: SqliteValue[]): T | undefined {
    return this.statement(sql).get(...parameters) as T | undefined;
  }

  /** Reduces at most 1024 ordered key/classification/JSON-tuple rows.
   * TEXT preserves the group; INTEGER 0..3 selects that prefix and normalizes to selectedGroup.
   * Each prefix is an unchanged tuple subsequence, bounded by that bucket's remaining capacity. */
  groupedTuplePage(sql: string, selectedGroup: string, prefixCaps: readonly [number, number, number, number], ...parameters: SqliteValue[]): GroupedTuplePage {
    const statement = this.statement(sql) as Database.Statement<SqliteValue[], unknown> & {
      getGroupedTuplePage(...parameters: (SqliteValue | Float64Array)[]): GroupedTuplePage;
    };
    return statement.getGroupedTuplePage(...parameters, selectedGroup, new Float64Array(prefixCaps));
  }

  /**
   * Full BLOB read into an independent Node Buffer. The final SQL columns are
   * rowid AS <blob column> and CASE WHEN typeof(blob)='blob' THEN NULL ELSE blob END.
   * The native driver keeps this metadata row's snapshot until the full read ends;
   * the scalar projection preserves SQLite types for malformed stored values.
   */
  getFullBlob<T>(sql: string, ...parameters: SqliteValue[]): T | undefined {
    const statement = this.statement(sql) as Database.Statement<SqliteValue[], unknown> & {
      getFullBlob(...values: SqliteValue[]): unknown;
    };
    return statement.getFullBlob(...parameters) as T | undefined;
  }

  /** Read the complete BLOB; expose only the requested byte spans to JS. */
  getFullBlobRanges<T>(sql: string, ranges: readonly number[], ...parameters: SqliteValue[]): T | undefined {
    const statement = this.statement(sql) as unknown as {
      getFullBlobRanges(...values: (SqliteValue | Float64Array)[]): unknown;
    };
    return statement.getFullBlobRanges(...parameters, new Float64Array(ranges)) as T | undefined;
  }

  all<T>(sql: string, ...parameters: SqliteValue[]): T[] {
    return this.statement(sql).all(...parameters) as T[];
  }

  iterate<T>(sql: string, ...parameters: SqliteValue[]): IterableIterator<T> {
    return this.iteratorStatement(sql).iterate(...parameters) as IterableIterator<T>;
  }

  transaction<T>(operation: () => T): T {
    return this.invokeTransaction(operation) as T;
  }

  pragmaValue<T>(source: string): T {
    return this.driver.pragma(source, { simple: true }) as T;
  }

  /** Schema-rebuild migrations only; verifies the connection accepted the out-of-transaction change. */
  setForeignKeyEnforcement(enabled: boolean): void {
    this.driver.pragma(`foreign_keys = ${enabled ? 'ON' : 'OFF'}`);
    if (this.driver.pragma('foreign_keys', { simple: true }) !== (enabled ? 1 : 0)) {
      throw new Error('SQLITE_FOREIGN_KEY_MODE_CHANGE_REJECTED');
    }
  }

  /** Called only after the schema-family probe has accepted the database. */
  enableWriteAheadLog(): void {
    const journalMode = this.driver.pragma('journal_mode = WAL', { simple: true });
    this.driver.pragma('synchronous = FULL');
    this.driver.pragma(`wal_autocheckpoint = ${WAL_AUTOCHECKPOINT_PAGES}`);
    if (
      journalMode !== 'wal' ||
      this.driver.pragma('synchronous', { simple: true }) !== 2 ||
      this.driver.pragma('wal_autocheckpoint', { simple: true }) !== WAL_AUTOCHECKPOINT_PAGES
    ) {
      throw new Error('SQLITE_WAL_POLICY_REJECTED');
    }
  }

  /** Clears startup or lifecycle WAL work before the next admitted owner action. */
  checkpointWriteAheadLog(): void {
    const result = this.driver.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
    if (result[0]?.busy !== 0) throw new Error('SQLITE_CHECKPOINT_BUSY');
  }

  /** Seals a closed-generation candidate as one self-contained database file. */
  disableWriteAheadLog(): void {
    this.checkpointWriteAheadLog();
    if (this.driver.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') {
      throw new Error('SQLITE_DELETE_JOURNAL_MODE_REJECTED');
    }
  }

  async backup(
    filePath: string,
    onProgress?: (progress: { totalPages: number; remainingPages: number }) => void,
    _onResourceUsage?: (residentBytes: number) => void,
    _beforeDatabaseOpen?: BeforeDatabaseChildOpen,
  ): Promise<void> {
    const pagesPerStep = backupPageBatch(this.pragmaValue<number>('page_size'), BACKUP_COPY_BATCH_BYTES);
    await this.driver.backup(
      filePath,
      onProgress === undefined
        ? undefined
        : {
            progress: (progress) => {
              onProgress(progress);
              // better-sqlite3 interprets this return value as the number of pages
              // copied by its next sqlite3_backup_step(), not as a delay or status.
              return pagesPerStep;
            },
          },
    );
  }

  close(): void {
    this.driver.close();
    this.statements.clear();
  }

  /**
   * better-sqlite3 releases one-off native statements only when their JS
   * wrappers are collected. A large owner transaction can therefore retain
   * gigabytes while repeatedly preparing the same handful of repository SQL
   * strings. Keep one bounded LRU at the adapter that owns preparation.
   * Iterators deliberately stay outside it because a caller may keep an
   * iterator busy while another query runs.
   */
  protected statement(sql: string): Database.Statement<SqliteValue[], unknown> {
    const cached = this.statements.get(sql);
    if (cached !== undefined) {
      this.statements.delete(sql);
      this.statements.set(sql, cached);
      return cached;
    }
    const statement = this.driver.prepare<SqliteValue[], unknown>(sql);
    if (this.statements.size === PREPARED_STATEMENT_CACHE_LIMIT) {
      const oldest = this.statements.keys().next().value;
      if (oldest !== undefined) this.statements.delete(oldest);
    }
    this.statements.set(sql, statement);
    return statement;
  }

  /** One-off iterator preparation remains outside the bounded reusable-statement cache. */
  protected iteratorStatement(sql: string): Database.Statement<SqliteValue[], unknown> {
    return this.driver.prepare<SqliteValue[], unknown>(sql);
  }
}

/**
 * Private SQLite Adapter: the only place the better-sqlite3 driver is
 * touched. Core is the single writer; modules never see driver types.
 */
export function openDatabase(filePath: string, busyTimeoutMs: number): SqliteDatabase {
  mkdirSync(dirname(filePath), { recursive: true });
  const driver = new Database(filePath);
  try {
    initializeSqliteWriterDriver(driver, busyTimeoutMs);
    return new SqliteDatabase(driver);
  } catch (error) {
    driver.close();
    throw error;
  }
}

/**
 * Opens an already-reserved owner-only scratch file for a transient operation
 * index. It intentionally has no migrations, vector extension, WAL sidecars
 * or product-schema ownership; callers must close it before scratch cleanup.
 */
export function openTransientScratchDatabase(input: TransientScratchDatabaseInput): SqliteDatabase {
  validateTransientScratchDatabaseInput(input);
  const driver = new Database(input.filePath, { fileMustExist: true });
  try {
    initializeTransientScratchDatabaseDriver(driver, input);
    return new SqliteDatabase(driver);
  } catch (error) {
    driver.close();
    throw error;
  }
}
