import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { openMigratedFixtureDatabase } from './migrated-database-fixture.js';

const roots: string[] = [];
const databases: SqliteDatabase[] = [];

function path() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-migrated-fixture-'));
  roots.push(root);
  return join(root, 'fixture.db');
}

afterEach(() => {
  runAllCleanups('migrated fixture test cleanup failed', [
    ...databases.splice(0).map((database) => () => {
      if (database.isOpen) database.close();
    }),
    ...roots.splice(0).map((root) => () => rmSync(root, { recursive: true, force: true })),
  ]);
});

it('creates independent durable databases with the current ledger and no earlier test data', () => {
  const first = openMigratedFixtureDatabase(path(), 1_000);
  databases.push(first);
  first.run("INSERT INTO uc_users VALUES ('first-only', 'en', 'done', 1, 1)");
  const secondPath = path();
  const second = openMigratedFixtureDatabase(secondPath, 1_000);
  databases.push(second);
  expect(second.all('SELECT * FROM uc_users')).toEqual([]);
  expect(second.all('SELECT * FROM sl_schema_migrations ORDER BY version')).toEqual(first.all('SELECT * FROM sl_schema_migrations ORDER BY version'));
  expect(runMigrations(second, defaultMigrationsDir)).toEqual([]);
  expect(second.pragmaValue('journal_mode')).toBe('wal');
  expect(second.pragmaValue('synchronous')).toBe(2);
  expect(second.pragmaValue('foreign_keys')).toBe(1);
  second.run("INSERT INTO uc_users VALUES ('second-only', 'en', 'done', 1, 1)");
  expect(first.all('SELECT user_id FROM uc_users')).toEqual([{ user_id: 'first-only' }]);
  second.close();
  const reopened = openDatabase(secondPath, 1_000);
  databases.push(reopened);
  expect(reopened.all('SELECT user_id FROM uc_users')).toEqual([{ user_id: 'second-only' }]);
});

it('closes a failed template and never publishes its partial schema', () => {
  let failSeal = true;
  const opened: SqliteDatabase[] = [];
  const opener: typeof openDatabase = (file, busyTimeout) => {
    const database = openDatabase(file, busyTimeout);
    opened.push(database);
    databases.push(database);
    if (failSeal)
      vi.spyOn(database, 'disableWriteAheadLog').mockImplementation(() => {
        throw new Error('seal failed');
      });
    return database;
  };
  expect(() => openMigratedFixtureDatabase(path(), 1_000, opener)).toThrow('seal failed');
  expect(opened[0]!.isOpen).toBe(false);
  failSeal = false;
  const recovered = openMigratedFixtureDatabase(path(), 1_000, opener);
  expect(runMigrations(recovered, defaultMigrationsDir)).toEqual([]);
  expect(recovered.all('PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }]);
});
