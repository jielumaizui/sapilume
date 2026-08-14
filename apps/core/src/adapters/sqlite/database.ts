import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type SqliteValue = string | number | bigint | Buffer | null;

const BACKUP_COPY_BATCH_BYTES = 8 * 1024 * 1024;
const WRITER_PAGE_CACHE_KIB = 64 * 1024;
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

function backupPageBatch(pageSizeBytes: number): number {
  if (!Number.isSafeInteger(pageSizeBytes) || pageSizeBytes <= 0) {
    throw new Error('SQLITE_PAGE_SIZE_INVALID');
  }
  return Math.max(1, Math.min(0x7fffffff, Math.floor(BACKUP_COPY_BATCH_BYTES / pageSizeBytes)));
}

export interface SqliteRunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

/**
 * Adapter-private wrapper. It deliberately does not expose better-sqlite3
 * types or prepared statements; SQLite repositories keep SQL and driver
 * mechanics on this side of the seam.
 */
export class SqliteDatabase {
  constructor(private readonly driver: Database.Database) {}

  get isOpen(): boolean {
    return this.driver.open;
  }

  exec(sql: string): void {
    this.driver.exec(sql);
  }

  run(sql: string, ...parameters: SqliteValue[]): SqliteRunResult {
    const result = this.driver.prepare(sql).run(...parameters);
    return { changes: result.changes, lastInsertRowid: result.lastInsertRowid };
  }

  /** Prepares once for a bounded owner-local bulk insert/update inside a caller transaction. */
  runMany(sql: string, rows: readonly (readonly SqliteValue[])[]): number {
    const statement = this.driver.prepare(sql);
    let changes = 0;
    for (const row of rows) changes += statement.run(...row).changes;
    return changes;
  }

  get<T>(sql: string, ...parameters: SqliteValue[]): T | undefined {
    return this.driver.prepare(sql).get(...parameters) as T | undefined;
  }

  all<T>(sql: string, ...parameters: SqliteValue[]): T[] {
    return this.driver.prepare(sql).all(...parameters) as T[];
  }

  iterate<T>(sql: string, ...parameters: SqliteValue[]): IterableIterator<T> {
    return this.driver.prepare(sql).iterate(...parameters) as IterableIterator<T>;
  }

  transaction<T>(operation: () => T): T {
    return this.driver.transaction(operation)();
  }

  pragmaValue<T>(source: string): T {
    return this.driver.pragma(source, { simple: true }) as T;
  }

  /** Called only after the schema-family probe has accepted the database. */
  enableWriteAheadLog(): void {
    this.driver.pragma('journal_mode = WAL');
  }

  async backup(
    filePath: string,
    onProgress?: (progress: { totalPages: number; remainingPages: number }) => void,
  ): Promise<void> {
    const pagesPerStep = backupPageBatch(this.pragmaValue<number>('page_size'));
    await this.driver.backup(filePath, onProgress === undefined ? undefined : {
      progress: (progress) => {
        onProgress(progress);
        // better-sqlite3 interprets this return value as the number of pages
        // copied by its next sqlite3_backup_step(), not as a delay or status.
        return pagesPerStep;
      },
    });
  }

  close(): void {
    this.driver.close();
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
    driver.pragma('foreign_keys = ON');
    driver.pragma(`busy_timeout = ${Math.trunc(busyTimeoutMs)}`);
    // The one Core writer alternates bounded FTS and read-model transactions.
    // SQLite's tiny default page cache repeatedly evicts those two working
    // sets; keep a fixed memory-bounded cache instead of moving the work into
    // another connection or weakening the maintenance responsiveness gates.
    driver.pragma(`cache_size = -${WRITER_PAGE_CACHE_KIB}`);
    loadVectorExtension(driver);
    return new SqliteDatabase(driver);
  } catch (error) {
    driver.close();
    throw error;
  }
}

/** Context child-process connection: existing file, read-only and query-only. */
export function openReadonlyDatabase(filePath: string, busyTimeoutMs: number): SqliteDatabase {
  const driver = new Database(filePath, { readonly: true, fileMustExist: true });
  try {
    loadVectorExtension(driver);
    driver.pragma('foreign_keys = ON');
    driver.pragma('query_only = ON');
    driver.pragma(`busy_timeout = ${Math.trunc(busyTimeoutMs)}`);
    return new SqliteDatabase(driver);
  } catch (error) {
    driver.close();
    throw error;
  }
}
