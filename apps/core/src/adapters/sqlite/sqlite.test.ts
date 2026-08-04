import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
    expect(db.pragmaValue('journal_mode')).toBe('wal');
    expect(db.pragmaValue('foreign_keys')).toBe(1);
    expect(db.pragmaValue('busy_timeout')).toBe(5000);
  });

  it('applies migrations transactionally and never re-runs them', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    const first = runMigrations(db, defaultMigrationsDir);
    expect(first).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const second = runMigrations(db, defaultMigrationsDir);
    expect(second).toEqual([]);
    const tables = db.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    );
    const names = tables.map((row) => row.name);
    for (const expected of [
      'app_installations',
      'app_settings',
      'app_web_sessions',
      'app_schema_migrations',
      'uc_users',
      'uc_projects',
      'uc_agent_registrations',
      'uc_agent_connection_preferences',
      'uc_local_agent_bindings',
      'uc_agent_project_mappings',
      'lag_agent_sessions',
      'lag_connector_inbox',
      'se_sources',
      'se_source_revisions',
      'se_content_objects',
      'dl_deletion_generations',
      'dl_deletion_tombstones',
      'app_durable_jobs',
      'ar_run_coordination_records',
      'ar_context_delivery_results',
      'app_activity_log',
      'app_needs_attention',
      'dl_data_use_permissions',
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

  it('orders migration versions numerically within one run', () => {
    const migrations = join(dir, 'migrations');
    mkdirSync(migrations);
    writeFileSync(join(migrations, '10_ten.sql'), 'INSERT INTO migration_order VALUES (10);');
    writeFileSync(join(migrations, '2_two.sql'), 'INSERT INTO migration_order VALUES (2);');
    db = openDatabase(join(dir, 'test.db'), 5000);
    db.exec('CREATE TABLE migration_order (version INTEGER NOT NULL);');

    expect(runMigrations(db, migrations)).toEqual([2, 10]);
    expect(db.all<{ version: number }>('SELECT version FROM migration_order ORDER BY rowid')).toEqual([
      { version: 2 },
      { version: 10 },
    ]);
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
    const row = db.get(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kept'",
    );
    expect(row).toBeUndefined();
  });

  it('migrates legacy onboarding into one authoritative UserControl row', () => {
    const legacyMigrations = join(dir, 'legacy-migrations');
    mkdirSync(legacyMigrations);
    copyFileSync(
      join(defaultMigrationsDir, '0001_init.sql'),
      join(legacyMigrations, '0001_init.sql'),
    );
    copyFileSync(
      join(defaultMigrationsDir, '0002_onboarding_step.sql'),
      join(legacyMigrations, '0002_onboarding_step.sql'),
    );

    db = openDatabase(join(dir, 'test.db'), 5000);
    expect(runMigrations(db, legacyMigrations)).toEqual([1, 2]);
    db.run('INSERT INTO uc_users (user_id, created_at_ms) VALUES (?, ?)', 'user-1', 1);
    db.run(
      `INSERT INTO uc_user_preferences
         (user_id, locale, onboarding_completed, onboarding_step, updated_at_ms)
       VALUES (?, ?, ?, ?, ?)`,
      'user-1',
      'en',
      1,
      'language',
      2,
    );

    expect(runMigrations(db, defaultMigrationsDir)).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
    expect(
      db.get<{ locale: string; onboarding_step: string }>(
        'SELECT locale, onboarding_step FROM uc_users WHERE user_id = ?',
        'user-1',
      ),
    ).toEqual({ locale: 'en', onboarding_step: 'language' });
    expect(
      db.get(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'uc_user_preferences'",
      ),
    ).toBeUndefined();
    expect(db.all<{ name: string }>('PRAGMA table_info(uc_users)').map((column) => column.name)).not.toContain(
      'onboarding_completed',
    );
  });

  it('rejects an incomplete legacy UserControl join instead of inventing defaults', () => {
    const legacyMigrations = join(dir, 'legacy-migrations');
    mkdirSync(legacyMigrations);
    copyFileSync(
      join(defaultMigrationsDir, '0001_init.sql'),
      join(legacyMigrations, '0001_init.sql'),
    );
    copyFileSync(
      join(defaultMigrationsDir, '0002_onboarding_step.sql'),
      join(legacyMigrations, '0002_onboarding_step.sql'),
    );

    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, legacyMigrations);
    db.run('INSERT INTO uc_users (user_id, created_at_ms) VALUES (?, ?)', 'orphan-user', 1);

    expect(() => runMigrations(db, defaultMigrationsDir)).toThrow(
      /USER_CONTROL_STATE_CORRUPT/,
    );
    expect(
      db.get<{ user_id: string }>('SELECT user_id FROM uc_users WHERE user_id = ?', 'orphan-user'),
    ).toEqual({ user_id: 'orphan-user' });
    expect(
      db.get(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'uc_user_preferences'",
      ),
    ).toBeDefined();
    expect(
      db.get('SELECT version FROM app_schema_migrations WHERE version = 3'),
    ).toBeUndefined();
  });

  it('rejects legacy done state without a confirmed locale', () => {
    const legacyMigrations = join(dir, 'legacy-migrations');
    mkdirSync(legacyMigrations);
    copyFileSync(
      join(defaultMigrationsDir, '0001_init.sql'),
      join(legacyMigrations, '0001_init.sql'),
    );
    copyFileSync(
      join(defaultMigrationsDir, '0002_onboarding_step.sql'),
      join(legacyMigrations, '0002_onboarding_step.sql'),
    );

    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, legacyMigrations);
    db.run('INSERT INTO uc_users (user_id, created_at_ms) VALUES (?, ?)', 'user-1', 1);
    db.run(
      `INSERT INTO uc_user_preferences
         (user_id, locale, onboarding_completed, onboarding_step, updated_at_ms)
       VALUES (?, NULL, 1, 'done', ?)`,
      'user-1',
      2,
    );

    expect(() => runMigrations(db, defaultMigrationsDir)).toThrow(
      /USER_CONTROL_STATE_CORRUPT/,
    );
    expect(
      db.get('SELECT version FROM app_schema_migrations WHERE version = 3'),
    ).toBeUndefined();
  });

  it('rejects multiple legacy local users instead of selecting one arbitrarily', () => {
    const legacyMigrations = join(dir, 'legacy-migrations');
    mkdirSync(legacyMigrations);
    copyFileSync(
      join(defaultMigrationsDir, '0001_init.sql'),
      join(legacyMigrations, '0001_init.sql'),
    );
    copyFileSync(
      join(defaultMigrationsDir, '0002_onboarding_step.sql'),
      join(legacyMigrations, '0002_onboarding_step.sql'),
    );

    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, legacyMigrations);
    for (const userId of ['user-1', 'user-2']) {
      db.run('INSERT INTO uc_users (user_id, created_at_ms) VALUES (?, ?)', userId, 1);
      db.run(
        `INSERT INTO uc_user_preferences
           (user_id, locale, onboarding_completed, onboarding_step, updated_at_ms)
         VALUES (?, 'en', 1, 'done', ?)`,
        userId,
        2,
      );
    }

    expect(() => runMigrations(db, defaultMigrationsDir)).toThrow(
      /USER_CONTROL_STATE_CORRUPT/,
    );
    expect(
      db.get('SELECT version FROM app_schema_migrations WHERE version = 3'),
    ).toBeUndefined();
  });

  it('enforces one local UserControl row at the database boundary', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    db.run(
      `INSERT INTO uc_users
         (user_id, locale, onboarding_step, created_at_ms, updated_at_ms)
       VALUES ('user-1', NULL, 'bookmark', 1, 1)`,
    );

    expect(() =>
      db.run(
        `INSERT INTO uc_users
           (user_id, locale, onboarding_step, created_at_ms, updated_at_ms)
         VALUES ('user-2', NULL, 'bookmark', 1, 1)`,
      ),
    ).toThrow(/UNIQUE/);
  });

  it('produces a consistent backup via the SQLite backup API', async () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    db.run(
      'INSERT INTO app_settings (key, value, updated_at_ms) VALUES (?, ?, ?)',
      'k',
      'v',
      1,
    );
    const backupPath = join(dir, 'backup.db');
    await db.backup(backupPath);
    const copy = openDatabase(backupPath, 5000);
    const row = copy.get<{ value: string }>('SELECT value FROM app_settings WHERE key = ?', 'k');
    expect(row?.value).toBe('v');
    copy.close();
  });
});
