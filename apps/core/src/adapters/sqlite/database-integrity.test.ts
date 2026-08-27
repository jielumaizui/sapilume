import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { openDatabase, openTransientScratchDatabase, SqliteDatabase } from './database.js';
import { databaseFileIntegrityOk } from './database-integrity.js';
import { openWindowsDatabase, openWindowsTransientScratchDatabase } from './windows-sqlite-database.js';

describe('databaseFileIntegrityOk', () => {
  it('validates a SQLite file outside the Core event loop', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-integrity-'));
    const path = join(directory, 'valid.db');
    const db = openDatabase(path, 1_000);
    try {
      expect(db.pragmaValue<number>('cache_size')).toBe(-64 * 1024);
      expect(db.pragmaValue<number>('temp_store')).toBe(0);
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
  it('keeps direct pragma reads and transient scratch durability at the baseline policy', () => {
    const pragma = () => 7;
    const prepare = () => {
      throw new Error('DARWIN_PRAGMA_MUST_NOT_PREPARE');
    };
    const direct = new SqliteDatabase({ pragma, prepare } as unknown as Database.Database);
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-darwin-scratch-policy-'));
    const path = join(directory, 'scratch.db');
    writeFileSync(path, '');
    let scratch: SqliteDatabase | undefined;
    try {
      expect(direct.pragmaValue<number>('user_version')).toBe(7);
      scratch = openTransientScratchDatabase({ filePath: path, busyTimeoutMs: 1_000, maximumBytes: 1024 * 1024 });
      expect(scratch.pragmaValue<number>('synchronous')).toBe(2);
    } finally {
      scratch?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps FULL durability, a bounded automatic interval and an explicit zero-baseline checkpoint', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-writer-policy-'));
    const path = join(directory, 'writer.db');
    let db = openDatabase(path, 1_000);
    const expectPolicy = () => {
      const pageSize = db.pragmaValue<number>('page_size');
      expect(pageSize).toBe(4 * 1024);
      expect(db.pragmaValue<string>('journal_mode')).toBe('wal');
      expect(db.pragmaValue<number>('synchronous')).toBe(2);
      expect(db.pragmaValue<number>('wal_autocheckpoint')).toBe((12 * 1024 * 1024) / pageSize);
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

  it.runIf(process.platform === 'win32')('keeps Windows page geometry and explicit checkpoint ownership in the Windows adapter', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-windows-writer-policy-'));
    const databaseRoot = join(directory, ...Array.from({ length: 12 }, () => 'windows-database-owner'));
    mkdirSync(databaseRoot, { recursive: true });
    const path = join(databaseRoot, 'writer.db');
    expect(path.length).toBeGreaterThan(260);
    const db = openWindowsDatabase(path, 1_000);
    try {
      db.enableWriteAheadLog();
      expect(db.pragmaValue<number>('page_size')).toBe(8 * 1024);
      expect(db.pragmaValue<number>('synchronous')).toBe(2);
      expect(db.pragmaValue<number>('wal_autocheckpoint')).toBe(0);
      expect(db.pragmaValue<number>('temp_store')).toBe(2);
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === 'win32')('preserves the page geometry of an existing Windows database', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-existing-page-size-'));
    const path = join(directory, 'existing.db');
    writeFileSync(path, '');
    const seed = openWindowsTransientScratchDatabase({ filePath: path, busyTimeoutMs: 1_000, maximumBytes: 1024 * 1024 });
    try {
      expect(seed.pragmaValue<number>('synchronous')).toBe(0);
      seed.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY)');
    } finally {
      seed.close();
    }
    const db = openWindowsDatabase(path, 1_000);
    try {
      expect(db.pragmaValue<number>('page_size')).toBe(4 * 1024);
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
