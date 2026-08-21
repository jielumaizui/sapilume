import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

describe('SQLite writer policy', () => {
  it('keeps FULL durability, a bounded automatic interval and an explicit zero-baseline checkpoint', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-writer-policy-'));
    const path = join(directory, 'writer.db');
    let db = openDatabase(path, 1_000);
    const expectPolicy = () => {
      expect(db.pragmaValue<string>('journal_mode')).toBe('wal');
      expect(db.pragmaValue<number>('synchronous')).toBe(2);
      expect(db.pragmaValue<number>('wal_autocheckpoint')).toBe(3_072);
    };
    try {
      db.enableWriteAheadLog();
      db.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY)');
      db.transaction(() => db.run('INSERT INTO sample VALUES (1)'));
      expectPolicy();
      expect(statSync(`${path}-wal`).size).toBeGreaterThan(0);
      db.checkpointWriteAheadLog();
      expect(statSync(`${path}-wal`).size).toBe(0);

      db.close();
      db = openDatabase(path, 1_000);
      db.enableWriteAheadLog();
      expectPolicy();
    } finally {
      if (db.isOpen) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
