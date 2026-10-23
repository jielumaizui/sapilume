import type { SqliteDatabase, SqliteValue } from '../src/adapters/sqlite/database.js';

/** Count only BLOBs crossing the actual Core SQLite boundary, not estimated disk I/O. */
export function observeContentReads(
  db: Pick<SqliteDatabase, 'get' | 'all'> & {
    getFullBlob?: <T>(sql: string, ...parameters: SqliteValue[]) => T | undefined;
    getFullBlobRanges?: <T>(sql: string, ranges: readonly number[], ...parameters: SqliteValue[]) => T | undefined;
  },
) {
  let calls = 0,
    bytes = 0,
    fullBytes = 0;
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
      const returned = count(value);
      bytes += returned;
      fullBytes += returned;
    }
  };
  const projected = db.getFullBlobRanges?.bind(db);
  const ownProjected = Object.getOwnPropertyDescriptor(db, 'getFullBlobRanges');
  if (projected) {
    Object.defineProperty(db, 'getFullBlobRanges', {
      configurable: true,
      writable: true,
      value: <T>(sql: string, ranges: readonly number[], ...parameters: SqliteValue[]): T | undefined => {
        const value = projected<T>(sql, ranges, ...parameters);
        if (/\bse_content_objects\b/.test(sql)) {
          calls++;
          bytes += count(value);
          const payload = (value as { payload?: { readBytes?: unknown; quotes?: unknown } } | undefined)?.payload;
          if (payload !== undefined && Array.isArray(payload.quotes)) {
            if (!Number.isSafeInteger(payload.readBytes) || Number(payload.readBytes) < 0) throw new Error('Invalid complete BLOB extent');
            fullBytes += Number(payload.readBytes);
          }
        }
        return value;
      },
    });
  }
  const fullBlob = db.getFullBlob?.bind(db);
  const ownFullBlob = Object.getOwnPropertyDescriptor(db, 'getFullBlob');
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
  if (fullBlob) {
    const observedFullBlob = <T>(sql: string, ...parameters: SqliteValue[]): T | undefined => {
      const value = fullBlob<T>(sql, ...parameters);
      observe(sql, value);
      return value;
    };
    Object.defineProperty(db, 'getFullBlob', { configurable: true, writable: true, value: observedFullBlob });
  }
  Object.defineProperty(db, 'get', { configurable: true, writable: true, value: observedGet });
  Object.defineProperty(db, 'all', { configurable: true, writable: true, value: observedAll });
  return {
    reset() {
      calls = 0;
      bytes = 0;
      fullBytes = 0;
    },
    read() {
      return { contentSqlCalls: calls, returnedBlobBytes: bytes, fullContentReadBytes: fullBytes };
    },
    close() {
      if (projected) {
        if (ownProjected) Object.defineProperty(db, 'getFullBlobRanges', ownProjected);
        else Reflect.deleteProperty(db, 'getFullBlobRanges');
      }
      if (fullBlob) {
        if (ownFullBlob) Object.defineProperty(db, 'getFullBlob', ownFullBlob);
        else Reflect.deleteProperty(db, 'getFullBlob');
      }
      if (ownGet) Object.defineProperty(db, 'get', ownGet);
      else Reflect.deleteProperty(db, 'get');
      if (ownAll) Object.defineProperty(db, 'all', ownAll);
      else Reflect.deleteProperty(db, 'all');
    },
  };
}
