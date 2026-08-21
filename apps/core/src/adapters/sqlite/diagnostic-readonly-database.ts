import Database from 'better-sqlite3';

export interface DiagnosticReadonlyDatabase {
  get<T>(sql: string): T | undefined;
  all<T>(sql: string): T[];
  close(): void;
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
      close: (): void => {
        driver.close();
      },
    });
  } catch (error) {
    driver.close();
    throw error;
  }
}
