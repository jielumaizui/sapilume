import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { SqliteCognitionVectorStore } from './cognition-vector-store.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { openReadonlyDatabase } from './readonly-database.js';

const extension = vi.hoisted(() => ({ mode: 'real' as 'real' | 'missing' | 'wrong-version' }));
vi.mock('sqlite-vec', async (original) => {
  const actual = await original<typeof import('sqlite-vec')>();
  return {
    ...actual,
    load(driver: Database.Database) {
      if (extension.mode === 'missing') throw new Error('SYNTHETIC_VECTOR_IMAGE_UNAVAILABLE');
      actual.load(driver);
      if (extension.mode === 'wrong-version') driver.function('vec_version', () => 'v0.0.0');
    },
  };
});

const roots: string[] = [];
const databases: SqliteDatabase[] = [];
afterEach(() => {
  extension.mode = 'real';
  for (const db of databases.splice(0).reverse()) if (db.isOpen) db.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-vector-consumer-'));
  roots.push(root);
  const path = join(root, 'synthetic.db');
  const db = openDatabase(path, 1_000);
  databases.push(db);
  db.exec(`CREATE TABLE app_cognition_vector_items (
    generation_id TEXT, revision_id TEXT, cognition_id TEXT, status TEXT, vector BLOB
  )`);
  for (const [id, values] of [
    ['a', [1, 0]],
    ['b', [0, 1]],
  ] as const) {
    db.run('INSERT INTO app_cognition_vector_items VALUES (?, ?, ?, ?, ?)', 'g', id, `c-${id}`, 'COMPLETED', Buffer.from(Float32Array.from(values).buffer));
  }
  return { db, path };
}

const query = { generationId: 'g', eligibleRevisionIds: ['a'], queryVector: Float32Array.from([1, 0]), limit: 10 };
const vectorInstalled = (db: SqliteDatabase) => db.get("SELECT name FROM pragma_function_list WHERE name = 'vec_version'");

it('loads the checked native vector extension only for the first eligible score on its connection', () => {
  const { db } = fixture();
  expect(vectorInstalled(db)).toBeUndefined();
  const store = new SqliteCognitionVectorStore(db);
  expect(store.query({ ...query, eligibleRevisionIds: [] })).toEqual([]);
  expect(vectorInstalled(db)).toBeUndefined();
  expect(store.query(query)).toEqual([{ revisionId: 'a', cognitionId: 'c-a', score: 1 }]);
  expect(db.get('SELECT vec_version() AS version')).toEqual({ version: 'v0.1.9' });
  expect(store.query({ ...query, eligibleRevisionIds: ['b'] })).toEqual([{ revisionId: 'b', cognitionId: 'c-b', score: 0 }]);
});

it('scores on the original readonly connection without relaxing query_only or the eligible relation', () => {
  const { db, path } = fixture();
  db.close();
  const reader = openReadonlyDatabase(path, 1_000);
  databases.push(reader);
  expect(vectorInstalled(reader)).toBeUndefined();
  expect(reader.pragmaValue('query_only')).toBe(1);
  expect(reader.transaction(() => new SqliteCognitionVectorStore(reader).query(query))).toEqual([{ revisionId: 'a', cognitionId: 'c-a', score: 1 }]);
  expect(reader.pragmaValue('query_only')).toBe(1);
  expect(() => reader.run('DELETE FROM app_cognition_vector_items')).toThrow();
});

it.each(['missing', 'wrong-version'] as const)('rejects a %s vector extension at the score boundary', (mode) => {
  extension.mode = mode;
  const { db } = fixture();
  expect(vectorInstalled(db)).toBeUndefined();
  expect(() => new SqliteCognitionVectorStore(db).query(query)).toThrow(
    mode === 'missing' ? 'SYNTHETIC_VECTOR_IMAGE_UNAVAILABLE' : 'SQLITE_VEC_VERSION_MISMATCH',
  );
  expect(db.get('SELECT count(*) AS n FROM app_cognition_vector_items')).toEqual({ n: 2 });
});
