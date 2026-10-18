import type { SqliteDatabase, SqliteValue } from '../src/adapters/sqlite/database.js';

/** Count only BLOBs crossing the actual Core SQLite boundary, not estimated disk I/O. */
export function observeContentReads(db: Pick<SqliteDatabase, 'get' | 'all'>) {
  let calls = 0,
    bytes = 0;
  const count = (value: unknown): number =>
    Buffer.isBuffer(value)
      ? value.byteLength
      : Array.isArray(value)
        ? value.reduce((sum, item) => sum + count(item), 0)
        : value !== null && typeof value === 'object'
          ? Object.values(value).reduce<number>((sum, item) => sum + count(item), 0)
          : 0;
  const get = db.get.bind(db),
    all = db.all.bind(db);
  const observe = (sql: string, value: unknown) => {
    if (/\bse_content_objects\b/.test(sql)) {
      calls++;
      bytes += count(value);
    }
  };
  const ownGet = Object.getOwnPropertyDescriptor(db, 'get');
  const ownAll = Object.getOwnPropertyDescriptor(db, 'all');
  const observedGet = <T>(sql: string, ...parameters: SqliteValue[]): T | undefined => {
    const value = get<T>(sql, ...parameters);
    observe(sql, value);
    return value;
  };
  const observedAll = <T>(sql: string, ...parameters: SqliteValue[]): T[] => {
    const value = all<T>(sql, ...parameters);
    observe(sql, value);
    return value;
  };
  Object.defineProperty(db, 'get', { configurable: true, writable: true, value: observedGet });
  Object.defineProperty(db, 'all', { configurable: true, writable: true, value: observedAll });
  return {
    reset() {
      calls = 0;
      bytes = 0;
    },
    read() {
      return { contentSqlCalls: calls, returnedBlobBytes: bytes };
    },
    close() {
      if (ownGet) Object.defineProperty(db, 'get', ownGet);
      else Reflect.deleteProperty(db, 'get');
      if (ownAll) Object.defineProperty(db, 'all', ownAll);
      else Reflect.deleteProperty(db, 'all');
    },
  };
}
