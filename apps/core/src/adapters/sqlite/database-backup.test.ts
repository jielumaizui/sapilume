import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { openDatabase, SqliteDatabase } from './database.js';

describe('SqliteDatabase backup', () => {
  it('returns a positive bounded page batch after reporting progress', async () => {
    const onProgress = vi.fn();
    let requestedPages: number | undefined;
    const driver = {
      pragma: vi.fn(() => 4096),
      backup: vi.fn(
        async (
          _filePath: string,
          options: {
            progress: (progress: { totalPages: number; remainingPages: number }) => number;
          },
        ) => {
          requestedPages = options.progress({ totalPages: 32_768, remainingPages: 32_768 });
        },
      ),
    } as unknown as Database.Database;

    await new SqliteDatabase(driver).backup('/tmp/sapilume-backup-test.db', onProgress);

    expect(onProgress).toHaveBeenCalledWith({ totalPages: 32_768, remainingPages: 32_768 });
    expect(requestedPages).toBe(2_048);
  });

  it('completes a progress-observed online snapshot with readable content', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-sqlite-backup-'));
    const source = openDatabase(join(directory, 'source.db'), 1_000);
    let restored: SqliteDatabase | undefined;
    try {
      source.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
      source.run('INSERT INTO sample (value) VALUES (?)', 'canonical-owner');
      const progress: Array<{ totalPages: number; remainingPages: number }> = [];

      await source.backup(join(directory, 'snapshot.db'), (update) => progress.push(update));
      restored = openDatabase(join(directory, 'snapshot.db'), 1_000);

      expect(progress.length).toBeGreaterThan(0);
      expect(progress.at(-1)?.remainingPages).toBeGreaterThan(0);
      expect(restored.get<{ value: string }>('SELECT value FROM sample WHERE id = 1')).toEqual({
        value: 'canonical-owner',
      });
    } finally {
      restored?.close();
      source.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
