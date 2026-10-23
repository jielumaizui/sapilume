import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { SqliteDatabase } from './database.js';

const databases: SqliteDatabase[] = [];
const directories: string[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) if (db.isOpen) db.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const sql = `SELECT sha256, rowid AS payload,
  CASE WHEN typeof(payload) = 'blob' THEN NULL ELSE payload END AS scalar
  FROM contents WHERE id = ? AND payload IS NOT NULL`;
type Row = { sha256: string; payload: Buffer };
function database(file = ':memory:') {
  const db = new SqliteDatabase(new Database(file));
  databases.push(db);
  return db;
}
function seed() {
  const db = database();
  db.exec('CREATE TABLE contents(id TEXT PRIMARY KEY, sha256 TEXT, payload BLOB)');
  return db;
}

it('reads every byte into independent buffers, preserving empty, NULL, missing and scalar values', () => {
  const db = seed();
  const values = [Buffer.alloc(0), Buffer.from('汉字😀\0'), Buffer.from([0, 255, 128]), Buffer.alloc(4 * 1024 * 1024, 37), null, 'text\0😀', 42, 1.25];
  for (const [index, value] of values.entries()) {
    const id = String(index);
    db.run('INSERT INTO contents VALUES(?,?,?)', id, id, value);
    const old = db.get<Row>('SELECT sha256,payload FROM contents WHERE id=? AND payload IS NOT NULL', id);
    const row = db.getFullBlob<Row>(sql, id);
    if (Buffer.isBuffer(old?.payload)) {
      expect(row?.sha256).toBe(old.sha256);
      expect(row?.payload.equals(old.payload)).toBe(true);
    } else expect(row).toEqual(old);
    if (Buffer.isBuffer(row?.payload) && row.payload.length) {
      row.payload[0] = row.payload[0]! ^ 255;
      expect(db.getFullBlob<Row>(sql, id)!.payload.equals(old!.payload)).toBe(true);
    }
  }
  expect(db.getFullBlob(sql, 'absent')).toBeUndefined();
  expect(db.inTransaction).toBe(false);
});

it('keeps normal ArrayBuffer transfer and post-close ownership', () => {
  const db = seed();
  const expected = Buffer.alloc(4 * 1024 * 1024, 53);
  db.run('INSERT INTO contents VALUES(?,?,?)', 'x', 'hash', expected);
  const held = db.getFullBlob<Row>(sql, 'x')!.payload;
  const source = db.getFullBlob<Row>(sql, 'x')!.payload;
  const backing = source.buffer;
  if (!(backing instanceof ArrayBuffer)) throw new Error('Expected an independently owned ArrayBuffer');
  const moved = structuredClone(source, { transfer: [backing] });
  expect(source.length).toBe(0);
  expect(Buffer.from(moved).equals(expected)).toBe(true);
  db.close();
  expect(held.equals(expected)).toBe(true);
});

it('preserves pinned snapshots, own writes, rollback, new-read freshness and deletion', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-full-blob-'));
  directories.push(directory);
  const file = join(directory, 'test.db');
  const reader = database(file);
  reader.exec('PRAGMA journal_mode=WAL; CREATE TABLE contents(id TEXT PRIMARY KEY,sha256 TEXT,payload BLOB)');
  reader.run('INSERT INTO contents VALUES(?,?,?)', 'x', 'old', Buffer.from('old'));
  const writer = database(file);
  reader.exec('BEGIN');
  expect(reader.getFullBlob<Row>(sql, 'x')!.payload.toString()).toBe('old');
  writer.run('UPDATE contents SET sha256=?,payload=? WHERE id=?', 'new', Buffer.from('new'), 'x');
  expect(reader.getFullBlob<Row>(sql, 'x')!.payload.toString()).toBe('old');
  reader.exec('COMMIT');
  expect(reader.getFullBlob<Row>(sql, 'x')!.payload.toString()).toBe('new');
  reader.exec('BEGIN');
  reader.run('UPDATE contents SET payload=? WHERE id=?', Buffer.from('rollback'), 'x');
  expect(reader.getFullBlob<Row>(sql, 'x')!.payload.toString()).toBe('rollback');
  reader.exec('ROLLBACK');
  expect(reader.getFullBlob<Row>(sql, 'x')!.payload.toString()).toBe('new');
  writer.run('DELETE FROM contents WHERE id=?', 'x');
  expect(reader.getFullBlob(sql, 'x')).toBeUndefined();
  expect(reader.inTransaction).toBe(false);
});

