import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { initializeSqliteWriterDriver, SqliteDatabase, type SqliteValue } from '../src/adapters/sqlite/database.js';
import { observeContentReads } from './core-chain-content-reads.js';

const databases: SqliteDatabase[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) if (db.isOpen) db.close();
});

function database() {
  const driver = new Database(':memory:');
  initializeSqliteWriterDriver(driver, 5000);
  const db = new SqliteDatabase(driver);
  databases.push(db);
  db.exec('CREATE TABLE se_content_objects(id INTEGER PRIMARY KEY,payload BLOB)');
  db.run('INSERT INTO se_content_objects VALUES(1,?),(2,?),(3,NULL)', Buffer.alloc(4096, 0x6a), Buffer.alloc(0));
  return db;
}

it('preserves real SQLite full, empty, NULL, missing and independent BLOB values and counts', () => {
  const db = database();
  const observer = observeContentReads(db);
  try {
    const row = db.get<{ payload: Buffer }>('SELECT payload FROM se_content_objects WHERE id=?', 1)!;
    expect(row.payload).toEqual(Buffer.alloc(4096, 0x6a));
    expect(db.get('SELECT payload FROM se_content_objects WHERE id=?', 2)).toEqual({ payload: Buffer.alloc(0) });
    expect(db.get('SELECT payload FROM se_content_objects WHERE id=?', 3)).toEqual({ payload: null });
    expect(db.get('SELECT payload FROM se_content_objects WHERE id=?', 999)).toBeUndefined();
    row.payload[0] = 0;
    expect(db.all('SELECT payload FROM se_content_objects ORDER BY id')).toEqual([
      { payload: Buffer.alloc(4096, 0x6a) },
      { payload: Buffer.alloc(0) },
      { payload: null },
    ]);
    db.get('SELECT zeroblob(16) AS unrelated');
    expect(observer.read()).toEqual({ contentSqlCalls: 5, returnedBlobBytes: 8192, fullContentReadBytes: 8192 });
    observer.reset();
    expect(observer.read()).toEqual({ contentSqlCalls: 0, returnedBlobBytes: 0, fullContentReadBytes: 0 });
  } finally {
    observer.close();
  }
});

it.each([false, true])('preserves object identity, nested counts and method descriptors (own=%s)', (own) => {
  const db = database();
  const get = db.get;
  const all = db.all;
  let returned: unknown;
  if (own) {
    Object.defineProperty(db, 'get', {
      configurable: true,
      enumerable: true,
      writable: true,
      value(sql: string, ...args: SqliteValue[]) {
        returned = { nested: [get.call(db, sql, ...args), { empty: Buffer.alloc(0), nil: null }] };
        return returned;
      },
    });
    Object.defineProperty(db, 'all', { configurable: true, enumerable: true, writable: true, value: all });
  }
  const before = ['get', 'all'].map((name) => Object.getOwnPropertyDescriptor(db, name));
  const observer = observeContentReads(db);
  try {
    const result = db.get('SELECT payload FROM se_content_objects WHERE id=1');
    if (own) expect(result).toBe(returned);
    expect(observer.read()).toEqual({ contentSqlCalls: 1, returnedBlobBytes: 4096, fullContentReadBytes: 4096 });
  } finally {
    observer.close();
  }
  expect(['get', 'all'].map((name) => Object.getOwnPropertyDescriptor(db, name))).toEqual(before);
  if (!own) expect(db.get).toBe(get);
  expect(db.all).toBe(all);
  observer.close();
  expect(['get', 'all'].map((name) => Object.getOwnPropertyDescriptor(db, name))).toEqual(before);
});

it('preserves SQLite errors and recovery without counting failed calls', () => {
  const db = database();
  const capture = (operation: () => unknown) => {
    try {
      operation();
    } catch (error) {
      const value = error as Error & { code?: string };
      return { name: value.name, code: value.code, message: value.message };
    }
    throw new Error('Expected SQLite failure');
  };
  const badGet = () => db.get('SELECT missing FROM se_content_objects');
  const badAll = () => db.all('SELECT payload FROM se_content_objects WHERE id=?', 1, 2);
  const errors = [capture(badGet), capture(badAll)];
  const observer = observeContentReads(db);
  try {
    expect([capture(badGet), capture(badAll)]).toEqual(errors);
    expect(observer.read()).toEqual({ contentSqlCalls: 0, returnedBlobBytes: 0, fullContentReadBytes: 0 });
    expect(db.all('SELECT payload FROM se_content_objects WHERE id=3')).toEqual([{ payload: null }]);
    db.close();
    const observedErrors = [capture(badGet), capture(badAll)];
    expect(observer.read()).toEqual({ contentSqlCalls: 1, returnedBlobBytes: 0, fullContentReadBytes: 0 });
    observer.close();
    expect([capture(badGet), capture(badAll)]).toEqual(observedErrors);
  } finally {
    observer.close();
  }
});

