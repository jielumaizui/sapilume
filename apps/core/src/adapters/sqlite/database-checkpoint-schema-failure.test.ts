import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, toNamespacedPath } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { openDatabase } from '../../composition/database-platform-policy.js';
import { CheckpointSqliteDatabase } from './checkpoint-sqlite-database.js';

const cases = [
  {
    label: 'CREATE TABLE',
    sql: 'CREATE TABLE preserved_schema(id INTEGER); SELECT absent_function();',
    query: "SELECT count(*) AS value FROM sqlite_master WHERE name = 'preserved_schema'",
    expected: 1,
  },
  { label: 'PRAGMA', sql: 'PRAGMA user_version = 7; SELECT absent_function();', query: 'PRAGMA user_version', expected: 7 },
  {
    label: 'DROP TABLE',
    sql: 'DROP TABLE payload; SELECT absent_function();',
    query: "SELECT count(*) AS value FROM sqlite_master WHERE name = 'payload'",
    expected: 0,
  },
] as const;

function openHostCheckpointDatabase(path: string): CheckpointSqliteDatabase {
  const database = openDatabase(path, 1_000);
  if (!(database instanceof CheckpointSqliteDatabase)) {
    database.close();
    throw new Error('HOST_CHECKPOINT_OWNER_MISSING');
  }
  return database;
}

function readPublished(path: string, query: string): number {
  const proofPath = `${path}.main-only`;
  copyFileSync(path, proofPath);
  const proof = new Database(toNamespacedPath(proofPath), { readonly: true, fileMustExist: true });
  try {
    expect(proof.pragma('integrity_check', { simple: true })).toBe('ok');
    return proof.prepare(query).pluck().get() as number;
  } finally {
    proof.close();
    rmSync(proofPath);
  }
}

it.runIf(process.platform === 'darwin' || process.platform === 'win32').each(
  cases.flatMap((testCase) => [
    { ...testCase, mode: 'autocommit' },
    { ...testCase, mode: 'caught inside transaction' },
  ]),
)('publishes $label preserved before an exec error: $mode', async ({ sql, query, expected, mode }) => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-checkpoint-schema-failure-'));
  const path = join(directory, 'writer.db');
  try {
    const database = openHostCheckpointDatabase(path);
    try {
      database.enableWriteAheadLog();
      database.exec('CREATE TABLE payload(id INTEGER)');
      database.checkpointWriteAheadLog();
      database.enableAutomaticWriteAheadLogCheckpoints();
      const original = readPublished(path, query);
      expect(original).not.toBe(expected);
      const attempt = () => expect(() => database.exec(sql)).toThrow('no such function');
      if (mode === 'autocommit') attempt();
      else database.transaction(attempt);
      expect(database.get<{ changes: number }>('SELECT total_changes() AS changes')).toEqual({ changes: 0 });
      expect(Object.values(database.get<Record<string, number>>(query)!)).toEqual([expected]);
      expect(readPublished(path, query)).toBe(original);
      await database.waitForWriteAheadLogCheckpoint();
      expect(readPublished(path, query)).toBe(expected);
    } finally {
      await database.drainWriteAheadLogCheckpoint();
      database.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.runIf(process.platform === 'darwin' || process.platform === 'win32')(
  'keeps failed exec schema writes rolled back with their owning transaction',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-checkpoint-schema-rollback-'));
    const path = join(directory, 'writer.db');
    try {
      const database = openHostCheckpointDatabase(path);
      try {
        database.enableWriteAheadLog();
        database.exec('CREATE TABLE payload(id INTEGER)');
        database.checkpointWriteAheadLog();
        database.enableAutomaticWriteAheadLogCheckpoints();
        expect(() =>
          database.transaction(() => {
            expect(() => database.exec(cases[0].sql)).toThrow('no such function');
            throw new Error('OWNED_ROLLBACK');
          }),
        ).toThrow('OWNED_ROLLBACK');
        expect(database.get(cases[0].query)).toEqual({ value: 0 });
        await database.waitForWriteAheadLogCheckpoint();
        expect(readPublished(path, cases[0].query)).toBe(0);
      } finally {
        await database.drainWriteAheadLogCheckpoint();
        database.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
