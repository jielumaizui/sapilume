import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { openDatabase } from './database.js';

describe('SqliteDatabase prepared statement ownership', () => {
  it('reuses hot statements through one bounded adapter cache while iterators remain owner-local', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-statement-cache-'));
    const prepare = vi.spyOn(Database.prototype, 'prepare');
    const database = openDatabase(join(root, 'test.db'), 1_000);
    try {
      prepare.mockClear();
      database.exec('CREATE TABLE records (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
      const insert = 'INSERT INTO records (id, value) VALUES (?, ?)';
      database.transaction(() => {
        for (let id = 1; id <= 1_000; id += 1) database.run(insert, id, `value-${id}`);
        database.runMany(insert, [
          [1_001, 'value-1001'],
          [1_002, 'value-1002'],
        ]);
      });
      expect(prepare.mock.calls.filter(([sql]) => sql === insert)).toHaveLength(1);

      const select = 'SELECT value FROM records WHERE id = ?';
      expect(database.get<{ value: string }>(select, 1)).toEqual({ value: 'value-1' });
      expect(database.all<{ value: string }>(select, 2)).toEqual([{ value: 'value-2' }]);
      expect(prepare.mock.calls.filter(([sql]) => sql === select)).toHaveLength(1);

      database.exec('CREATE INDEX records_value ON records (value)');
      expect(database.get<{ value: string }>(select, 3)).toEqual({ value: 'value-3' });
      expect(prepare.mock.calls.filter(([sql]) => sql === select)).toHaveLength(2);

      const iterate = 'SELECT id FROM records ORDER BY id LIMIT 1';
      expect([...database.iterate(iterate)]).toHaveLength(1);
      expect([...database.iterate(iterate)]).toHaveLength(1);
      expect(prepare.mock.calls.filter(([sql]) => sql === iterate)).toHaveLength(2);

      // A full set of distinct statements forces the oldest hot entry out.
      // Its next use prepares exactly once and is hot again.
      for (let ordinal = 0; ordinal < 512; ordinal += 1) {
        database.get(`SELECT ${ordinal} AS ordinal`);
      }
      database.run(insert, 1_003, 'value-1003');
      database.run(insert, 1_004, 'value-1004');
      expect(prepare.mock.calls.filter(([sql]) => sql === insert)).toHaveLength(2);
    } finally {
      database.close();
      prepare.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
