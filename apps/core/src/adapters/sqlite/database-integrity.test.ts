import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase } from './database.js';
import { databaseFileIntegrityOk } from './database-integrity.js';

describe('databaseFileIntegrityOk', () => {
  it('validates a SQLite file outside the Core event loop', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-integrity-'));
    const path = join(directory, 'valid.db');
    const db = openDatabase(path, 1_000);
    try {
      expect(db.pragmaValue<number>('cache_size')).toBe(-64 * 1024);
      db.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY)');
      expect(await databaseFileIntegrityOk(path)).toBe(true);
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects a non-SQLite file without exposing its bytes', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-integrity-'));
    const path = join(directory, 'invalid.db');
    try {
      writeFileSync(path, 'not a sqlite database', { mode: 0o600 });
      expect(await databaseFileIntegrityOk(path)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
