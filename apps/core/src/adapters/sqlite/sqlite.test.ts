import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
    expect(first).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]);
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
      'dl_lifecycle_operations',
      'dl_lifecycle_participant_results',
      'ar_run_coordination_records',
      'ar_context_delivery_results',
      'app_activity_log',
      'app_needs_attention',
      'app_gap_marker_projection_receipts',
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

    expect(runMigrations(db, defaultMigrationsDir)).toEqual([
      3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
    ]);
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

  it('migrates v16 Stop ownership into the canonical bridge identity', () => {
    const v16Migrations = join(dir, 'v16-migrations');
    mkdirSync(v16Migrations);
    for (const file of readdirSync(defaultMigrationsDir)) {
      const version = Number(file.slice(0, 4));
      if (Number.isInteger(version) && version >= 1 && version <= 16) {
        copyFileSync(join(defaultMigrationsDir, file), join(v16Migrations, file));
      }
    }

    db = openDatabase(join(dir, 'test.db'), 5000);
    expect(runMigrations(db, v16Migrations)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
    ]);
    db.run(
      `INSERT INTO uc_projects (project_id, name, created_at_ms, updated_at_ms)
       VALUES ('project-1', 'Project', 1, 1)`,
    );
    db.run(
      `INSERT INTO uc_agent_registrations
         (agent_registration_id, agent_type, created_at_ms, updated_at_ms)
       VALUES ('registration-1', 'codex', 1, 1)`,
    );
    db.run(
      `UPDATE dl_data_use_permissions
       SET state = 'granted', generation = 2, updated_at_ms = 2
       WHERE use_kind = 'NEW_CONVERSATION_CAPTURE'`,
    );
    db.run(
      `INSERT INTO lag_connector_turns
         (turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, agent_session_generation,
          project_id, project_resolution, capture_permission_generation,
          context_permission_generation, deletion_generation_observed,
          state, opened_at_ms)
       VALUES ('turn-1', 'registration-1', 'installation-1', 'session-1',
               'native-turn-1', 1, 'project-1', 'EXACT', 2, NULL, 0,
               'OPEN', 1)`,
    );
    db.run(
      `INSERT INTO se_sources
         (source_id, turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, project_id, source_generation,
          provenance_scope, created_at_ms)
       VALUES ('source-1', 'turn-1', 'registration-1', 'installation-1',
               'session-1', 'native-turn-1', 'project-1', 1, 'SCOPED', 1)`,
    );

    const promptPayload = 'legacy prompt';
    const stopPayload = 'legacy answer';
    const promptSha = `sha256:${createHash('sha256').update(promptPayload).digest('hex')}`;
    const stopSha = `sha256:${createHash('sha256').update(stopPayload).digest('hex')}`;
    const promptIdentity = [
      'codex',
      'installation-1',
      'session-1',
      'native-turn-1',
      'USER_PROMPT_SUBMITTED',
    ].join('\u0000');
    const oldStopIdentity = [
      'codex',
      'installation-1',
      'session-1',
      'native-turn-1',
      'ASSISTANT_STOP_OBSERVED',
      '1',
    ].join('\u0000');
    const canonicalStopIdentity = [
      'codex',
      'installation-1',
      'session-1',
      'native-turn-1',
      'ASSISTANT_STOP_OBSERVED',
      'bridge-stop',
    ].join('\u0000');
    db.run(
      `INSERT INTO se_content_objects (content_id, sha256, payload, created_at_ms)
       VALUES ('content-user', ?, ?, 1), ('content-stop', ?, ?, 2)`,
      promptSha,
      promptPayload,
      stopSha,
      stopPayload,
    );
    db.run(
      `INSERT INTO se_source_revisions
         (source_revision_id, source_id, turn_id, event_identity_key,
          acceptance_seq, revision_seq, event_kind, role, native_turn_id,
          stop_cycle, stop_hook_active, content_id, agent_session_generation,
          permission_generation, deletion_generation_observed, occurred_at_ms,
          captured_at_ms, received_at_ms, committed_at_ms)
       VALUES
         ('revision-user', 'source-1', 'turn-1', ?, 1, 1,
          'USER_PROMPT_SUBMITTED', 'user', 'native-turn-1', NULL, NULL,
          'content-user', 1, 2, 0, NULL, 10, 10, 11),
         ('revision-stop', 'source-1', 'turn-1', ?, 2, 2,
          'ASSISTANT_STOP_OBSERVED', 'assistant', 'native-turn-1', 1, 0,
          'content-stop', 1, 2, 0, NULL, 20, 20, 21)`,
      promptIdentity,
      oldStopIdentity,
    );
    db.run(
      `INSERT INTO lag_connector_inbox
         (acceptance_seq, inbox_id, identity_key, turn_id, agent_registration_id,
          connector_installation_id, agent_session_generation, project_id,
          project_resolution, event_kind, native_session_id, native_turn_id,
          stop_cycle, stop_hook_active, bridge_request_id, payload_sha256,
          payload, status, source_revision_id, source_generation,
          permission_generation, deletion_generation_observed, occurred_at_ms,
          captured_at_ms, received_at_ms, processed_at_ms, retry_count,
          next_retry_at_ms, last_error_code)
       VALUES
         (1, 'inbox-user', ?, 'turn-1', 'registration-1', 'installation-1',
          1, 'project-1', 'EXACT', 'USER_PROMPT_SUBMITTED', 'session-1',
          'native-turn-1', NULL, NULL, 'bridge-user', ?, NULL, 'committed',
          'revision-user', 1, 2, 0, NULL, 10, 10, 11, 0, NULL, NULL),
         (2, 'inbox-stop', ?, 'turn-1', 'registration-1', 'installation-1',
          1, 'project-1', 'EXACT', 'ASSISTANT_STOP_OBSERVED', 'session-1',
          'native-turn-1', 1, 0, 'bridge-stop', ?, NULL, 'committed',
          'revision-stop', 1, 2, 0, NULL, 20, 20, NULL, 0, 20, 'stale')`,
      promptIdentity,
      promptSha,
      oldStopIdentity,
      stopSha,
    );

    expect(runMigrations(db, defaultMigrationsDir)).toEqual([17]);
    expect(
      db.get<{ last_stop_cycle: number }>(
        "SELECT last_stop_cycle FROM lag_connector_turns WHERE turn_id = 'turn-1'",
      ),
    ).toEqual({ last_stop_cycle: 1 });
    expect(
      db.get<{
        identity_key: string;
        status: string;
        processed_at_ms: number;
        next_retry_at_ms: number | null;
        last_error_code: string | null;
      }>(
        `SELECT identity_key, status, processed_at_ms, next_retry_at_ms, last_error_code
         FROM lag_connector_inbox WHERE inbox_id = 'inbox-stop'`,
      ),
    ).toEqual({
      identity_key: canonicalStopIdentity,
      status: 'committed',
      processed_at_ms: 20,
      next_retry_at_ms: null,
      last_error_code: null,
    });
    expect(
      db.get<{ event_identity_key: string }>(
        "SELECT event_identity_key FROM se_source_revisions WHERE source_revision_id = 'revision-stop'",
      ),
    ).toEqual({ event_identity_key: canonicalStopIdentity });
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
