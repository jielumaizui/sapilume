import Database from 'better-sqlite3';

export interface DiagnosticReadonlyDatabase {
  get<T>(sql: string): T | undefined;
  all<T>(sql: string): T[];
  foreignKeyViolationRows(maximumRows: number): ReadonlyArray<Record<string, unknown>>;
  close(): void;
}

function boundedForeignKeyViolationRows(driver: Database.Database, maximumRows: number): ReadonlyArray<Record<string, unknown>> {
  if (!Number.isSafeInteger(maximumRows) || maximumRows < 1 || maximumRows > 10_000) {
    throw new Error('DIAGNOSTIC_SQLITE_ROW_LIMIT_INVALID');
  }
  return driver.prepare('SELECT * FROM pragma_foreign_key_check LIMIT ?').all(maximumRows + 1) as Array<Record<string, unknown>>;
}

/** Fixed-check child adapter; deliberately imports no vector or product writer runtime. */
export function openDiagnosticReadonlyDatabase(filePath: string, busyTimeoutMs: number): DiagnosticReadonlyDatabase {
  if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 300_000) {
    throw new Error('DIAGNOSTIC_SQLITE_BUSY_TIMEOUT_INVALID');
  }
  const driver = new Database(filePath, { readonly: true, fileMustExist: true });
  try {
    driver.pragma('foreign_keys = ON');
    driver.pragma('query_only = ON');
    driver.pragma(`busy_timeout = ${busyTimeoutMs}`);
    return Object.freeze({
      get: <T>(sql: string): T | undefined => driver.prepare(sql).get() as T | undefined,
      all: <T>(sql: string): T[] => driver.prepare(sql).all() as T[],
      foreignKeyViolationRows: (maximumRows: number) => boundedForeignKeyViolationRows(driver, maximumRows),
      close: (): void => {
        driver.close();
      },
    });
  } catch (error) {
    driver.close();
    throw error;
  }
}
