import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type SqliteValue = string | number | bigint | Buffer | null;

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

  get<T>(sql: string, ...parameters: SqliteValue[]): T | undefined {
    return this.driver.prepare(sql).get(...parameters) as T | undefined;
  }

  all<T>(sql: string, ...parameters: SqliteValue[]): T[] {
    return this.driver.prepare(sql).all(...parameters) as T[];
  }

  transaction<T>(operation: () => T): T {
    return this.driver.transaction(operation)();
  }

  pragmaValue<T>(source: string): T {
    return this.driver.pragma(source, { simple: true }) as T;
  }

  async backup(filePath: string): Promise<void> {
    await this.driver.backup(filePath);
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
    driver.pragma('journal_mode = WAL');
    driver.pragma('foreign_keys = ON');
    driver.pragma(`busy_timeout = ${Math.trunc(busyTimeoutMs)}`);
    return new SqliteDatabase(driver);
  } catch (error) {
    driver.close();
    throw error;
  }
}
