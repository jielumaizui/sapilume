import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { runAllCleanups } from '../../support/resource-cleanup.js';
import { openDatabase, type SqliteDatabase } from './database.js';

describe('SqliteDatabase prepared statement ownership', () => {
  it('reuses hot statements through one bounded adapter cache while iterators remain owner-local', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-statement-cache-'));
    const prepare = vi.spyOn(Database.prototype, 'prepare');
    let database: SqliteDatabase | undefined;
    try {
      database = openDatabase(join(root, 'test.db'), 1_000);
      const activeDatabase = database;
      prepare.mockClear();
      activeDatabase.exec('CREATE TABLE records (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
      const insert = 'INSERT INTO records (id, value) VALUES (?, ?)';
      activeDatabase.transaction(() => {
        for (let id = 1; id <= 1_000; id += 1) activeDatabase.run(insert, id, `value-${id}`);
        activeDatabase.runMany(insert, [
          [1_001, 'value-1001'],
          [1_002, 'value-1002'],
        ]);
      });
      expect(prepare.mock.calls.filter(([sql]) => sql === insert)).toHaveLength(1);

      const select = 'SELECT value FROM records WHERE id = ?';
      expect(activeDatabase.get<{ value: string }>(select, 1)).toEqual({ value: 'value-1' });
      expect(activeDatabase.all<{ value: string }>(select, 2)).toEqual([{ value: 'value-2' }]);
      expect(prepare.mock.calls.filter(([sql]) => sql === select)).toHaveLength(1);

      activeDatabase.exec('CREATE INDEX records_value ON records (value)');
      expect(activeDatabase.get<{ value: string }>(select, 3)).toEqual({ value: 'value-3' });
      expect(prepare.mock.calls.filter(([sql]) => sql === select)).toHaveLength(2);

      const iterate = 'SELECT id FROM records ORDER BY id LIMIT 1';
      expect([...activeDatabase.iterate(iterate)]).toHaveLength(1);
      expect([...activeDatabase.iterate(iterate)]).toHaveLength(1);
      expect(prepare.mock.calls.filter(([sql]) => sql === iterate)).toHaveLength(2);

      // A full set of distinct statements forces the oldest hot entry out.
      // Its next use prepares exactly once and is hot again.
      for (let ordinal = 0; ordinal < 512; ordinal += 1) {
        activeDatabase.get(`SELECT ${ordinal} AS ordinal`);
      }
      activeDatabase.run(insert, 1_003, 'value-1003');
      activeDatabase.run(insert, 1_004, 'value-1004');
      expect(prepare.mock.calls.filter(([sql]) => sql === insert)).toHaveLength(2);
    } finally {
      runAllCleanups('SQLite statement cache fixture cleanup failed', [
        () => {
          if (database?.isOpen === true) database.close();
        },
        () => prepare.mockRestore(),
        () => rmSync(root, { recursive: true, force: true }),
      ]);
    }
  });
});