it('does not keep real returned BLOBs alive while the observer remains active', () => {
  // GC is confined to this child contract test; timed Core segments never force GC.
  const source = `
    import assert from 'node:assert/strict';
    import { setImmediate } from 'node:timers/promises';
    import Database from 'better-sqlite3';
    import { SqliteDatabase } from ${JSON.stringify(new URL('../dist/adapters/sqlite/database.js', import.meta.url).href)};
    import { observeContentReads } from ${JSON.stringify(new URL('./core-chain-content-reads.ts', import.meta.url).href)};
    const db = new SqliteDatabase(new Database(':memory:'));
    db.exec('CREATE TABLE se_content_objects(payload BLOB); INSERT INTO se_content_objects VALUES(zeroblob(4194304))');
    const observer = observeContentReads(db);
    let held = [db.get('SELECT payload FROM se_content_objects'), ...db.all('SELECT payload FROM se_content_objects')];
    const weak = held.map(row => new WeakRef(row.payload));
    for (let i = 0; i < 3; i++) { await setImmediate(); globalThis.gc(); }
    assert(weak.every(ref => ref.deref() !== undefined), 'positive retention control');
    held = undefined;
    for (let i = 0; i < 3; i++) { await setImmediate(); globalThis.gc(); }
    assert(weak.every(ref => ref.deref() === undefined), 'observer retained returned BLOBs');
    assert.deepEqual(observer.read(), { contentSqlCalls: 2, returnedBlobBytes: 8388608, fullContentReadBytes: 8388608 });
    observer.close(); db.close();
  `;
  const result = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', source], {
    cwd: new URL('../', import.meta.url),
    encoding: 'utf8',
    timeout: 30_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
});

it('counts a full-BLOB entry exactly once and restores its descriptor and errors', () => {
  const db = database();
  const originalGet = db.get.bind(db);
  const read = <T>(sql: string, ...parameters: SqliteValue[]): T | undefined => originalGet<T>(sql, ...parameters);
  // Both baseline and candidate exercise the observer's new boundary. This
  // bound original method bypasses the observed get, as the native entry does.
  Object.defineProperty(db, 'getFullBlob', { configurable: true, enumerable: true, writable: true, value: read });
  const full = db as typeof db & { getFullBlob: typeof read };
  const descriptor = Object.getOwnPropertyDescriptor(db, 'getFullBlob');
  const observer = observeContentReads(full);
  try {
    expect(full.getFullBlob('SELECT payload FROM se_content_objects WHERE id=1')).toEqual({ payload: Buffer.alloc(4096, 0x6a) });
    expect(observer.read()).toEqual({ contentSqlCalls: 1, returnedBlobBytes: 4096, fullContentReadBytes: 4096 });
    expect(() => full.getFullBlob('SELECT missing FROM se_content_objects')).toThrow();
    expect(observer.read()).toEqual({ contentSqlCalls: 1, returnedBlobBytes: 4096, fullContentReadBytes: 4096 });
    observer.reset();
    expect(full.getFullBlob('SELECT payload FROM se_content_objects WHERE id=999')).toBeUndefined();
    expect(observer.read()).toEqual({ contentSqlCalls: 1, returnedBlobBytes: 0, fullContentReadBytes: 0 });
  } finally {
    observer.close();
  }
  expect(Object.getOwnPropertyDescriptor(db, 'getFullBlob')).toEqual(descriptor);
  expect(full.getFullBlob).toBe(read);
});

it('counts complete native extent separately from exported quotes and does not retain the result', () => {
  const payload = { readBytes: 4 * 1048576, quotes: [Buffer.alloc(512)] };
  const db = { get: () => undefined, all: () => [], getFullBlobRanges: () => ({ payload }) };
  const original = db.getFullBlobRanges;
  const observer = observeContentReads(db as never);
  expect(db.getFullBlobRanges()).toEqual({ payload });
  // A real SQL argument is required for classification; call through the wrapper.
  (db.getFullBlobRanges as unknown as (sql: string, ranges: number[]) => unknown)('SELECT payload FROM se_content_objects', [0, 512]);
  expect(observer.read()).toEqual({ contentSqlCalls: 1, returnedBlobBytes: 512, fullContentReadBytes: 4 * 1048576 });
  payload.readBytes = -1;
  expect(() => (db.getFullBlobRanges as unknown as (sql: string, ranges: number[]) => unknown)('SELECT payload FROM se_content_objects', [0, 512])).toThrow(
    'Invalid complete BLOB extent',
  );
  observer.close();
  expect(db.getFullBlobRanges).toBe(original);
});
