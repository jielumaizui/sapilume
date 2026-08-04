import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';

describe('sqlite adapter', () => {
  let dir: string;
  let db: SqliteDatabase;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-sqlite-'));
  });

  afterEach(() => {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('opens a file database in WAL mode with foreign keys and busy timeout', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('busy_timeout', { simple: true })).toBe(5000);
  });

  it('applies migrations transactionally and never re-runs them', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    const first = runMigrations(db, defaultMigrationsDir);
    expect(first).toEqual([1, 2]);
    const second = runMigrations(db, defaultMigrationsDir);
    expect(second).toEqual([]);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>;
    const names = tables.map((row) => row.name);
    for (const expected of [
      'app_installations',
      'app_settings',
      'app_web_sessions',
      'app_schema_migrations',
      'uc_users',
      'uc_user_preferences',
    ]) {
      expect(names).toContain(expected);
    }
  });

  it('rejects out-of-order migrations (forward-only)', () => {
    const migrations = join(dir, 'migrations');
    mkdirSync(migrations);
    writeFileSync(join(migrations, '0002_second.sql'), 'CREATE TABLE two (id TEXT);');
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, migrations);
    writeFileSync(join(migrations, '0001_first.sql'), 'CREATE TABLE one (id TEXT);');
    expect(() => runMigrations(db, migrations)).toThrow(/forward-only/);
  });

  it('rolls back a failed migration instead of serving a half schema', () => {
    const migrations = join(dir, 'migrations');
    mkdirSync(migrations);
    writeFileSync(
      join(migrations, '0001_broken.sql'),
      'CREATE TABLE kept (id TEXT); THIS IS NOT SQL;',
    );
    db = openDatabase(join(dir, 'test.db'), 5000);
    expect(() => runMigrations(db, migrations)).toThrow();
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kept'")
      .get();
    expect(row).toBeUndefined();
  });

  it('produces a consistent backup via the SQLite backup API', async () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    db.prepare('INSERT INTO app_settings (key, value, updated_at_ms) VALUES (?, ?, ?)').run(
      'k',
      'v',
      1,
    );
    const backupPath = join(dir, 'backup.db');
    await db.backup(backupPath);
    const copy = openDatabase(backupPath, 5000);
    const row = copy.prepare('SELECT value FROM app_settings WHERE key = ?').get('k') as
      | { value: string }
      | undefined;
    expect(row?.value).toBe('v');
    copy.close();
  });
});