it('rejects mutating or malformed projections before mutation and releases failed calls', () => {
  const db = seed();
  db.run('INSERT INTO contents VALUES(?,?,?)', 'x', 'h', Buffer.from('original'));
  expect(() => db.getFullBlob("UPDATE contents SET payload=x'00' RETURNING rowid AS payload,NULL")).toThrow('readonly flat metadata projection');
  expect(db.getFullBlob<Row>(sql, 'x')!.payload.toString()).toBe('original');
  expect(() => db.getFullBlob('SELECT 1')).toThrow('readonly flat metadata projection');
  expect(() => db.getFullBlob('SELECT 1 AS payload,NULL')).toThrow('table rowid');
  expect(() => db.getFullBlob(sql, 'x', 'extra')).toThrow();
  expect(db.getFullBlob<Row>(sql, 'x')!.payload.toString()).toBe('original');
  expect(db.inTransaction).toBe(false);
  db.close();
  expect(() => db.getFullBlob(sql, 'x')).toThrow('database connection is not open');
});

it('uses the ordinary row own-property contract instead of inherited setters', () => {
  const db = seed();
  db.run('INSERT INTO contents VALUES(?,?,?)', 'x', 'hash', Buffer.from('bytes'));
  const original = Object.getOwnPropertyDescriptor(Object.prototype, 'sha256');
  let calls = 0;
  let ordinary: Row | undefined;
  let full: Row | undefined;
  try {
    Object.defineProperty(Object.prototype, 'sha256', {
      configurable: true,
      set() {
        calls++;
      },
    });
    ordinary = db.get<Row>('SELECT sha256,payload FROM contents WHERE id=?', 'x');
    full = db.getFullBlob<Row>(sql, 'x');
  } finally {
    if (original) Object.defineProperty(Object.prototype, 'sha256', original);
    else Reflect.deleteProperty(Object.prototype, 'sha256');
  }
  expect(calls).toBe(0);
  expect(Object.hasOwn(full!, 'sha256')).toBe(true);
  expect(full).toEqual(ordinary);
});

it('keeps the row factory correct across projection modes, reprepare and wide results', () => {
  const driver = new Database(':memory:');
  const db = new SqliteDatabase(driver);
  databases.push(db);
  db.exec('CREATE TABLE contents(id TEXT PRIMARY KEY, sha256 TEXT, payload BLOB)');
  db.run('INSERT INTO contents VALUES(?,?,?)', 'x', 'hash', Buffer.from('bytes'));
  const statement = driver.prepare(sql);
  const full = statement as typeof statement & { getFullBlob(id: string): Row };
  expect(full.getFullBlob('x')).toEqual({ sha256: 'hash', payload: Buffer.from('bytes') });
  statement.raw(true);
  expect(statement.get('x')).toEqual(['hash', 1, null]);
  statement.raw(false);
  expect(full.getFullBlob('x')).toEqual({ sha256: 'hash', payload: Buffer.from('bytes') });
  expect(statement.get('x')).toEqual({ sha256: 'hash', payload: 1, scalar: null });
  expect(full.getFullBlob('x')).toEqual({ sha256: 'hash', payload: Buffer.from('bytes') });
  db.exec('ALTER TABLE contents ADD COLUMN extra TEXT');
  expect(full.getFullBlob('x')).toEqual({ sha256: 'hash', payload: Buffer.from('bytes') });
  const fields = Array.from({ length: 17 }, (_, index) => `sha256 AS field${index}`).join(',');
  const wide = db.getFullBlob<Record<string, unknown>>(
    `SELECT ${fields},rowid AS payload,CASE WHEN typeof(payload)='blob' THEN NULL ELSE payload END AS scalar FROM contents WHERE id=?`,
    'x',
  );
  expect(wide).toEqual({ ...Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`field${index}`, 'hash'])), payload: Buffer.from('bytes') });
});
