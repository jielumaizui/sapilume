import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { SqliteSourceEvidenceRepository } from './source-evidence-repository.js';
import { SqliteDataLifecycleRepository } from './data-lifecycle-repository.js';
import { SqliteUserControlRepository } from './user-control-repository.js';
import { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { UserControl } from '../../modules/user-control/user-control.js';
import { defaultMigrationsDir } from '../../composition/paths.js';

/** Copies the frozen predecessor migrations so upgrades run against the
 * persisted v17 shape instead of current files. */
function migrationsThrough(targetDir: string, name: string, throughVersion: number): string {
  const migrations = join(targetDir, name);
  mkdirSync(migrations);
  for (const file of readdirSync(defaultMigrationsDir)) {
    const version = Number(file.slice(0, 4));
    if (Number.isInteger(version) && version >= 1 && version <= throughVersion) {
      copyFileSync(join(defaultMigrationsDir, file), join(migrations, file));
    }
  }
  return migrations;
}

/**
 * The F0 desktop build shipped a v17 `se_sources` shape whose conversation
 * identity lived only on `se_source_revisions`. The later source migration
 * files used the same version numbers but added source-level turn columns, so
 * a real v17 database can legitimately have the historical shape below.
 */
function migrationsThroughWithHistoricalSourceShape(
  targetDir: string,
  name: string,
  throughVersion: number,
): string {
  const migrations = migrationsThrough(targetDir, name, throughVersion);
  const migrationPath = join(migrations, '0011_connector_turn_identity.sql');
  const migration = readFileSync(migrationPath, 'utf8');
  const start = migration.indexOf('CREATE TABLE se_sources (');
  const endMarker = 'FROM se_sources_legacy_0011;';
  const end = migration.indexOf(endMarker, start);
  if (start < 0 || end < 0) {
    throw new Error('frozen v17 source migration fixture is missing its se_sources block');
  }

  const historicalShape = `CREATE TABLE se_sources (
  source_id TEXT PRIMARY KEY,
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  project_id TEXT REFERENCES uc_projects (project_id),
  source_generation INTEGER NOT NULL CHECK (source_generation >= 1),
  provenance_scope TEXT NOT NULL CHECK (provenance_scope IN ('SCOPED', 'LEGACY_UNSCOPED')),
  created_at_ms INTEGER NOT NULL,
  CHECK (
    provenance_scope = 'LEGACY_UNSCOPED' OR
    (connector_installation_id != 'legacy-unscoped' AND project_id IS NOT NULL)
  ),
  UNIQUE (
    agent_registration_id,
    connector_installation_id,
    native_session_id,
    project_id,
    source_generation
  )
);

INSERT INTO se_sources (
  source_id, agent_registration_id, connector_installation_id, native_session_id,
  project_id, source_generation, provenance_scope, created_at_ms
)
SELECT source_id, agent_registration_id, 'legacy-unscoped', native_session_id,
       NULL, source_generation, 'LEGACY_UNSCOPED', created_at_ms
FROM se_sources_legacy_0011;`;

  writeFileSync(
    migrationPath,
    `${migration.slice(0, start)}${historicalShape}${migration.slice(end + endMarker.length)}`,
  );
  return migrations;
}

function sha256Hex(payload: string): string {
  return `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`;
}

function migrationVersions(first: number, last = 39): number[] {
  return Array.from({ length: last - first + 1 }, (_, index) => first + index);
}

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
    expect(first).toEqual(migrationVersions(1));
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
      'se_conversation_sources',
      'se_source_revisions',
      'se_evidence',
      'se_evidence_spans',
      'se_content_objects',
      'se_source_aliases',
      'dl_deletion_generations',
      'dl_deletion_tombstones',
      'dl_lifecycle_operations',
      'dl_lifecycle_participant_results',
      'dl_data_use_generations',
      'dl_data_use_grants',
      'dl_display_cache_versions',
      'se_file_sources',
      'se_import_operations',
      'se_deleted_file_import_requests',
      'uc_cognition_model_profiles',
      'app_configuration_values',
      'app_configuration_revisions',
      'ar_run_coordination_records',
      'ar_context_delivery_results',
      'app_activity_log',
      'app_needs_attention',
      'app_gap_marker_projection_receipts',
      'cg_triggers',
      'cg_operations',
      'cg_explicit_commands',
      'cg_interpretations',
      'cg_proposals',
      'cg_cognitions',
      'cg_revisions',
      'cg_revision_evidence',
      'cg_model_calls',
      'cg_source_change_suspensions',
      'cg_distillation_states',
      'cg_coverage_segments',
      'cg_revision_parents',
      'app_cognition_fts',
      'app_cognition_fts_watermark',
      'app_cognition_fts_work_receipts',
      'ct_context_packs',
      'ct_context_pack_items',
      'ct_context_decisions',
      'ct_projection_work_receipts',
      'app_read_model_watermarks',
      'app_source_library_rows',
      'app_cognition_workshop_rows',
      'app_cognition_hive_cells',
      'app_cognition_hive_edges',
      'app_cognition_hive_layout_meta',
      'app_read_model_work_receipts',
      'app_read_model_projection_changes',
    ]) {
      expect(names).toContain(expected);
    }
  });

  it('forward-migrates primary references and historical Cognition facts into the F1-11 shapes', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    const v32Migrations = migrationsThrough(dir, 'v32-migrations', 32);
    expect(runMigrations(db, v32Migrations)).toEqual(migrationVersions(1, 32));

    db.exec(`
      INSERT INTO uc_projects (project_id, name, created_at_ms, updated_at_ms)
      VALUES ('project-1', 'Migration Project', 1, 1);
      INSERT INTO uc_agent_registrations
        (agent_registration_id, agent_type, default_project_id, created_at_ms, updated_at_ms)
      VALUES ('agent-legacy', 'codex', 'project-1', 1, 1);
      INSERT INTO uc_agent_connection_preferences
        (agent_registration_id, preference, updated_at_ms)
      VALUES ('agent-legacy', 'enabled', 1);
      INSERT INTO uc_local_agent_bindings
        (binding_id, agent_registration_id, agent_installation_id, keychain_account, secret_hash,
         status, created_at_ms, revoked_at_ms, observed_plugin_definition_digest)
      VALUES ('binding-1', 'agent-legacy', 'installation-1', 'account-1', 'hash-1',
              'active', 1, NULL, 'digest-1');
      INSERT INTO lag_agent_sessions
        (agent_session_id, agent_registration_id, generation, native_sessions_last_seen,
         created_at_ms, closed_at_ms, connector_installation_id)
      VALUES ('session-1', 'agent-legacy', 1, '{}', 1, NULL, 'installation-1');
      INSERT INTO uc_agent_project_mappings
        (mapping_id, agent_registration_id, connector_installation_id, kind, mapping_key,
         project_id, created_at_ms, updated_at_ms)
      VALUES ('mapping-1', 'agent-legacy', NULL, 'cwd', '/migration/project', 'project-1', 1, 1);
      INSERT INTO lag_connector_turns
        (turn_id, agent_registration_id, connector_installation_id, native_session_id, native_turn_id,
         agent_session_generation, project_id, project_resolution, capture_permission_generation,
         context_permission_generation, deletion_generation_observed, state, opened_at_ms)
      VALUES ('turn-1', 'agent-legacy', 'installation-1', 'native-session-1', 'native-turn-1',
              1, 'project-1', 'EXACT', 1, 1, 0, 'OPEN', 1);
      INSERT INTO cg_triggers
        (trigger_id, kind, source_revision_id, target_span_refs_json, context_span_refs_json,
         observed_deletion_generation, processor_version, priority, created_at_ms, subject_key)
      VALUES ('trigger-1', 'EXPLICIT_COMMAND', NULL, NULL, NULL, 0, 'migration-test', 1, 1, NULL);
      INSERT INTO cg_operations
        (operation_id, trigger_id, state, input_digest, created_at_ms, updated_at_ms, terminal_at_ms)
      VALUES ('operation-1', 'trigger-1', 'completed', 'sha256:migration-test', 1, 1, 1);
      INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle, created_at_ms)
      VALUES ('cognition-1', 'revision-1', 'ACTIVE', 1),
             ('cognition-2', 'revision-2', 'ACTIVE', 1);
      INSERT INTO cg_revisions
        (cognitive_revision_id, cognition_id, revision_no, statement, type, effective_scope,
         scope_project_id, scope_agent_registration_id, allowed_influence_json, temporal_validity,
         uncertainty, assertion, created_by_operation_id, created_at_ms, deleted_at_ms,
         delete_reason_code, scope_authorization_kind, scope_authorization_command_id)
      VALUES
        ('revision-1', 'cognition-1', 1, 'historical first fact', 'ProjectDecision', 'PROJECT',
         'project-1', NULL, '["RETRIEVAL"]', 'STANDING', 'LOW', 'USER_CONFIRMED',
         'operation-1', 1, NULL, NULL, NULL, NULL),
        ('revision-2', 'cognition-2', 1, 'historical second fact', 'ProjectDecision', 'PROJECT',
         'project-1', NULL, '["RETRIEVAL"]', 'STANDING', 'LOW', 'USER_CONFIRMED',
         'operation-1', 1, NULL, NULL, NULL, NULL);
      INSERT INTO cg_interpretations
        (interpretation_id, operation_id, model_call_id, round_no, statement, proposed_type,
         proposed_scope, proposed_allowed_influence_json, persistence, temporal_validity,
         uncertainty, target_span_refs_json, source_revision_refs_json, created_at_ms,
         relation_kind, relation_revision_id)
      VALUES ('interpretation-1', 'operation-1', 'call-1', 1, 'historical first fact',
              'ProjectDecision', 'PROJECT', '["RETRIEVAL"]', 'DURABLE', 'STANDING', 'LOW',
              '["span-1"]', '["source-revision-1"]', 1, NULL, NULL);
      INSERT INTO cg_proposals
        (proposal_id, proposal_identity, operation_id, canonical_statement, statement_digest, type,
         effective_scope, scope_project_id, scope_agent_registration_id,
         effective_allowed_influence_json, temporal_validity, disposition, cognition_id, created_at_ms)
      VALUES ('proposal-1', 'sha256:migration-proposal', 'operation-1', 'historical first fact',
              'sha256:statement', 'ProjectDecision', 'PROJECT', 'project-1', NULL,
              '["RETRIEVAL"]', 'STANDING', 'COMMITTED', 'cognition-1', 1);
      INSERT INTO cg_semantic_relations
        (relation_id, revision_id, related_revision_id, relation, created_by_operation_id, created_at_ms)
      VALUES ('relation-1', 'revision-1', 'revision-2', 'CONTRADICTS', 'operation-1', 1);
    `);

    expect(runMigrations(db, defaultMigrationsDir)).toEqual([33, 34, 35, 36, 37, 38, 39]);
    expect(
      db.get<{ agent_instance_key: string }>(
        'SELECT agent_instance_key FROM uc_agent_registrations WHERE agent_registration_id = ?',
        'agent-legacy',
      ),
    ).toEqual({ agent_instance_key: 'primary' });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(
      db.all<{ table_name: string; n: number }>(
        `SELECT 'uc_local_agent_bindings' AS table_name, COUNT(*) AS n FROM uc_local_agent_bindings
         UNION ALL SELECT 'lag_agent_sessions', COUNT(*) FROM lag_agent_sessions
         UNION ALL SELECT 'uc_agent_project_mappings', COUNT(*) FROM uc_agent_project_mappings
         UNION ALL SELECT 'lag_connector_turns', COUNT(*) FROM lag_connector_turns`,
      ),
    ).toEqual([
      { table_name: 'uc_local_agent_bindings', n: 1 },
      { table_name: 'lag_agent_sessions', n: 1 },
      { table_name: 'uc_agent_project_mappings', n: 1 },
      { table_name: 'lag_connector_turns', n: 1 },
    ]);
    expect(
      db.all<{ table_name: string; temporal_validity: string; effective_from_ms: number | null; expires_at_ms: number | null }>(
        `SELECT 'cg_interpretations' AS table_name, temporal_validity, effective_from_ms, expires_at_ms
           FROM cg_interpretations
         UNION ALL
         SELECT 'cg_proposals', temporal_validity, effective_from_ms, expires_at_ms FROM cg_proposals
         UNION ALL
         SELECT 'cg_revisions', temporal_validity, effective_from_ms, expires_at_ms FROM cg_revisions
         ORDER BY table_name`,
      ),
    ).toEqual([
      { table_name: 'cg_interpretations', temporal_validity: 'STANDING', effective_from_ms: null, expires_at_ms: null },
      { table_name: 'cg_proposals', temporal_validity: 'STANDING', effective_from_ms: null, expires_at_ms: null },
      { table_name: 'cg_revisions', temporal_validity: 'STANDING', effective_from_ms: null, expires_at_ms: null },
      { table_name: 'cg_revisions', temporal_validity: 'STANDING', effective_from_ms: null, expires_at_ms: null },
    ]);

    const receiptsBefore = db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM app_read_model_work_receipts',
    )?.n ?? 0;
    db.run(
      `INSERT INTO cg_semantic_relations
         (relation_id, revision_id, related_revision_id, relation, created_by_operation_id, created_at_ms)
       VALUES ('relation-2', 'revision-2', 'revision-1', 'CONTRADICTS', 'operation-1', 2)`,
    );
    expect(
      db.get<{ n: number }>('SELECT COUNT(*) AS n FROM app_read_model_work_receipts')?.n,
    ).toBeGreaterThan(receiptsBefore);
    expect(() => db.run(
      `UPDATE cg_interpretations
       SET temporal_validity = 'EFFECTIVE_FROM', effective_from_ms = NULL, expires_at_ms = NULL
       WHERE interpretation_id = 'interpretation-1'`,
    )).toThrow(/CHECK/);
    expect(() => db.run(
      `UPDATE cg_proposals
       SET temporal_validity = 'EXPIRES_AT', effective_from_ms = NULL, expires_at_ms = NULL
       WHERE proposal_id = 'proposal-1'`,
    )).toThrow(/CHECK/);
    expect(() => db.run(
      `UPDATE cg_revisions
       SET temporal_validity = 'EFFECTIVE_DURING', effective_from_ms = 2, expires_at_ms = 2
       WHERE cognitive_revision_id = 'revision-1'`,
    )).toThrow(/CHECK/);
    // SQLite INTEGER affinity accepts a REAL unless the schema defends the
    // physical truth boundary explicitly.  F1-11 rejects fractions even for
    // a caller that bypasses the TypeScript repository.
    expect(() => db.run(
      `UPDATE cg_interpretations
       SET temporal_validity = 'EFFECTIVE_FROM', effective_from_ms = 1.5, expires_at_ms = NULL
       WHERE interpretation_id = 'interpretation-1'`,
    )).toThrow(/CHECK/);
    expect(() => db.run(
      `UPDATE cg_proposals
       SET temporal_validity = 'EFFECTIVE_FROM', effective_from_ms = 9007199254740992, expires_at_ms = NULL
       WHERE proposal_id = 'proposal-1'`,
    )).toThrow(/CHECK/);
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

    expect(runMigrations(db, defaultMigrationsDir)).toEqual(migrationVersions(3));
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

  it('migrates the deployed v15 lifecycle schema instead of assuming current migration files', () => {
    const v15Migrations = join(dir, 'v15-migrations');
    mkdirSync(v15Migrations);
    for (const file of readdirSync(defaultMigrationsDir)) {
      const version = Number(file.slice(0, 4));
      if (Number.isInteger(version) && version >= 1 && version <= 15) {
        copyFileSync(join(defaultMigrationsDir, file), join(v15Migrations, file));
      }
    }

    db = openDatabase(join(dir, 'test.db'), 5000);
    expect(runMigrations(db, v15Migrations)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
    ]);

    // Captured from the F0-12 database that had already applied migrations
    // 1..15. This predecessor shape is intentionally independent from the
    // current 0012 file: upgrade tests must exercise persisted schemas, not
    // reconstruct history from files that may have changed since deployment.
    db.exec(`
      DROP TABLE dl_lifecycle_participant_results;
      DROP TABLE dl_lifecycle_operations;

      CREATE TABLE dl_lifecycle_operations (
        operation_id TEXT PRIMARY KEY,
        target_type TEXT NOT NULL CHECK (target_type = 'source'),
        target_key TEXT NOT NULL,
        agent_registration_id TEXT NOT NULL,
        connector_installation_id TEXT NOT NULL,
        native_session_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        deletion_generation INTEGER NOT NULL CHECK (deletion_generation >= 1),
        source_generation INTEGER NOT NULL CHECK (source_generation >= 0),
        status TEXT NOT NULL CHECK (status IN ('pending', 'completed')),
        created_at_ms INTEGER NOT NULL,
        completed_at_ms INTEGER,
        UNIQUE (target_type, target_key, deletion_generation)
      );

      CREATE TABLE dl_lifecycle_participant_results (
        operation_id TEXT NOT NULL REFERENCES dl_lifecycle_operations (operation_id) ON DELETE CASCADE,
        participant_name TEXT NOT NULL,
        participant_order INTEGER NOT NULL CHECK (participant_order >= 0),
        status TEXT NOT NULL CHECK (status IN ('pending', 'completed')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        next_retry_at_ms INTEGER NOT NULL,
        last_error_code TEXT,
        completed_at_ms INTEGER,
        PRIMARY KEY (operation_id, participant_name),
        UNIQUE (operation_id, participant_order)
      );
    `);
    const legacyTargetKey = 'registration-legacy\u0000session-legacy';
    db.run(
      `INSERT INTO dl_lifecycle_operations
         (operation_id, target_type, target_key, agent_registration_id,
          connector_installation_id, native_session_id, project_id,
          deletion_generation, source_generation, status, created_at_ms,
          completed_at_ms)
       VALUES ('operation-legacy', 'source', ?, 'registration-legacy',
               'installation-legacy', 'session-legacy', 'project-legacy',
               2, 4, 'pending', 1, NULL)`,
      legacyTargetKey,
    );
    db.run(
      `INSERT INTO dl_lifecycle_participant_results
         (operation_id, participant_name, participant_order, status, attempts,
          next_retry_at_ms, last_error_code, completed_at_ms)
       VALUES ('operation-legacy', 'legacy-owner', 0, 'pending', 1,
               2, 'RETRYABLE_LEGACY_FAILURE', NULL)`,
    );

    expect(runMigrations(db, defaultMigrationsDir)).toEqual(migrationVersions(16));
    expect(
      db.all<{ name: string }>('PRAGMA table_info(dl_lifecycle_operations)'),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'turn_id' }),
        expect.objectContaining({ name: 'native_turn_id' }),
        expect.objectContaining({ name: 'failed_at_ms' }),
      ]),
    );
    expect(
      db.get<{
        operation_kind: string;
        target_identity_kind: string;
        turn_id: string | null;
        native_turn_id: string | null;
        status: string;
      }>(
        `SELECT operation_kind, target_identity_kind, turn_id, native_turn_id, status
         FROM dl_lifecycle_operations WHERE operation_id = 'operation-legacy'`,
      ),
    ).toEqual({
      operation_kind: 'DELETE_SOURCE',
      target_identity_kind: 'LEGACY_UNSCOPED',
      turn_id: null,
      native_turn_id: null,
      status: 'pending',
    });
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

    expect(runMigrations(db, defaultMigrationsDir)).toEqual(migrationVersions(17));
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

  it('migrates v17 conversation rows without changing source/revision/content ids', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    expect(runMigrations(db, migrationsThrough(dir, 'v17-migrations', 17))).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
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
          last_stop_cycle, state, opened_at_ms)
       VALUES ('turn-1', 'registration-1', 'installation-1', 'session-1',
               'native-turn-1', 1, 'project-1', 'EXACT', 2, NULL, 0, 1,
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
    const promptPayload = 'remember 你好 🧠\r\nsecond line';
    const stopPayload = 'answer café ☕ done';
    const promptSha = sha256Hex(promptPayload);
    const stopSha = sha256Hex(stopPayload);
    const promptIdentity = [
      'codex', 'installation-1', 'session-1', 'native-turn-1', 'USER_PROMPT_SUBMITTED',
    ].join('\u0000');
    const stopIdentity = [
      'codex', 'installation-1', 'session-1', 'native-turn-1',
      'ASSISTANT_STOP_OBSERVED', 'bridge-stop',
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
          'ASSISTANT_STOP_OBSERVED', 'assistant', 'native-turn-1', 1, 1,
          'content-stop', 1, 2, 0, NULL, 20, 20, 21)`,
      promptIdentity,
      stopIdentity,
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
          'native-turn-1', 1, 1, 'bridge-stop', ?, NULL, 'committed',
          'revision-stop', 1, 2, 0, NULL, 20, 20, 21, 0, NULL, NULL)`,
      promptIdentity,
      promptSha,
      stopIdentity,
      stopSha,
    );

    expect(runMigrations(db, defaultMigrationsDir)).toEqual(migrationVersions(18));

    expect(
      db.get<{
        source_kind: string;
        source_key: string;
        project_id: string;
        project_status: string;
        source_generation: number;
      }>(
        `SELECT source_kind, source_key, project_id, project_status, source_generation
         FROM se_sources WHERE source_id = 'source-1'`,
      ),
    ).toEqual({
      source_kind: 'AGENT_CONVERSATION',
      source_key: [
        'turn-1', 'registration-1', 'installation-1', 'session-1', 'native-turn-1', 'project-1',
      ].join('\u0000'),
      project_id: 'project-1',
      project_status: 'RESOLVED',
      source_generation: 1,
    });
    expect(
      db.get<{
        turn_id: string;
        agent_registration_id: string;
        connector_installation_id: string;
        native_session_id: string;
        native_turn_id: string;
      }>(
        `SELECT turn_id, agent_registration_id, connector_installation_id,
                native_session_id, native_turn_id
         FROM se_conversation_sources WHERE source_id = 'source-1'`,
      ),
    ).toEqual({
      turn_id: 'turn-1',
      agent_registration_id: 'registration-1',
      connector_installation_id: 'installation-1',
      native_session_id: 'session-1',
      native_turn_id: 'native-turn-1',
    });
    expect(
      db.all<{
        source_revision_id: string;
        project_id: string;
        revision_kind: string;
        parent_source_revision_id: string | null;
        content_id: string;
      }>(
        `SELECT source_revision_id, project_id, revision_kind,
                parent_source_revision_id, content_id
         FROM se_source_revisions ORDER BY revision_seq`,
      ),
    ).toEqual([
      {
        source_revision_id: 'revision-user',
        project_id: 'project-1',
        revision_kind: 'USER_PROMPT_SUBMITTED',
        parent_source_revision_id: null,
        content_id: 'content-user',
      },
      {
        source_revision_id: 'revision-stop',
        project_id: 'project-1',
        revision_kind: 'ASSISTANT_STOP_OBSERVED',
        parent_source_revision_id: 'revision-user',
        content_id: 'content-stop',
      },
    ]);
    expect(
      db.all<{ role: string; fragment_ordinal: number; project_id: string; agent_registration_id: string }>(
        `SELECT role, fragment_ordinal, project_id, agent_registration_id
         FROM se_evidence ORDER BY fragment_ordinal, role`,
      ),
    ).toEqual([
      {
        role: 'AGENT_GENERATED',
        fragment_ordinal: 1,
        project_id: 'project-1',
        agent_registration_id: 'registration-1',
      },
      {
        role: 'USER',
        fragment_ordinal: 1,
        project_id: 'project-1',
        agent_registration_id: 'registration-1',
      },
    ]);
    const promptSpan = db.get<{
      start_utf8_byte: number;
      end_utf8_byte: number;
      quote_sha256: string;
    }>(
      `SELECT span.start_utf8_byte, span.end_utf8_byte, span.quote_sha256
       FROM se_evidence_spans AS span
       JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
       WHERE evidence.source_revision_id = 'revision-user'`,
    );
    expect(promptSpan).toEqual({
      start_utf8_byte: 0,
      end_utf8_byte: Buffer.byteLength(promptPayload, 'utf8'),
      quote_sha256: promptSha,
    });
    // Multibyte content proves the span counts UTF-8 bytes, not UTF-16 units.
    expect(Buffer.byteLength(promptPayload, 'utf8')).toBeGreaterThan(promptPayload.length);
    const stopSpan = db.get<{ start_utf8_byte: number; end_utf8_byte: number; quote_sha256: string }>(
      `SELECT span.start_utf8_byte, span.end_utf8_byte, span.quote_sha256
       FROM se_evidence_spans AS span
       JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
       WHERE evidence.source_revision_id = 'revision-stop'`,
    );
    expect(stopSpan).toEqual({
      start_utf8_byte: 0,
      end_utf8_byte: Buffer.byteLength(stopPayload, 'utf8'),
      quote_sha256: stopSha,
    });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('refuses migration 0035 when a historical USER_GLOBAL revision has no real command owner', () => {
    db = openDatabase(join(dir, 'orphan-global.db'), 5000);
    runMigrations(db, migrationsThrough(dir, 'v30-orphan-global', 30));
    db.exec(`
      INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle, created_at_ms)
      VALUES ('cognition-orphan', 'revision-orphan', 'ACTIVE', 1);
      INSERT INTO cg_revisions
        (cognitive_revision_id, cognition_id, revision_no, statement, type, effective_scope,
         scope_project_id, scope_agent_registration_id, allowed_influence_json,
         temporal_validity, uncertainty, assertion, created_by_operation_id, created_at_ms)
      VALUES ('revision-orphan', 'cognition-orphan', 1, 'orphan global fact',
              'UserPreference', 'USER_GLOBAL', 'project-orphan', NULL, '["RETRIEVAL"]',
              'STANDING', 'LOW', 'USER_CONFIRMED', 'missing-operation', 1);
    `);

    expect(() => runMigrations(db, defaultMigrationsDir)).toThrow(
      /migration 0035 predecessor: 1 USER_GLOBAL revision\(s\) missing explicit command owner/,
    );
    expect(
      db.get<{ version: number | null }>('SELECT MAX(version) AS version FROM app_schema_migrations'),
    ).toEqual({ version: 34 });
    expect(
      db.get<{ kind: string | null; command_id: string | null }>(
        `SELECT scope_authorization_kind AS kind,
                scope_authorization_command_id AS command_id
         FROM cg_revisions WHERE cognitive_revision_id = 'revision-orphan'`,
      ),
    ).toEqual({ kind: null, command_id: null });
  });

  it('accepts a v38 browser scope decision produced by the current UserControl owner', () => {
    db = openDatabase(join(dir, 'browser-owner-v38.db'), 5000);
    expect(runMigrations(db, migrationsThrough(dir, 'browser-owner-v38', 38)))
      .toEqual(migrationVersions(1, 38));
    const userControl = new UserControl(new SqliteUserControlRepository(db));
    const projectId = userControl.createProject('Browser scope owner').projectId;
    db.run(
      `INSERT INTO cg_triggers
         (trigger_id, kind, observed_deletion_generation, processor_version, priority, created_at_ms)
       VALUES ('trigger-browser-owner', 'EXPLICIT_COMMAND', 0, 'owner-fixture', 100, 1)`,
    );
    db.run(
      `INSERT INTO cg_operations
         (operation_id, trigger_id, state, input_digest, created_at_ms, updated_at_ms, terminal_at_ms)
       VALUES ('operation-browser-owner', 'trigger-browser-owner', 'completed',
               'sha256:browser-owner', 1, 1, 1)`,
    );
    db.run(
      `INSERT INTO cg_explicit_commands
         (command_id, operation_id, channel, command_kind, command_text, project_id,
          caller_idempotency_key, target_hint_json, created_at_ms)
       VALUES ('command-browser-owner', 'operation-browser-owner', 'BROWSER', 'CHANGE_SCOPE',
               'Keep this for the current project.', ?, 'browser-owner',
               '{"requestedScope":"USER_GLOBAL","scopeAuthorizationBasis":"BROWSER_SCOPE_DIALOG"}', 1)`,
      projectId,
    );
    const authorization = userControl.authorizeCognitionScopeChange({
      projectId,
      requestedScope: 'USER_GLOBAL',
      scopeAgentRegistrationId: null,
      commandChannel: 'BROWSER',
      commandText: 'Keep this for the current project.',
      commandId: 'command-browser-owner',
      authorizationBasis: 'BROWSER_SCOPE_DIALOG',
    });
    db.run(
      `INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle, created_at_ms)
       VALUES ('cognition-browser-owner', 'revision-browser-owner', 'ACTIVE', 1)`,
    );
    db.run(
      `INSERT INTO cg_revisions
         (cognitive_revision_id, cognition_id, revision_no, statement, type, effective_scope,
          scope_project_id, scope_agent_registration_id, allowed_influence_json,
          temporal_validity, uncertainty, assertion, created_by_operation_id,
          scope_authorization_kind, scope_authorization_command_id, created_at_ms)
       VALUES ('revision-browser-owner', 'cognition-browser-owner', 1, 'browser-owned global fact',
               'UserPreference', ?, ?, ?, '["RETRIEVAL"]', 'STANDING', 'LOW', 'USER_CONFIRMED',
               'operation-browser-owner', ?, ?, 1)`,
      authorization.effectiveScope,
      projectId,
      authorization.scopeAgentRegistrationId,
      authorization.authorizationBasis,
      authorization.authorizationCommandId,
    );

    expect(runMigrations(db, defaultMigrationsDir)).toEqual([39]);
    expect(
      db.get<{ kind: string; command_id: string }>(
        `SELECT scope_authorization_kind AS kind,
                scope_authorization_command_id AS command_id
         FROM cg_revisions WHERE cognitive_revision_id = 'revision-browser-owner'`,
      ),
    ).toEqual({ kind: 'BROWSER_SCOPE_DIALOG', command_id: 'command-browser-owner' });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('refuses migration 0039 when released 0035 inferred authorization from command ownership alone', () => {
    db = openDatabase(join(dir, 'ambiguous-global.db'), 5000);
    runMigrations(db, migrationsThrough(dir, 'v30-ambiguous-global', 30));
    db.exec(`
      INSERT INTO cg_triggers
        (trigger_id, kind, observed_deletion_generation, processor_version, priority, created_at_ms)
      VALUES ('trigger-ambiguous', 'EXPLICIT_COMMAND', 0, 'legacy-fixture', 100, 1);
      INSERT INTO cg_operations
        (operation_id, trigger_id, state, input_digest, created_at_ms, updated_at_ms, terminal_at_ms)
      VALUES ('operation-ambiguous', 'trigger-ambiguous', 'completed',
              'sha256:ambiguous', 1, 1, 1);
      INSERT INTO cg_explicit_commands
        (command_id, operation_id, channel, command_kind, command_text,
         caller_idempotency_key, target_hint_json, created_at_ms)
      VALUES ('command-ambiguous', 'operation-ambiguous', 'BROWSER', 'CHANGE_SCOPE',
              'Keep this for the current project.', 'migration-ambiguous',
              '{"requestedScope":"USER_GLOBAL"}', 1);
      INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle, created_at_ms)
      VALUES ('cognition-ambiguous', 'revision-ambiguous', 'ACTIVE', 1);
      INSERT INTO cg_revisions
        (cognitive_revision_id, cognition_id, revision_no, statement, type, effective_scope,
         scope_project_id, scope_agent_registration_id, allowed_influence_json,
         temporal_validity, uncertainty, assertion, created_by_operation_id, created_at_ms)
      VALUES ('revision-ambiguous', 'cognition-ambiguous', 1, 'ambiguous global fact',
              'UserPreference', 'USER_GLOBAL', 'project-ambiguous', NULL, '["RETRIEVAL"]',
              'STANDING', 'LOW', 'USER_CONFIRMED', 'operation-ambiguous', 1);
    `);

    expect(runMigrations(db, migrationsThrough(dir, 'released-v38-ambiguous-global', 38)))
      .toEqual(migrationVersions(31, 38));
    expect(
      db.get<{ kind: string | null; command_id: string | null }>(
        `SELECT scope_authorization_kind AS kind,
                scope_authorization_command_id AS command_id
         FROM cg_revisions WHERE cognitive_revision_id = 'revision-ambiguous'`,
      ),
    ).toEqual({ kind: 'COMMAND_TEXT', command_id: 'command-ambiguous' });

    expect(() => runMigrations(db, defaultMigrationsDir)).toThrow(
      /migration 0039 predecessor: USER_GLOBAL revision revision-ambiguous has no auditable authorization evidence/,
    );
    expect(
      db.get<{ version: number | null }>('SELECT MAX(version) AS version FROM app_schema_migrations'),
    ).toEqual({ version: 38 });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('refuses migration 0039 when a HOOK command contains affirmative text without user authorization', () => {
    db = openDatabase(join(dir, 'hook-global.db'), 5000);
    runMigrations(db, migrationsThrough(dir, 'v30-hook-global', 30));
    db.exec(`
      INSERT INTO cg_triggers
        (trigger_id, kind, observed_deletion_generation, processor_version, priority, created_at_ms)
      VALUES ('trigger-hook', 'EXPLICIT_COMMAND', 0, 'legacy-fixture', 100, 1);
      INSERT INTO cg_operations
        (operation_id, trigger_id, state, input_digest, created_at_ms, updated_at_ms, terminal_at_ms)
      VALUES ('operation-hook', 'trigger-hook', 'completed', 'sha256:hook', 1, 1, 1);
      INSERT INTO cg_explicit_commands
        (command_id, operation_id, channel, command_kind, command_text, agent_registration_id,
         caller_idempotency_key, target_hint_json, created_at_ms)
      VALUES ('command-hook', 'operation-hook', 'HOOK', 'CHANGE_SCOPE',
              'Use this across all projects.', 'agent-hook', 'migration-hook', NULL, 1);
      INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle, created_at_ms)
      VALUES ('cognition-hook', 'revision-hook', 'ACTIVE', 1);
      INSERT INTO cg_revisions
        (cognitive_revision_id, cognition_id, revision_no, statement, type, effective_scope,
         scope_project_id, scope_agent_registration_id, allowed_influence_json,
         temporal_validity, uncertainty, assertion, created_by_operation_id, created_at_ms)
      VALUES ('revision-hook', 'cognition-hook', 1, 'hook global fact',
              'UserPreference', 'USER_GLOBAL', 'project-hook', NULL, '["RETRIEVAL"]',
              'STANDING', 'LOW', 'USER_CONFIRMED', 'operation-hook', 1);
    `);

    expect(runMigrations(db, migrationsThrough(dir, 'released-v38-hook-global', 38)))
      .toEqual(migrationVersions(31, 38));
    expect(() => runMigrations(db, defaultMigrationsDir)).toThrow(
      /migration 0039 predecessor: USER_GLOBAL revision revision-hook has no auditable authorization evidence/,
    );
    expect(
      db.get<{ version: number | null }>('SELECT MAX(version) AS version FROM app_schema_migrations'),
    ).toEqual({ version: 38 });
  });

  it('audits the published 0030-0032 schema before serving a tampered database', () => {
    db = openDatabase(join(dir, 'tampered-schema.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    db.exec(`
      DROP INDEX ct_context_decisions_pack_cognition;
      CREATE INDEX ct_context_decisions_pack_cognition
        ON ct_context_decisions (cognition_id);
    `);

    expect(() => runMigrations(db, defaultMigrationsDir)).toThrow(
      /schema invariant after migration 0032: ct_context_decisions_pack_cognition expected \(pack_id, cognition_id\)/,
    );
  });

  it('backfills one immutable evaluation time for historical Context packs in migration 0036', () => {
    db = openDatabase(join(dir, 'historical-context-pack.db'), 5000);
    runMigrations(db, migrationsThrough(dir, 'v35-context-pack', 35));
    db.run(
      `INSERT INTO ct_context_packs
         (pack_id, pack_identity, request_identity, run_id, project_id,
          agent_registration_id, connector_installation_id, agent_session_generation,
          native_session_id, native_turn_id, context_permission_generation,
          deletion_generation_observed, cognition_watermark, renderer_version,
          rendered_content, truncated, created_at_ms, invalidated_at_ms, invalidation_reason)
       VALUES ('pack-historical', 'identity-historical', 'request-historical',
               'run-historical', 'project-1', 'agent-1', 'installation-1', 1,
               'session-1', 'turn-1', 1, 0, '7', 'renderer-v1', '', 0,
               1700000000000, NULL, NULL)`,
    );

    expect(runMigrations(db, defaultMigrationsDir)).toEqual([36, 37, 38, 39]);
    expect(db.get<{ evaluated_at_ms: number }>(
      "SELECT evaluated_at_ms FROM ct_context_packs WHERE pack_id = 'pack-historical'",
    )).toEqual({ evaluated_at_ms: 1_700_000_000_000 });
    expect(() => db.run(
      `INSERT INTO ct_context_packs
         (pack_id, pack_identity, request_identity, run_id, project_id,
          agent_registration_id, connector_installation_id, agent_session_generation,
          native_session_id, native_turn_id, context_permission_generation,
          deletion_generation_observed, cognition_watermark, renderer_version,
          rendered_content, truncated, created_at_ms, invalidated_at_ms, invalidation_reason,
          evaluated_at_ms)
       VALUES ('pack-invalid', 'identity-invalid', 'request-invalid', 'run-invalid',
               'project-1', 'agent-1', 'installation-1', 1, 'session-1', 'turn-2',
               1, 0, '7', 'renderer-v1', '', 0, 1700000000001, NULL, NULL, NULL)`,
    )).toThrow(/Context Pack evaluated_at_ms is required/);
  });

  it('drops the historical profile timeout without changing the catalog owner or profile generation', () => {
    db = openDatabase(join(dir, 'duplicate-timeout-owner.db'), 5000);
    runMigrations(db, migrationsThrough(dir, 'v36-duplicate-timeout', 36));
    db.run(
      `INSERT INTO uc_cognition_model_profiles
         (profile_id, adapter_kind, endpoint_url, model_id, processing_location,
          credential_ref, credential_fingerprint, input_budget_tokens,
          output_budget_tokens, timeout_ms, state, generation, created_at_ms, updated_at_ms)
       VALUES ('profile-1', 'OPENAI_COMPATIBLE', 'http://127.0.0.1:11434/v1',
               'model-1', 'LOCAL', NULL, NULL, 4096, 1024, 120000,
               'active', 7, 1, 1)`,
    );
    db.run(
      `INSERT INTO app_configuration_values (key, value_json, revision, updated_at_ms)
       VALUES ('cognition.model.timeout_ms', '1000', 1, 1)`,
    );

    expect(runMigrations(db, defaultMigrationsDir)).toEqual([37, 38, 39]);
    expect(
      db.all<{ name: string }>("SELECT name FROM pragma_table_info('uc_cognition_model_profiles')")
        .map((column) => column.name),
    ).not.toContain('timeout_ms');
    expect(db.get<{ generation: number; state: string }>(
      "SELECT generation, state FROM uc_cognition_model_profiles WHERE profile_id = 'profile-1'",
    )).toEqual({ generation: 7, state: 'active' });
    expect(db.get<{ value_json: string; revision: number }>(
      "SELECT value_json, revision FROM app_configuration_values WHERE key = 'cognition.model.timeout_ms'",
    )).toEqual({ value_json: '1000', revision: 1 });
  });

  it('migrates the historical v17 source shape by taking each canonical turn from its revisions', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    expect(
      runMigrations(
        db,
        migrationsThroughWithHistoricalSourceShape(dir, 'historical-v17-migrations', 17),
      ),
    ).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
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
          last_stop_cycle, state, opened_at_ms, ended_at_ms)
       VALUES
         ('turn-a', 'registration-1', 'installation-1', 'session-1',
          'native-turn-a', 1, 'project-1', 'EXACT', 2, NULL, 0, 0,
          'ENDED', 1, 2),
         ('turn-b', 'registration-1', 'installation-1', 'session-1',
          'native-turn-b', 1, 'project-1', 'EXACT', 2, NULL, 0, 0,
          'OPEN', 3, NULL)`,
    );
    // This is the exact released v17 shape: a session-scoped Source has no
    // source-level turn columns, while each revision carries the true turn.
    db.run(
      `INSERT INTO se_sources
         (source_id, agent_registration_id, connector_installation_id,
          native_session_id, project_id, source_generation, provenance_scope,
          created_at_ms)
       VALUES ('source-session', 'registration-1', 'installation-1',
               'session-1', 'project-1', 1, 'SCOPED', 1)`,
    );
    db.run(
      `INSERT INTO se_content_objects (content_id, sha256, payload, created_at_ms)
       VALUES ('content-a', ?, 'first turn', 1), ('content-b', ?, 'second turn', 2)`,
      sha256Hex('first turn'),
      sha256Hex('second turn'),
    );
    db.run(
      `INSERT INTO se_source_revisions
         (source_revision_id, source_id, turn_id, event_identity_key,
          acceptance_seq, revision_seq, event_kind, role, native_turn_id,
          stop_cycle, stop_hook_active, content_id, agent_session_generation,
          permission_generation, deletion_generation_observed, occurred_at_ms,
          captured_at_ms, received_at_ms, committed_at_ms)
       VALUES
         ('revision-a', 'source-session', 'turn-a', 'event-a', 1, 1,
          'USER_PROMPT_SUBMITTED', 'user', 'native-turn-a', NULL, NULL,
          'content-a', 1, 2, 0, NULL, 10, 10, 11),
         ('revision-b', 'source-session', 'turn-b', 'event-b', 2, 2,
          'USER_PROMPT_SUBMITTED', 'user', 'native-turn-b', NULL, NULL,
          'content-b', 1, 2, 0, NULL, 20, 20, 21)`,
    );

    expect(
      runMigrations(
        db,
        migrationsThroughWithHistoricalSourceShape(dir, 'historical-v18-migrations', 18),
      ),
    ).toEqual([18]);

    const conversations = db.all<{
      source_id: string;
      source_key: string;
      turn_id: string;
      native_turn_id: string;
    }>(
      `SELECT source.source_id, source.source_key, conversation.turn_id,
              conversation.native_turn_id
       FROM se_sources AS source
       JOIN se_conversation_sources AS conversation
         ON conversation.source_id = source.source_id
       ORDER BY conversation.turn_id`,
    );
    expect(conversations).toHaveLength(2);
    expect(conversations[0]).toEqual({
      source_id: 'source-session',
      source_key: [
        'turn-a', 'registration-1', 'installation-1', 'session-1', 'native-turn-a', 'project-1',
      ].join('\u0000'),
      turn_id: 'turn-a',
      native_turn_id: 'native-turn-a',
    });
    expect(conversations[1]).toMatchObject({
      source_key: [
        'turn-b', 'registration-1', 'installation-1', 'session-1', 'native-turn-b', 'project-1',
      ].join('\u0000'),
      turn_id: 'turn-b',
      native_turn_id: 'native-turn-b',
    });
    expect(conversations[1]?.source_id).not.toBe('source-session');
    expect(
      db.all<{ source_revision_id: string; source_id: string; parent_source_revision_id: string | null }>(
        `SELECT source_revision_id, source_id, parent_source_revision_id
         FROM se_source_revisions ORDER BY source_revision_id`,
      ),
    ).toEqual([
      {
        source_revision_id: 'revision-a',
        source_id: 'source-session',
        parent_source_revision_id: null,
      },
      {
        source_revision_id: 'revision-b',
        source_id: conversations[1]?.source_id,
        parent_source_revision_id: null,
      },
    ]);
    expect(
      db.all<{ source_id: string; alias_key: string; legacy_source_id: string }>(
        'SELECT source_id, alias_key, legacy_source_id FROM se_source_aliases',
      ),
    ).toEqual([
      {
        source_id: conversations[1]?.source_id,
        alias_key: [
          'turn-b', 'registration-1', 'installation-1', 'session-1', 'native-turn-b', 'project-1',
        ].join('\u0000'),
        legacy_source_id: 'source-session',
      },
    ]);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('does not invent a no-revision historical Source turn when common facts are ambiguous', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(
      db,
      migrationsThroughWithHistoricalSourceShape(dir, 'historical-no-revision-v17-migrations', 17),
    );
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
      `INSERT INTO lag_connector_turns
         (turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, agent_session_generation,
          project_id, project_resolution, capture_permission_generation,
          context_permission_generation, deletion_generation_observed,
          last_stop_cycle, state, opened_at_ms, ended_at_ms)
       VALUES
         ('turn-unique', 'registration-1', 'installation-1', 'session-unique',
          'native-unique', 1, 'project-1', 'EXACT', NULL, NULL, 0, 0,
          'OPEN', 1, NULL),
         ('turn-first', 'registration-1', 'installation-1', 'session-ambiguous',
          'native-first', 1, 'project-1', 'EXACT', NULL, NULL, 0, 0,
          'ENDED', 1, 2),
         ('turn-second', 'registration-1', 'installation-1', 'session-ambiguous',
          'native-second', 1, 'project-1', 'EXACT', NULL, NULL, 0, 0,
          'OPEN', 3, NULL)`,
    );
    db.run(
      `INSERT INTO se_sources
         (source_id, agent_registration_id, connector_installation_id,
          native_session_id, project_id, source_generation, provenance_scope,
          created_at_ms)
       VALUES
         ('source-unique', 'registration-1', 'installation-1', 'session-unique',
          'project-1', 1, 'SCOPED', 1),
         ('source-ambiguous', 'registration-1', 'installation-1', 'session-ambiguous',
          'project-1', 1, 'SCOPED', 1)`,
    );

    expect(
      runMigrations(
        db,
        migrationsThroughWithHistoricalSourceShape(dir, 'historical-no-revision-v18-migrations', 18),
      ),
    ).toEqual([18]);

    expect(
      db.all<{
        source_id: string;
        source_key: string;
        project_status: string;
        turn_id: string | null;
        native_turn_id: string | null;
      }>(
        `SELECT source.source_id, source.source_key, source.project_status,
                conversation.turn_id, conversation.native_turn_id
         FROM se_sources AS source
         JOIN se_conversation_sources AS conversation
           ON conversation.source_id = source.source_id
         ORDER BY source.source_id`,
      ),
    ).toEqual([
      {
        source_id: 'source-ambiguous',
        source_key: ['registration-1', 'session-ambiguous'].join('\u0000'),
        project_status: 'RESOLVED',
        turn_id: null,
        native_turn_id: null,
      },
      {
        source_id: 'source-unique',
        source_key: [
          'turn-unique', 'registration-1', 'installation-1', 'session-unique', 'native-unique', 'project-1',
        ].join('\u0000'),
        project_status: 'RESOLVED',
        turn_id: 'turn-unique',
        native_turn_id: 'native-unique',
      },
    ]);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('preserves a current v17 Source turn without revisions even when its common facts are ambiguous', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, migrationsThrough(dir, 'current-no-revision-v17-migrations', 17));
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
      `INSERT INTO lag_connector_turns
         (turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, agent_session_generation,
          project_id, project_resolution, capture_permission_generation,
          context_permission_generation, deletion_generation_observed,
          last_stop_cycle, state, opened_at_ms, ended_at_ms)
       VALUES
         ('turn-recorded', 'registration-1', 'installation-1', 'session-1',
          'native-recorded', 1, 'project-1', 'EXACT', NULL, NULL, 0, 0,
          'ENDED', 1, 2),
         ('turn-other', 'registration-1', 'installation-1', 'session-1',
          'native-other', 1, 'project-1', 'EXACT', NULL, NULL, 0, 0,
          'OPEN', 3, NULL)`,
    );
    db.run(
      `INSERT INTO se_sources
         (source_id, turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, project_id, source_generation,
          provenance_scope, created_at_ms)
       VALUES ('source-recorded', 'turn-recorded', 'registration-1', 'installation-1',
               'session-1', 'native-recorded', 'project-1', 1, 'SCOPED', 1)`,
    );

    expect(runMigrations(db, defaultMigrationsDir)).toEqual(migrationVersions(18));
    expect(
      db.get<{ source_key: string; turn_id: string; native_turn_id: string }>(
        `SELECT source.source_key, conversation.turn_id, conversation.native_turn_id
         FROM se_sources AS source
         JOIN se_conversation_sources AS conversation
           ON conversation.source_id = source.source_id
         WHERE source.source_id = 'source-recorded'`,
      ),
    ).toEqual({
      source_key: [
        'turn-recorded', 'registration-1', 'installation-1', 'session-1',
        'native-recorded', 'project-1',
      ].join('\u0000'),
      turn_id: 'turn-recorded',
      native_turn_id: 'native-recorded',
    });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('splits legacy multi-project lineage and records aliases', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    expect(runMigrations(db, migrationsThrough(dir, 'v17-migrations', 17))).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
    ]);
    db.run(
      `INSERT INTO uc_projects (project_id, name, created_at_ms, updated_at_ms)
       VALUES ('project-a', 'A', 1, 1), ('project-b', 'B', 1, 1)`,
    );
    db.run(
      `INSERT INTO uc_agent_registrations
         (agent_registration_id, agent_type, created_at_ms, updated_at_ms)
       VALUES ('registration-legacy', 'codex', 1, 1)`,
    );
    const payloads = {
      a1: 'first 项目 note',
      a2: 'first answer',
      b1: 'second project note 🧠',
    };
    db.run(
      `INSERT INTO se_content_objects (content_id, sha256, payload, created_at_ms)
       VALUES ('content-a1', ?, ?, 1), ('content-a2', ?, ?, 2), ('content-b1', ?, ?, 3)`,
      sha256Hex(payloads.a1),
      payloads.a1,
      sha256Hex(payloads.a2),
      payloads.a2,
      sha256Hex(payloads.b1),
      payloads.b1,
    );
    db.run(
      `INSERT INTO se_sources
         (source_id, turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, project_id, source_generation,
          provenance_scope, created_at_ms)
       VALUES ('source-legacy', NULL, 'registration-legacy', 'legacy-unscoped',
               'session-legacy', NULL, NULL, 2, 'LEGACY_UNSCOPED', 1)`,
    );
    db.run(
      `INSERT INTO se_source_revisions
         (source_revision_id, source_id, turn_id, event_identity_key,
          acceptance_seq, revision_seq, event_kind, role, native_turn_id,
          stop_cycle, stop_hook_active, content_id, agent_session_generation,
          permission_generation, deletion_generation_observed, occurred_at_ms,
          captured_at_ms, received_at_ms, committed_at_ms)
       VALUES
         ('revision-a1', 'source-legacy', NULL, 'legacy:a1', 1, 1,
          'USER_PROMPT_SUBMITTED', 'user', 'native-turn-a', NULL, NULL,
          'content-a1', NULL, NULL, NULL, NULL, NULL, 100, 101),
         ('revision-a2', 'source-legacy', NULL, 'legacy:a2', 2, 2,
          'ASSISTANT_STOP_OBSERVED', 'assistant', 'native-turn-a', 1, 1,
          'content-a2', NULL, NULL, NULL, NULL, NULL, 200, 201),
         ('revision-b1', 'source-legacy', NULL, 'legacy:b1', 3, 3,
          'USER_PROMPT_SUBMITTED', 'user', 'native-turn-b', NULL, NULL,
          'content-b1', NULL, NULL, NULL, NULL, NULL, 300, 301)`,
    );
    // Only still-surviving ConnectorInbox receipts carry the capture-time
    // Project for legacy revisions; they are the migration's cross evidence.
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
         (1, 'inbox-a1', 'legacy:inbox:a1', NULL, 'registration-legacy',
          'legacy-unscoped', 1, 'project-a', 'LEGACY_UNSCOPED',
          'USER_PROMPT_SUBMITTED', 'session-legacy', 'native-turn-a', NULL,
          NULL, 'bridge-a1', ?, NULL, 'committed', 'revision-a1', 2, 2, 0,
          NULL, 100, 100, 101, 0, NULL, NULL),
         (2, 'inbox-a2', 'legacy:inbox:a2', NULL, 'registration-legacy',
          'legacy-unscoped', 1, 'project-a', 'LEGACY_UNSCOPED',
          'ASSISTANT_STOP_OBSERVED', 'session-legacy', 'native-turn-a', 1, 1,
          'bridge-a2', ?, NULL, 'committed', 'revision-a2', 2, 2, 0,
          NULL, 200, 200, 201, 0, NULL, NULL),
         (3, 'inbox-b1', 'legacy:inbox:b1', NULL, 'registration-legacy',
          'legacy-unscoped', 1, 'project-b', 'LEGACY_UNSCOPED',
          'USER_PROMPT_SUBMITTED', 'session-legacy', 'native-turn-b', NULL,
          NULL, 'bridge-b1', ?, NULL, 'committed', 'revision-b1', 2, 2, 0,
          NULL, 300, 300, 301, 0, NULL, NULL)`,
      sha256Hex(payloads.a1),
      sha256Hex(payloads.a2),
      sha256Hex(payloads.b1),
    );

    expect(runMigrations(db, defaultMigrationsDir)).toEqual(migrationVersions(18));

    const sources = db.all<{
      source_id: string;
      project_id: string;
      project_status: string;
      source_generation: number;
      source_key: string;
    }>(
      `SELECT source_id, project_id, project_status, source_generation, source_key
       FROM se_sources ORDER BY project_id`,
    );
    expect(sources).toHaveLength(2);
    expect(sources[0]).toEqual({
      source_id: 'source-legacy',
      project_id: 'project-a',
      project_status: 'RESOLVED',
      source_generation: 2,
      source_key: ['registration-legacy', 'session-legacy'].join('\u0000'),
    });
    const splitSource = sources[1];
    expect(splitSource?.source_id).not.toBe('source-legacy');
    expect(splitSource).toMatchObject({
      project_id: 'project-b',
      project_status: 'RESOLVED',
      source_generation: 2,
      source_key: ['registration-legacy', 'session-legacy', 'project', 'project-b'].join('\u0000'),
    });
    expect(
      db.all<{ source_revision_id: string; source_id: string; project_id: string; parent_source_revision_id: string | null }>(
        `SELECT source_revision_id, source_id, project_id, parent_source_revision_id
         FROM se_source_revisions ORDER BY revision_seq`,
      ),
    ).toEqual([
      {
        source_revision_id: 'revision-a1',
        source_id: 'source-legacy',
        project_id: 'project-a',
        parent_source_revision_id: null,
      },
      {
        source_revision_id: 'revision-a2',
        source_id: 'source-legacy',
        project_id: 'project-a',
        parent_source_revision_id: 'revision-a1',
      },
      {
        source_revision_id: 'revision-b1',
        source_id: splitSource?.source_id,
        project_id: 'project-b',
        parent_source_revision_id: null,
      },
    ]);
    expect(
      db.all<{ source_id: string; alias_key: string; legacy_source_id: string }>(
        'SELECT source_id, alias_key, legacy_source_id FROM se_source_aliases',
      ),
    ).toEqual([
      {
        source_id: splitSource?.source_id,
        alias_key: ['registration-legacy', 'session-legacy'].join('\u0000'),
        legacy_source_id: 'source-legacy',
      },
    ]);
    expect(
      db.all<{ source_revision_id: string; role: string; project_id: string }>(
        `SELECT source_revision_id, role, project_id FROM se_evidence
         ORDER BY source_revision_id`,
      ),
    ).toEqual([
      { source_revision_id: 'revision-a1', role: 'USER', project_id: 'project-a' },
      { source_revision_id: 'revision-a2', role: 'AGENT_GENERATED', project_id: 'project-a' },
      { source_revision_id: 'revision-b1', role: 'USER', project_id: 'project-b' },
    ]);
    expect(
      db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM se_conversation_sources
         WHERE agent_registration_id = 'registration-legacy'
           AND native_session_id = 'session-legacy' AND turn_id IS NULL`,
      )?.n,
    ).toBe(2);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('keeps unresolved project evidence but denies cognition eligibility', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    expect(runMigrations(db, migrationsThrough(dir, 'v17-migrations', 17))).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
    ]);
    db.run(
      `INSERT INTO uc_projects (project_id, name, created_at_ms, updated_at_ms)
       VALUES ('project-a', 'A', 1, 1)`,
    );
    db.run(
      `INSERT INTO uc_agent_registrations
         (agent_registration_id, agent_type, created_at_ms, updated_at_ms)
       VALUES ('registration-legacy', 'codex', 1, 1)`,
    );
    const payload = 'orphan 内容 without receipt';
    db.run(
      `INSERT INTO se_content_objects (content_id, sha256, payload, created_at_ms)
       VALUES ('content-orphan', ?, ?, 1)`,
      sha256Hex(payload),
      payload,
    );
    db.run(
      `INSERT INTO se_sources
         (source_id, turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, project_id, source_generation,
          provenance_scope, created_at_ms)
       VALUES ('source-orphan', NULL, 'registration-legacy', 'legacy-unscoped',
               'session-orphan', NULL, NULL, 1, 'LEGACY_UNSCOPED', 1)`,
    );
    // The terminal Inbox receipt was already purged: no capture-time Project
    // evidence survives, so the migration must not guess one.
    db.run(
      `INSERT INTO se_source_revisions
         (source_revision_id, source_id, turn_id, event_identity_key,
          acceptance_seq, revision_seq, event_kind, role, native_turn_id,
          stop_cycle, stop_hook_active, content_id, agent_session_generation,
          permission_generation, deletion_generation_observed, occurred_at_ms,
          captured_at_ms, received_at_ms, committed_at_ms)
       VALUES ('revision-orphan', 'source-orphan', NULL, 'legacy:orphan', 1, 1,
               'USER_PROMPT_SUBMITTED', 'user', 'native-turn-orphan', NULL,
               NULL, 'content-orphan', NULL, NULL, NULL, NULL, NULL, 100, 101)`,
    );

    expect(runMigrations(db, defaultMigrationsDir)).toEqual(migrationVersions(18));

    expect(
      db.get<{ project_id: string | null; project_status: string }>(
        `SELECT project_id, project_status FROM se_sources WHERE source_id = 'source-orphan'`,
      ),
    ).toEqual({ project_id: null, project_status: 'LEGACY_PROJECT_UNRESOLVED' });
    expect(
      db.get<{ project_id: string | null }>(
        `SELECT project_id FROM se_source_revisions WHERE source_revision_id = 'revision-orphan'`,
      ),
    ).toEqual({ project_id: null });
    const evidence = db.get<{ evidence_id: string; role: string; project_id: string | null }>(
      `SELECT evidence_id, role, project_id FROM se_evidence
       WHERE source_revision_id = 'revision-orphan'`,
    );
    expect(evidence).toMatchObject({ role: 'USER', project_id: null });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);

    // Still readable for user repair, but never eligible for Cognition/Context.
    const sourceEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(db),
      new DataLifecycle(new SqliteDataLifecycleRepository(db)),
    );
    const span = db.get<{ evidence_span_id: string }>(
      `SELECT evidence_span_id FROM se_evidence_spans WHERE evidence_id = ?`,
      evidence?.evidence_id as string,
    );
    const bundle = sourceEvidence.read({
      mode: 'EXACT_SPANS',
      projectId: 'project-a',
      purpose: 'USER_INSPECTION',
      evidenceSpanIds: [span?.evidence_span_id as string],
    });
    expect(bundle.spans).toHaveLength(1);
    expect(bundle.spans[0]).toMatchObject({
      projectId: null,
      eligibleForCognition: false,
      eligibleForContext: false,
      quote: payload,
    });
  });

  it('marks conflicting modern project evidence as unresolved instead of guessing', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    expect(runMigrations(db, migrationsThrough(dir, 'v17-migrations', 17))).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
    ]);
    db.run(
      `INSERT INTO uc_projects (project_id, name, created_at_ms, updated_at_ms)
       VALUES ('project-a', 'A', 1, 1), ('project-b', 'B', 1, 1)`,
    );
    db.run(
      `INSERT INTO uc_agent_registrations
         (agent_registration_id, agent_type, created_at_ms, updated_at_ms)
       VALUES ('registration-1', 'codex', 1, 1)`,
    );
    db.run(
      `INSERT INTO lag_connector_turns
         (turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, agent_session_generation,
          project_id, project_resolution, capture_permission_generation,
          context_permission_generation, deletion_generation_observed,
          last_stop_cycle, state, opened_at_ms)
       VALUES ('turn-1', 'registration-1', 'installation-1', 'session-1',
               'native-turn-1', 1, 'project-b', 'EXACT', 2, NULL, 0, 0,
               'OPEN', 1)`,
    );
    // The Source recorded project-a while its canonical ConnectorTurn says
    // project-b: two modern facts disagree, so neither may win.
    db.run(
      `INSERT INTO se_sources
         (source_id, turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, project_id, source_generation,
          provenance_scope, created_at_ms)
       VALUES ('source-1', 'turn-1', 'registration-1', 'installation-1',
               'session-1', 'native-turn-1', 'project-a', 1, 'SCOPED', 1)`,
    );
    db.run(
      `INSERT INTO se_content_objects (content_id, sha256, payload, created_at_ms)
       VALUES ('content-1', ?, 'conflicted', 1)`,
      sha256Hex('conflicted'),
    );
    db.run(
      `INSERT INTO se_source_revisions
         (source_revision_id, source_id, turn_id, event_identity_key,
          acceptance_seq, revision_seq, event_kind, role, native_turn_id,
          stop_cycle, stop_hook_active, content_id, agent_session_generation,
          permission_generation, deletion_generation_observed, occurred_at_ms,
          captured_at_ms, received_at_ms, committed_at_ms)
       VALUES ('revision-1', 'source-1', 'turn-1', 'identity-1', 1, 1,
               'USER_PROMPT_SUBMITTED', 'user', 'native-turn-1', NULL, NULL,
               'content-1', 1, 2, 0, NULL, 10, 10, 11)`,
    );

    expect(runMigrations(db, defaultMigrationsDir)).toEqual(migrationVersions(18));

    expect(
      db.get<{ project_id: string | null; project_status: string }>(
        `SELECT project_id, project_status FROM se_sources WHERE source_id = 'source-1'`,
      ),
    ).toEqual({ project_id: null, project_status: 'LEGACY_PROJECT_UNRESOLVED' });
    expect(
      db.get<{ project_id: string | null }>(
        `SELECT project_id FROM se_source_revisions WHERE source_revision_id = 'revision-1'`,
      ),
    ).toEqual({ project_id: null });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('migrates v17 granted data uses into user-wide active grants and drops the global table', () => {
    const v17Migrations = migrationsThrough(dir, 'v17-migrations', 17);
    db = openDatabase(join(dir, 'test.db'), 5000);
    expect(runMigrations(db, v17Migrations)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
    ]);
    db.run(
      `INSERT INTO uc_users (user_id, locale, onboarding_step, created_at_ms, updated_at_ms)
       VALUES ('user-1', 'en', 'done', 1, 1)`,
    );
    db.run(
      `UPDATE dl_data_use_permissions
       SET state = 'granted', generation = 3, updated_at_ms = 2
       WHERE use_kind = 'NEW_CONVERSATION_CAPTURE'`,
    );

    expect(runMigrations(db, defaultMigrationsDir)).toEqual(migrationVersions(18));

    expect(
      db.all<{ use_kind: string; current_generation: number }>(
        'SELECT use_kind, current_generation FROM dl_data_use_generations ORDER BY use_kind',
      ),
    ).toEqual([
      { use_kind: 'COGNITION_MODEL_PROCESSING', current_generation: 1 },
      { use_kind: 'CONTEXT_DELIVERY', current_generation: 1 },
      { use_kind: 'MANUAL_FILE_IMPORT', current_generation: 1 },
      { use_kind: 'NEW_CONVERSATION_CAPTURE', current_generation: 3 },
    ]);
    expect(
      db.all<{
        use_kind: string;
        user_id: string;
        state: string;
        generation: number;
        agent_registration_id: string | null;
        project_id: string | null;
        source_id: string | null;
        operation_id: string | null;
        processing_location: string | null;
        provider_id: string | null;
        profile_generation: number | null;
      }>(
        `SELECT use_kind, user_id, state, generation, agent_registration_id,
                project_id, source_id, operation_id, processing_location,
                provider_id, profile_generation
         FROM dl_data_use_grants`,
      ),
    ).toEqual([
      {
        use_kind: 'NEW_CONVERSATION_CAPTURE',
        user_id: 'user-1',
        state: 'active',
        generation: 3,
        agent_registration_id: null,
        project_id: null,
        source_id: null,
        operation_id: null,
        processing_location: null,
        provider_id: null,
        profile_generation: null,
      },
    ]);
    // An old global revoked row does not become a grant.
    expect(
      db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM dl_data_use_grants WHERE use_kind = 'CONTEXT_DELIVERY'",
      )?.n,
    ).toBe(0);
    expect(
      db.get<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dl_data_use_permissions'",
      ),
    ).toBeUndefined();
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('materializes the single local user when a granted row predates first UserControl use', () => {
    const v17Migrations = migrationsThrough(dir, 'v17-migrations', 17);
    db = openDatabase(join(dir, 'test.db'), 5000);
    expect(runMigrations(db, v17Migrations)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
    ]);
    // uc_users is empty: the repository creates the user lazily on first use,
    // but a granted F0 row must still migrate to an owned user-wide grant.
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM uc_users')?.n).toBe(0);
    db.run(
      `UPDATE dl_data_use_permissions
       SET state = 'granted', generation = 2, updated_at_ms = 2
       WHERE use_kind = 'CONTEXT_DELIVERY'`,
    );

    expect(runMigrations(db, defaultMigrationsDir)).toEqual(migrationVersions(18));

    const users = db.all<{ user_id: string; onboarding_step: string }>(
      'SELECT user_id, onboarding_step FROM uc_users',
    );
    expect(users).toHaveLength(1);
    expect(users[0]?.onboarding_step).toBe('bookmark');
    expect(
      db.get<{ user_id: string; state: string; generation: number }>(
        `SELECT user_id, state, generation FROM dl_data_use_grants
         WHERE use_kind = 'CONTEXT_DELIVERY'`,
      ),
    ).toEqual({ user_id: users[0]?.user_id, state: 'active', generation: 2 });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('migrates an empty v17 database forward with four default-denied F1 use kinds', () => {
    const v17Migrations = migrationsThrough(dir, 'v17-migrations', 17);
    db = openDatabase(join(dir, 'test.db'), 5000);
    expect(runMigrations(db, v17Migrations)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
    ]);

    expect(runMigrations(db, defaultMigrationsDir)).toEqual(migrationVersions(18));

    expect(
      db.all<{ use_kind: string; current_generation: number }>(
        'SELECT use_kind, current_generation FROM dl_data_use_generations ORDER BY use_kind',
      ),
    ).toEqual([
      { use_kind: 'COGNITION_MODEL_PROCESSING', current_generation: 1 },
      { use_kind: 'CONTEXT_DELIVERY', current_generation: 1 },
      { use_kind: 'MANUAL_FILE_IMPORT', current_generation: 1 },
      { use_kind: 'NEW_CONVERSATION_CAPTURE', current_generation: 1 },
    ]);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_data_use_grants')?.n).toBe(0);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('creates the file import, model profile and configuration tables', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    const tables = db.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    );
    const names = tables.map((row) => row.name);
    for (const expected of [
      'dl_data_use_generations',
      'dl_data_use_grants',
      'se_file_sources',
      'se_import_operations',
      'uc_cognition_model_profiles',
      'app_configuration_values',
      'app_configuration_revisions',
    ]) {
      expect(names).toContain(expected);
    }
    expect(names).not.toContain('dl_data_use_permissions');
    expect(
      db.all<{ name: string }>("SELECT name FROM pragma_table_info('se_import_operations')").map(
        (column) => column.name,
      ),
    ).toEqual(
      expect.arrayContaining([
        'import_operation_id',
        'import_request_id',
        'permission_id',
        'mode',
        'project_id',
        'user_id',
        'source_id',
        'original_sha256',
        'created_at_ms',
      ]),
    );
    expect(
      db.all<{ name: string }>("SELECT name FROM pragma_table_info('se_file_sources')").map(
        (column) => column.name,
      ),
    ).toEqual(
      expect.arrayContaining([
        'source_id',
        'import_operation_id',
        'original_sha256',
        'original_byte_length',
        'canonical_sha256',
        'canonical_byte_length',
        'transform_code',
      ]),
    );
    expect(
      db.all<{ name: string }>("SELECT name FROM pragma_table_info('uc_cognition_model_profiles')").map(
        (column) => column.name,
      ),
    ).toEqual(
      expect.arrayContaining([
        'profile_id',
        'adapter_kind',
        'endpoint_url',
        'model_id',
        'processing_location',
        'credential_ref',
        'credential_fingerprint',
        'state',
        'generation',
      ]),
    );
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('preserves configuration history while migration 0025 adds the NEXT_RUN mode', () => {
    const v24Migrations = migrationsThrough(dir, 'v24-migrations', 24);
    db = openDatabase(join(dir, 'test.db'), 5000);
    expect(runMigrations(db, v24Migrations)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24,
    ]);
    db.run(
      `INSERT INTO app_configuration_values (key, value_json, revision, updated_at_ms)
       VALUES ('cognition.dedupe_similarity_threshold', '0.8', 3, 100)`,
    );
    db.run(
      `INSERT INTO app_configuration_revisions
         (revision_id, key, value_json, expected_revision, applied_revision,
          apply_mode, result, created_at_ms)
       VALUES ('revision-existing', 'cognition.dedupe_similarity_threshold', '0.8',
               2, 3, 'NEXT_OPERATION', 'applied', 100)`,
    );

    expect(runMigrations(db, defaultMigrationsDir)).toEqual(migrationVersions(25));
    expect(
      db.get<{
        apply_mode: string;
        applied_revision: number;
        previous_value_json: string | null;
        reason_code: string;
      }>(
        `SELECT apply_mode, applied_revision, previous_value_json, reason_code
         FROM app_configuration_revisions
         WHERE revision_id = 'revision-existing'`,
      ),
    ).toEqual({
      apply_mode: 'NEXT_OPERATION',
      applied_revision: 3,
      previous_value_json: null,
      reason_code: 'APPLIED',
    });
    expect(() =>
      db.run(
        `INSERT INTO app_configuration_revisions
           (revision_id, key, value_json, expected_revision, applied_revision,
            apply_mode, result, created_at_ms, previous_value_json, reason_code)
         VALUES ('revision-next-run', 'context.max_items', '20',
                 0, 1, 'NEXT_RUN', 'applied', 101, NULL, 'APPLIED')`,
      ),
    ).not.toThrow();
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('repairs lexical scope metadata and retains SOURCE_ID restore mappings in migration 0027', () => {
    const v26Migrations = migrationsThrough(dir, 'v26-migrations', 26);
    db = openDatabase(join(dir, 'test.db'), 5000);
    expect(runMigrations(db, v26Migrations)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22,
      23, 24, 25, 26,
    ]);
    const targetKey = [
      'turn-restore',
      'registration-restore',
      'installation-restore',
      'session-restore',
      'native-turn-restore',
      'project-restore',
    ].join('\u0000');
    db.run(
      `INSERT INTO dl_deletion_generations
         (target_type, target_key, generation, updated_at_ms)
       VALUES ('source', ?, 3, 1)`,
      targetKey,
    );
    db.run(
      `INSERT INTO dl_deletion_tombstones
         (tombstone_id, target_type, target_key, generation, source_generation, created_at_ms)
       VALUES ('tombstone-restore', 'source', ?, 3, 5, 1)`,
      targetKey,
    );
    db.run(
      `INSERT INTO dl_lifecycle_operations
         (operation_id, operation_kind, target_identity_kind, target_type, target_key,
          source_id, turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, project_id,
          deletion_generation, source_generation, status, created_at_ms, completed_at_ms)
       VALUES ('operation-restore', 'DELETE_SOURCE', 'SOURCE_ID', 'source', 'source-restore',
               'source-restore', 'turn-restore', 'registration-restore', 'installation-restore',
               'session-restore', 'native-turn-restore', 'project-restore',
               3, 5, 'completed', 1, 1)`,
    );
    db.exec(`
      INSERT INTO cg_triggers
        (trigger_id, kind, observed_deletion_generation, processor_version, priority, created_at_ms)
      VALUES ('trigger-user-global', 'EXPLICIT_COMMAND', 0, 'migration-fixture', 100, 1);
      INSERT INTO cg_operations
        (operation_id, trigger_id, state, input_digest, created_at_ms, updated_at_ms, terminal_at_ms)
      VALUES ('operation-user-global', 'trigger-user-global', 'completed',
              'sha256:user-global', 1, 1, 1);
      INSERT INTO cg_explicit_commands
        (command_id, operation_id, channel, command_kind, command_text,
         caller_idempotency_key, target_hint_json, created_at_ms)
      VALUES ('command-user-global', 'operation-user-global', 'BROWSER', 'CHANGE_SCOPE',
              'Use this across all projects.', 'migration-user-global',
              NULL, 1);
    `);
    db.run(
      `INSERT INTO cg_cognitions
         (cognition_id, current_revision_id, lifecycle, created_at_ms)
       VALUES ('cognition-user-global', 'revision-user-global', 'ACTIVE', 1)`,
    );
    db.run(
      `INSERT INTO cg_revisions
         (cognitive_revision_id, cognition_id, revision_no, statement, type, effective_scope,
          scope_project_id, scope_agent_registration_id, allowed_influence_json,
          temporal_validity, uncertainty, assertion, created_by_operation_id, created_at_ms)
       VALUES ('revision-user-global', 'cognition-user-global', 1, 'global migration marker',
               'UserPreference', 'USER_GLOBAL', 'project-restore', NULL, '["RETRIEVAL"]',
               'STANDING', 'LOW', 'USER_CONFIRMED', 'operation-user-global', 1)`,
    );
    db.run(
      `INSERT INTO app_cognition_fts
         (statement, revision_id, cognition_id, type, scope_project_id, scope_agent_registration_id)
       VALUES ('global migration marker', 'revision-user-global', 'cognition-user-global',
               'UserPreference', 'project-restore', NULL)`,
    );
    db.run(
      `INSERT INTO app_cognition_fts_work_receipts
         (revision_id, cognition_id, supersedes_revision_id, status, created_at_ms, applied_at_ms)
       VALUES ('revision-user-global', 'cognition-user-global', NULL, 'done', 1, 1)`,
    );
    db.run(
      `UPDATE app_cognition_fts_watermark
       SET applied_receipt_seq = 1, updated_at_ms = 1 WHERE watermark_id = 1`,
    );
    db.run(
      `INSERT INTO app_cognition_hive_layout_meta (project_id, layout_version, updated_at_ms)
       VALUES ('project-restore', 7, 1)`,
    );

    expect(runMigrations(db, defaultMigrationsDir)).toEqual(migrationVersions(27));
    expect(
      db.get<{
        scope_authorization_kind: string;
        scope_authorization_command_id: string;
      }>(
        `SELECT scope_authorization_kind, scope_authorization_command_id
         FROM cg_revisions WHERE cognitive_revision_id = 'revision-user-global'`,
      ),
    ).toEqual({
      scope_authorization_kind: 'COMMAND_TEXT',
      scope_authorization_command_id: 'command-user-global',
    });
    expect(
      db.all<{ name: string }>("SELECT name FROM pragma_table_info('app_cognition_fts')"),
    ).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'effective_scope' })]));
    expect(
      db.get<{ source_id: string | null }>(
        "SELECT source_id FROM dl_deletion_tombstones WHERE tombstone_id = 'tombstone-restore'",
      ),
    ).toEqual({ source_id: 'source-restore' });
    expect(
      db.all<{ name: string }>("SELECT name FROM pragma_table_info('dl_deletion_tombstones')"),
    ).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'source_id' })]));
    expect(
      db.all<{ revision_id: string; status: string }>(
        `SELECT revision_id, status FROM app_cognition_fts_work_receipts`,
      ),
    ).toEqual([{ revision_id: 'revision-user-global', status: 'pending' }]);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM app_cognition_fts')).toEqual({ n: 0 });
    expect(
      db.get<{ applied_receipt_seq: number }>(
        'SELECT applied_receipt_seq FROM app_cognition_fts_watermark WHERE watermark_id = 1',
      ),
    ).toEqual({ applied_receipt_seq: 0 });
    expect(
      db.all<{ project_id: string }>('SELECT project_id FROM app_cognition_hive_layout_meta'),
    ).toEqual([]);
    expect(
      db.all<{ name: string }>("SELECT name FROM pragma_table_info('app_cognition_hive_cells')"),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'project_id' }),
        expect.objectContaining({ name: 'cognition_id' }),
        expect.objectContaining({ name: 'origin_project_id' }),
      ]),
    );
    expect(
      db.all<{ name: string }>("SELECT name FROM pragma_index_list('app_cognition_hive_cells')"),
    ).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'app_cognition_hive_cells_project_coordinate' }),
    ]));
    expect(
      db.all<{ version_kind: string; version: number }>(
        'SELECT version_kind, version FROM dl_display_cache_versions ORDER BY version_kind',
      ),
    ).toEqual([
      { version_kind: 'deletion', version: 1 },
      { version_kind: 'permission', version: 1 },
    ]);
    expect(
      db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_deleted_file_import_requests')?.n,
    ).toBe(0);
    expect(
      db.all<{ space: string; schema_version: number }>(
        'SELECT space, schema_version FROM app_read_model_watermarks ORDER BY space',
      ),
    ).toEqual([
      { space: 'hive', schema_version: 2 },
      { space: 'sources', schema_version: 2 },
      { space: 'workshop', schema_version: 2 },
    ]);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('keeps v17 tombstones and deletion generations intact through the F1-02 migrations', () => {
    const v17Migrations = migrationsThrough(dir, 'v17-migrations', 17);
    db = openDatabase(join(dir, 'test.db'), 5000);
    expect(runMigrations(db, v17Migrations)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
    ]);
    const legacyKey = 'registration-1\0session-1';
    db.run(
      `INSERT INTO dl_deletion_generations (target_type, target_key, generation, updated_at_ms)
       VALUES ('source', ?, 2, 5)`,
      legacyKey,
    );
    db.run(
      `INSERT INTO dl_deletion_tombstones
         (tombstone_id, target_type, target_key, generation, source_generation, created_at_ms)
       VALUES ('tombstone-1', 'source', ?, 2, 1, 5)`,
      legacyKey,
    );

    expect(runMigrations(db, defaultMigrationsDir)).toEqual(migrationVersions(18));

    expect(
      db.get<{ generation: number }>(
        "SELECT generation FROM dl_deletion_generations WHERE target_type = 'source' AND target_key = ?",
        legacyKey,
      ),
    ).toEqual({ generation: 2 });
    expect(
      db.get<{ tombstone_id: string; generation: number; source_generation: number }>(
        `SELECT tombstone_id, generation, source_generation FROM dl_deletion_tombstones
         WHERE target_type = 'source' AND target_key = ?`,
        legacyKey,
      ),
    ).toEqual({ tombstone_id: 'tombstone-1', generation: 2, source_generation: 1 });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  /** Seeds the v20 prerequisite rows one valid inbox row needs. */
  function seedV20InboxPrerequisites(database: SqliteDatabase): void {
    database.run(
      `INSERT INTO uc_projects (project_id, name, created_at_ms, updated_at_ms)
       VALUES ('project-1', 'Project', 1, 1)`,
    );
    database.run(
      `INSERT INTO uc_agent_registrations
         (agent_registration_id, agent_type, created_at_ms, updated_at_ms)
       VALUES ('registration-1', 'codex', 1, 1)`,
    );
  }

  function seedV20Turn(ordinal: number, state: 'OPEN' | 'ENDED' = 'OPEN'): void {
    db.run(
      `INSERT INTO lag_connector_turns
         (turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, agent_session_generation,
          project_id, project_resolution, capture_permission_generation,
          deletion_generation_observed, state, opened_at_ms, ended_at_ms)
       VALUES (?, 'registration-1', 'installation-1',
               'session-1', ?, 1, 'project-1', 'EXACT', 2, 0, ?, 1,
               CASE WHEN ? = 'ENDED' THEN 2 ELSE NULL END)`,
      `turn-${ordinal}`,
      `native-turn-${ordinal}`,
      state,
      state,
    );
  }

  function v20InboxRow(
    ordinal: number,
    status: string,
    retryCount: number,
    lastErrorCode: string | null,
  ): void {
    const identityKey = [
      'codex', 'installation-1', 'session-1', `native-turn-${ordinal}`, 'USER_PROMPT_SUBMITTED',
    ].join('\u0000');
    db.run(
      `INSERT INTO lag_connector_inbox
         (inbox_id, identity_key, turn_id, agent_registration_id,
          connector_installation_id, agent_session_generation, project_id,
          project_resolution, event_kind, native_session_id, native_turn_id,
          stop_cycle, stop_hook_active, bridge_request_id, payload_sha256,
          payload, status, source_revision_id, source_generation,
          permission_generation, deletion_generation_observed, occurred_at_ms,
          captured_at_ms, received_at_ms, processed_at_ms, retry_count,
          next_retry_at_ms, last_error_code)
       VALUES (?, ?, ?, 'registration-1', 'installation-1',
               1, 'project-1', 'EXACT', 'USER_PROMPT_SUBMITTED', 'session-1',
               ?, NULL, NULL, ?, 'sha256:test',
               CASE WHEN ? = 'accepted' THEN 'payload' ELSE NULL END,
               ?, NULL, NULL, 2, 0, NULL, 1, 1,
               CASE WHEN ? = 'failed' THEN 2 ELSE NULL END,
               ?,
               CASE WHEN ? = 'accepted' THEN 1 ELSE NULL END,
               ?)`,
      `inbox-${ordinal}`,
      identityKey,
      `turn-${ordinal}`,
      `native-turn-${ordinal}`,
      `bridge-${ordinal}`,
      status,
      status,
      status,
      retryCount,
      status,
      lastErrorCode,
    );
  }

  it('rebuilds the connector inbox with claim lease columns and maps retrying rows to retry_wait', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, migrationsThrough(dir, 'v20-migrations', 20));
    seedV20InboxPrerequisites(db);
    seedV20Turn(1);
    seedV20Turn(2, 'ENDED');
    seedV20Turn(3, 'ENDED');
    v20InboxRow(1, 'accepted', 0, null);
    v20InboxRow(2, 'accepted', 2, 'SIMULATED_DRAIN_FAILURE');
    v20InboxRow(3, 'failed', 5, 'SIMULATED_TERMINAL_FAILURE');

    expect(runMigrations(db, defaultMigrationsDir)).toEqual(migrationVersions(21));

    expect(
      db.all<{ name: string }>("SELECT name FROM pragma_table_info('lag_connector_inbox')").map(
        (column) => column.name,
      ),
    ).toEqual(
      expect.arrayContaining(['claim_token', 'claimed_at_ms', 'lease_until_ms', 'last_error_code']),
    );
    expect(
      db.all<{ inbox_id: string; status: string; retry_count: number; claim_token: string | null }>(
        'SELECT inbox_id, status, retry_count, claim_token FROM lag_connector_inbox ORDER BY inbox_id',
      ),
    ).toEqual([
      { inbox_id: 'inbox-1', status: 'accepted', retry_count: 0, claim_token: null },
      { inbox_id: 'inbox-2', status: 'retry_wait', retry_count: 2, claim_token: null },
      { inbox_id: 'inbox-3', status: 'failed', retry_count: 5, claim_token: null },
    ]);
    expect(
      db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'app_durable_jobs'",
      )?.n,
    ).toBe(0);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('carries pre-0021 deletion operations into the generalized lifecycle shape unchanged', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, migrationsThrough(dir, 'v20-migrations', 20));
    const turnKey = [
      'turn-1', 'registration-1', 'installation-1', 'session-1', 'native-turn-1', 'project-1',
    ].join('\u0000');
    db.run(
      `INSERT INTO dl_lifecycle_operations
         (operation_id, target_type, target_key, identity_scope, turn_id,
          agent_registration_id, connector_installation_id, native_session_id,
          native_turn_id, project_id, deletion_generation, source_generation,
          status, created_at_ms, completed_at_ms, failed_at_ms)
       VALUES
         ('operation-turn', 'source', ?, 'TURN_SCOPED', 'turn-1',
          'registration-1', 'installation-1', 'session-1',
          'native-turn-1', 'project-1', 3, 4, 'pending', 10, NULL, NULL),
         ('operation-legacy', 'source', ?, 'LEGACY_UNSCOPED', NULL,
          'registration-legacy', 'installation-legacy', 'session-legacy',
          NULL, 'project-legacy', 2, 1, 'failed', 8, NULL, 9)`,
      turnKey,
      ['registration-legacy', 'session-legacy'].join('\u0000'),
    );
    db.run(
      `INSERT INTO dl_lifecycle_participant_results
         (operation_id, participant_name, participant_order, status, attempts,
          next_retry_at_ms, last_error_code, completed_at_ms, failed_at_ms)
       VALUES
         ('operation-turn', 'connector-capture', 0, 'completed', 1, NULL, NULL, 11, NULL),
         ('operation-turn', 'source-evidence', 1, 'pending', 2, 50, 'RETRYABLE', NULL, NULL),
         ('operation-legacy', 'connector-capture', 0, 'failed', 5, NULL, 'TERMINAL', NULL, 9)`,
    );

    expect(runMigrations(db, defaultMigrationsDir)).toEqual(migrationVersions(21));

    expect(
      db.all<{
        operation_id: string;
        operation_kind: string;
        target_identity_kind: string;
        target_key: string;
        status: string;
        deletion_generation: number;
      }>(
        `SELECT operation_id, operation_kind, target_identity_kind, target_key, status,
                deletion_generation
         FROM dl_lifecycle_operations ORDER BY operation_id`,
      ),
    ).toEqual([
      {
        operation_id: 'operation-legacy',
        operation_kind: 'DELETE_SOURCE',
        target_identity_kind: 'LEGACY_UNSCOPED',
        target_key: ['registration-legacy', 'session-legacy'].join('\u0000'),
        status: 'failed',
        deletion_generation: 2,
      },
      {
        operation_id: 'operation-turn',
        operation_kind: 'DELETE_SOURCE',
        target_identity_kind: 'TURN_SCOPED',
        target_key: turnKey,
        status: 'pending',
        deletion_generation: 3,
      },
    ]);
    expect(
      db.all<{
        operation_id: string;
        participant_name: string;
        status: string;
        attempts: number;
        claim_token: string | null;
      }>(
        `SELECT operation_id, participant_name, status, attempts, claim_token
         FROM dl_lifecycle_participant_results ORDER BY operation_id, participant_order`,
      ),
    ).toEqual([
      { operation_id: 'operation-legacy', participant_name: 'connector-capture', status: 'failed', attempts: 5, claim_token: null },
      { operation_id: 'operation-turn', participant_name: 'connector-capture', status: 'completed', attempts: 1, claim_token: null },
      { operation_id: 'operation-turn', participant_name: 'source-evidence', status: 'pending', attempts: 2, claim_token: null },
    ]);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('writes source alias references only for legacy tombstones that map to exactly one Source', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, migrationsThrough(dir, 'v20-migrations', 20));
    seedV20InboxPrerequisites(db);
    seedV20Turn(1);
    const mappedKey = [
      'turn-1', 'registration-1', 'installation-1', 'session-1', 'native-turn-1', 'project-1',
    ].join('\u0000');
    db.run(
      `INSERT INTO se_sources
         (source_id, source_kind, source_key, project_id, project_status,
          source_generation, created_at_ms)
       VALUES ('source-1', 'AGENT_CONVERSATION', ?, 'project-1', 'RESOLVED', 1, 1)`,
      mappedKey,
    );
    db.run(
      `INSERT INTO se_conversation_sources
         (source_id, turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, created_at_ms)
       VALUES ('source-1', 'turn-1', 'registration-1', 'installation-1',
               'session-1', 'native-turn-1', 1)`,
    );
    const unmappedKey = [
      'turn-gone', 'registration-1', 'installation-1', 'session-1', 'native-turn-gone', 'project-1',
    ].join('\u0000');
    db.run(
      `INSERT INTO dl_deletion_generations (target_type, target_key, generation, updated_at_ms)
       VALUES ('source', ?, 1, 1), ('source', ?, 2, 1), ('source', ?, 1, 1)`,
      mappedKey,
      unmappedKey,
      ['registration-legacy', 'session-legacy'].join('\u0000'),
    );
    db.run(
      `INSERT INTO dl_deletion_tombstones
         (tombstone_id, target_type, target_key, generation, source_generation, created_at_ms)
       VALUES
         ('tombstone-mapped', 'source', ?, 1, 1, 7),
         ('tombstone-unmapped', 'source', ?, 2, 3, 8),
         ('tombstone-legacy', 'source', ?, 1, 0, 9)`,
      mappedKey,
      unmappedKey,
      ['registration-legacy', 'session-legacy'].join('\u0000'),
    );

    expect(runMigrations(db, defaultMigrationsDir)).toEqual(migrationVersions(21));

    expect(
      db.all<{ source_id: string; alias_key: string; legacy_source_id: string; created_at_ms: number }>(
        'SELECT source_id, alias_key, legacy_source_id, created_at_ms FROM se_source_aliases',
      ),
    ).toEqual([
      {
        source_id: 'source-1',
        alias_key: mappedKey,
        legacy_source_id: 'source-1',
        created_at_ms: 7,
      },
    ]);
    // Unmappable historical targets keep their minimal barrier untouched;
    // nothing guesses a source_id for them.
    expect(
      db.all<{ target_key: string }>(
        "SELECT target_key FROM dl_deletion_tombstones WHERE target_type = 'source' ORDER BY target_key",
      ).map((row) => row.target_key),
    ).toEqual([mappedKey, ['registration-legacy', 'session-legacy'].join('\u0000'), unmappedKey].sort());
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('enforces the claim/lease shape of the inbox running state at the trigger boundary', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    db.run(
      `INSERT INTO uc_projects (project_id, name, created_at_ms, updated_at_ms)
       VALUES ('project-1', 'Project', 1, 1)`,
    );
    db.run(
      `INSERT INTO uc_agent_registrations
         (agent_registration_id, agent_type, agent_instance_key, created_at_ms, updated_at_ms)
       VALUES ('registration-1', 'codex', 'primary', 1, 1)`,
    );
    seedV20Turn(1);
    const insertRunningWithoutToken = (): void => {
      db.run(
        `INSERT INTO lag_connector_inbox
           (inbox_id, identity_key, turn_id, agent_registration_id,
            connector_installation_id, agent_session_generation, project_id,
            project_resolution, event_kind, native_session_id, native_turn_id,
            stop_cycle, stop_hook_active, bridge_request_id, payload_sha256,
            payload, status, source_revision_id, source_generation,
            permission_generation, deletion_generation_observed, occurred_at_ms,
            captured_at_ms, received_at_ms, processed_at_ms, retry_count,
            next_retry_at_ms, last_error_code)
         VALUES ('inbox-bad', ?, 'turn-1', 'registration-1', 'installation-1',
                 1, 'project-1', 'EXACT', 'USER_PROMPT_SUBMITTED', 'session-1',
                 'native-turn-1', NULL, NULL, 'bridge-bad', 'sha256:test',
                 'payload', 'running', NULL, NULL, 2, 0, NULL, 1, 1, NULL, 0, NULL, NULL)`,
        [
          'codex', 'installation-1', 'session-1', 'native-turn-1', 'USER_PROMPT_SUBMITTED',
        ].join('\u0000'),
      );
    };
    expect(insertRunningWithoutToken).toThrow(/invalid ConnectorInbox event state/);
  });

  it('migrates an empty v21 database forward into the explicit cognition schema', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, migrationsThrough(dir, 'v21-migrations', 21));

    expect(runMigrations(db, defaultMigrationsDir)).toEqual(migrationVersions(22));

    const names = db
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .map((row) => row.name);
    for (const expected of [
      'cg_triggers',
      'cg_operations',
      'cg_explicit_commands',
      'cg_interpretations',
      'cg_proposals',
      'cg_cognitions',
      'cg_revisions',
      'cg_revision_evidence',
      'cg_model_calls',
    ]) {
      expect(names).toContain(expected);
    }
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('refuses the explicit cognition migration on a pre-0021 predecessor shape', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, migrationsThrough(dir, 'v20-migrations', 20));
    // Apply 0022 alone: without the 0021 inbox/lifecycle shape its guard must
    // abort before any cg_* table exists.
    const onlyTwentyTwo = join(dir, 'only-0022');
    mkdirSync(onlyTwentyTwo);
    copyFileSync(
      join(defaultMigrationsDir, '0022_f1_explicit_cognition.sql'),
      join(onlyTwentyTwo, '0022_f1_explicit_cognition.sql'),
    );

    expect(() => runMigrations(db, onlyTwentyTwo)).toThrow();
    expect(
      db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'cg_operations'",
      )?.n,
    ).toBe(0);
  });

  it('enforces the MODEL work state machine and terminal/claim shape on cg_operations', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    db.run(
      `INSERT INTO cg_triggers
         (trigger_id, kind, source_revision_id, observed_deletion_generation,
          processor_version, priority, created_at_ms)
       VALUES ('trigger-1', 'EXPLICIT_COMMAND', NULL, 0, 'f1-explicit-v1', 100, 1)`,
    );
    const insertOperation = (state: string, terminalAtMs: number | null): void => {
      db.run(
        `INSERT INTO cg_operations
           (operation_id, trigger_id, state, input_digest, interpretation_rounds,
            retry_count, created_at_ms, updated_at_ms, terminal_at_ms)
         VALUES (?, 'trigger-1', ?, 'sha256:test', 0, 0, 1, 1, ?)`,
        `operation-${state}`,
        state,
        terminalAtMs,
      );
    };
    // A non-terminal state with a terminal timestamp violates the shape contract.
    expect(() => insertOperation('received', 5)).toThrow();
    // A terminal state without its timestamp violates the shape contract.
    expect(() => insertOperation('completed', null)).toThrow();
    // An unknown state is outside the fixed machine.
    expect(() => insertOperation('processing', null)).toThrow();
    // retry_pending must carry its next run; a bare retry row is rejected.
    expect(() =>
      db.run(
        `INSERT INTO cg_operations
           (operation_id, trigger_id, state, input_digest, created_at_ms, updated_at_ms)
         VALUES ('operation-retry', 'trigger-1', 'retry_pending', 'sha256:test', 1, 1)`,
      ),
    ).toThrow();
    expect(() => insertOperation('received', null)).not.toThrow();
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('pins proposal identity and command idempotency as unique durable keys', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    db.run(
      `INSERT INTO uc_projects (project_id, name, created_at_ms, updated_at_ms)
       VALUES ('project-1', 'Project', 1, 1)`,
    );
    db.run(
      `INSERT INTO cg_triggers
         (trigger_id, kind, source_revision_id, observed_deletion_generation,
          processor_version, priority, created_at_ms)
       VALUES ('trigger-1', 'EXPLICIT_COMMAND', NULL, 0, 'f1-explicit-v1', 100, 1),
              ('trigger-2', 'EXPLICIT_COMMAND', NULL, 0, 'f1-explicit-v1', 100, 1)`,
    );
    db.run(
      `INSERT INTO cg_operations
         (operation_id, trigger_id, state, input_digest, created_at_ms, updated_at_ms)
       VALUES ('operation-1', 'trigger-1', 'received', 'sha256:test', 1, 1),
              ('operation-2', 'trigger-2', 'received', 'sha256:test', 1, 1)`,
    );
    db.run(
      `INSERT INTO cg_explicit_commands
         (command_id, operation_id, channel, command_kind, command_text, project_id,
          caller_idempotency_key, agent_registration_id, created_at_ms)
       VALUES ('command-1', 'operation-1', 'MCP', 'REMEMBER', 'remember this', 'project-1',
               'caller-key-1', 'registration-1', 1)`,
    );
    // The same caller key on the same channel never creates a second command.
    expect(() =>
      db.run(
        `INSERT INTO cg_explicit_commands
           (command_id, operation_id, channel, command_kind, command_text, project_id,
            caller_idempotency_key, agent_registration_id, created_at_ms)
         VALUES ('command-2', 'operation-2', 'MCP', 'REMEMBER', 'remember this', 'project-1',
                 'caller-key-1', 'registration-1', 1)`,
      ),
    ).toThrow();
    // A browser command never carries an agent identity.
    expect(() =>
      db.run(
        `INSERT INTO cg_explicit_commands
           (command_id, operation_id, channel, command_kind, command_text, project_id,
            caller_idempotency_key, agent_registration_id, created_at_ms)
         VALUES ('command-3', 'operation-2', 'BROWSER', 'REMEMBER', 'remember this', 'project-1',
                 'caller-key-2', 'registration-1', 1)`,
      ),
    ).toThrow();
    db.run(
      `INSERT INTO cg_proposals
         (proposal_id, proposal_identity, operation_id, canonical_statement,
          statement_digest, type, effective_scope, scope_project_id,
          effective_allowed_influence_json, temporal_validity, disposition, created_at_ms)
       VALUES ('proposal-1', 'identity-1', 'operation-1', 'statement', 'sha256:s',
               'UserPreference', 'PROJECT', 'project-1', '["RETRIEVAL"]', 'STANDING',
               'DEFERRED', 1)`,
    );
    // Proposal identity is the single dedupe truth: a second row cannot reuse it.
    expect(() =>
      db.run(
        `INSERT INTO cg_proposals
           (proposal_id, proposal_identity, operation_id, canonical_statement,
            statement_digest, type, effective_scope, scope_project_id,
            effective_allowed_influence_json, temporal_validity, disposition, created_at_ms)
         VALUES ('proposal-2', 'identity-1', 'operation-2', 'statement', 'sha256:s',
                 'UserPreference', 'PROJECT', 'project-1', '["RETRIEVAL"]', 'STANDING',
                 'DEFERRED', 1)`,
      ),
    ).toThrow();
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('keeps cg_model_calls content-free: only ids, budget, latency, status and error code', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    expect(
      db
        .all<{ name: string }>("SELECT name FROM pragma_table_info('cg_model_calls') ORDER BY name")
        .map((column) => column.name),
    ).toEqual([
      'created_at_ms',
      'error_code',
      'http_attempts',
      'latency_ms',
      'model_call_id',
      'operation_id',
      'repair_used',
      'round_no',
      'status',
    ]);
  });

  it('migrates an empty v22 database forward into the coverage and lexical dedupe schema', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, migrationsThrough(dir, 'v22-migrations', 22));

    expect(runMigrations(db, defaultMigrationsDir)).toEqual(migrationVersions(23));

    const names = db
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .map((row) => row.name);
    for (const expected of [
      'cg_distillation_states',
      'cg_coverage_segments',
      'cg_revision_parents',
      'app_cognition_fts',
      'app_cognition_fts_watermark',
      'app_cognition_fts_work_receipts',
    ]) {
      expect(names).toContain(expected);
    }
    // The single-row watermark starts at receipt sequence zero.
    expect(
      db.get<{ applied_receipt_seq: number }>(
        'SELECT applied_receipt_seq FROM app_cognition_fts_watermark WHERE watermark_id = 1',
      )?.applied_receipt_seq,
    ).toBe(0);
    // Automatic triggers bind to their durable subject; explicit ones keep NULL.
    expect(
      db
        .all<{ name: string }>("SELECT name FROM pragma_table_info('cg_triggers') ORDER BY name")
        .map((column) => column.name),
    ).toContain('subject_key');
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('refuses the coverage migration on a pre-0022 predecessor shape', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, migrationsThrough(dir, 'v21-migrations', 21));
    // Apply 0023 alone: without the 0022 explicit cognition shape its guard
    // must abort before any 0023 table exists.
    const onlyTwentyThree = join(dir, 'only-0023');
    mkdirSync(onlyTwentyThree);
    copyFileSync(
      join(defaultMigrationsDir, '0023_f1_coverage_and_lexical_dedupe.sql'),
      join(onlyTwentyThree, '0023_f1_coverage_and_lexical_dedupe.sql'),
    );

    expect(() => runMigrations(db, onlyTwentyThree)).toThrow();
    expect(
      db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'cg_distillation_states'",
      )?.n,
    ).toBe(0);
  });

  it('binds distillation states to exactly one branch of the subject tagged union', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    // A conversation stream requires the full four-member identity.
    expect(() =>
      db.run(
        `INSERT INTO cg_distillation_states
           (subject_key, subject_kind, agent_registration_id, connector_installation_id,
            native_session_id, project_id, processor_version, created_at_ms, updated_at_ms)
         VALUES ('stream½', 'CONVERSATION_STREAM', 'registration-1', NULL,
                 'session-1', 'project-1', 'f1-automatic-coverage-v1', 1, 1)`,
      ),
    ).toThrow();
    // A file subject never carries conversation members.
    expect(() =>
      db.run(
        `INSERT INTO cg_distillation_states
           (subject_key, subject_kind, agent_registration_id, source_revision_id, project_id,
            processor_version, created_at_ms, updated_at_ms)
         VALUES ('file½', 'FILE_DISTILLATION', 'registration-1', 'revision-1', 'project-1',
                 'f1-automatic-coverage-v1', 1, 1)`,
      ),
    ).toThrow();
    db.run(
      `INSERT INTO cg_distillation_states
         (subject_key, subject_kind, agent_registration_id, connector_installation_id,
          native_session_id, project_id, processor_version, created_at_ms, updated_at_ms)
       VALUES ('stream-full', 'CONVERSATION_STREAM', 'registration-1', 'installation-1',
               'session-1', 'project-1', 'f1-automatic-coverage-v1', 1, 1)`,
    );
    db.run(
      `INSERT INTO cg_distillation_states
         (subject_key, subject_kind, source_revision_id, project_id, processor_version,
          created_at_ms, updated_at_ms)
       VALUES ('file-full', 'FILE_DISTILLATION', 'revision-1', 'project-1',
               'f1-automatic-coverage-v1', 1, 1)`,
    );
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('pins the coverage segment channel/kind, sequence range and open-tail shape', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    db.run(
      `INSERT INTO cg_distillation_states
         (subject_key, subject_kind, agent_registration_id, connector_installation_id,
          native_session_id, project_id, processor_version, created_at_ms, updated_at_ms)
       VALUES ('stream-1', 'CONVERSATION_STREAM', 'registration-1', 'installation-1',
               'session-1', 'project-1', 'f1-automatic-coverage-v1', 1, 1)`,
    );
    const insertSegment = (
      channel: string,
      kind: string,
      status: string,
      startSeq: number,
      endSeq: number,
    ): void => {
      db.run(
        `INSERT INTO cg_coverage_segments
           (segment_id, subject_key, channel, kind, start_seq, end_seq,
            source_revision_refs_json, evidence_span_refs_json, window_status, created_at_ms)
         VALUES (?, 'stream-1', ?, ?, ?, ?, '["revision-1"]', '["span-1"]', ?, 1)`,
        `segment-${channel}-${kind}-${status}-${startSeq}`,
        channel,
        kind,
        startSeq,
        endSeq,
        status,
      );
    };
    // An inverted range is rejected.
    expect(() => insertSegment('AUTOMATIC', 'COVERED', 'COVERED', 5, 4)).toThrow();
    // An open tail is always the OPEN_TAIL status; a covered window never is.
    expect(() => insertSegment('AUTOMATIC', 'OPEN_TAIL', 'COVERED', 5, 5)).toThrow();
    expect(() => insertSegment('AUTOMATIC', 'COVERED', 'OPEN_TAIL', 5, 5)).toThrow();
    // A hole is a model/structural failure, never a success status.
    expect(() => insertSegment('AUTOMATIC', 'HOLE', 'COVERED', 5, 5)).toThrow();
    expect(() => insertSegment('AUTOMATIC', 'HOLE', 'MODEL_FAILED', 5, 5)).not.toThrow();
    expect(() => insertSegment('EXPLICIT', 'COVERED', 'EXPLICIT_TARGET', 5, 5)).not.toThrow();
    expect(() => insertSegment('AUTOMATIC', 'COVERED', 'COVERED', 5, 6)).not.toThrow();
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('pins the lexical receipt claim/terminal shape and one receipt per revision', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    db.run(
      `INSERT INTO app_cognition_fts_work_receipts
         (revision_id, cognition_id, status, created_at_ms)
       VALUES ('revision-1', 'cognition-1', 'pending', 1)`,
    );
    // One durable projection receipt per revision, ever.
    expect(() =>
      db.run(
        `INSERT INTO app_cognition_fts_work_receipts
           (revision_id, cognition_id, status, created_at_ms)
         VALUES ('revision-1', 'cognition-1', 'pending', 2)`,
      ),
    ).toThrow();
    // A processing receipt must carry the full claim triple.
    expect(() =>
      db.run(
        `INSERT INTO app_cognition_fts_work_receipts
           (revision_id, cognition_id, status, claim_token, created_at_ms)
         VALUES ('revision-2', 'cognition-1', 'processing', 'token-1', 1)`,
      ),
    ).toThrow();
    // A done receipt carries its applied timestamp; a failed one its error code.
    expect(() =>
      db.run(
        `INSERT INTO app_cognition_fts_work_receipts
           (revision_id, cognition_id, status, created_at_ms)
         VALUES ('revision-3', 'cognition-1', 'done', 1)`,
      ),
    ).toThrow();
    expect(() =>
      db.run(
        `INSERT INTO app_cognition_fts_work_receipts
           (revision_id, cognition_id, status, created_at_ms)
         VALUES ('revision-4', 'cognition-1', 'failed', 1)`,
      ),
    ).toThrow();
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('links revision parents to immutable revisions with the fixed relation enum', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    db.run(
      `INSERT INTO uc_projects (project_id, name, created_at_ms, updated_at_ms)
       VALUES ('project-1', 'Project', 1, 1)`,
    );
    db.run(
      `INSERT INTO cg_triggers
         (trigger_id, kind, source_revision_id, observed_deletion_generation,
          processor_version, priority, created_at_ms)
       VALUES ('trigger-1', 'EXPLICIT_COMMAND', NULL, 0, 'f1-explicit-v1', 100, 1)`,
    );
    db.run(
      `INSERT INTO cg_operations
         (operation_id, trigger_id, state, input_digest, created_at_ms, updated_at_ms)
       VALUES ('operation-1', 'trigger-1', 'received', 'sha256:test', 1, 1)`,
    );
    db.run(
      `INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle, created_at_ms)
       VALUES ('cognition-1', 'revision-1', 'ACTIVE', 1)`,
    );
    db.run(
      `INSERT INTO cg_revisions
         (cognitive_revision_id, cognition_id, revision_no, statement, type, effective_scope,
          scope_project_id, allowed_influence_json, temporal_validity, uncertainty, assertion,
          created_by_operation_id, created_at_ms)
       VALUES ('revision-1', 'cognition-1', 1, 'statement', 'UserPreference', 'PROJECT',
               'project-1', '["RETRIEVAL"]', 'STANDING', 'LOW', 'USER_CONFIRMED',
               'operation-1', 1),
              ('revision-2', 'cognition-1', 2, 'statement', 'UserPreference', 'PROJECT',
               'project-1', '["RETRIEVAL"]', 'STANDING', 'LOW', 'USER_CONFIRMED',
               'operation-1', 2)`,
    );
    db.run(
      `INSERT INTO cg_revision_parents (cognitive_revision_id, parent_revision_id, relation, created_at_ms)
       VALUES ('revision-2', 'revision-1', 'REINFORCEMENT', 2)`,
    );
    // One parent link per successor revision.
    expect(() =>
      db.run(
        `INSERT INTO cg_revision_parents (cognitive_revision_id, parent_revision_id, relation, created_at_ms)
         VALUES ('revision-2', 'revision-1', 'REINFORCEMENT', 3)`,
      ),
    ).toThrow();
    // A dangling parent reference is rejected.
    expect(() =>
      db.run(
        `INSERT INTO cg_revision_parents (cognitive_revision_id, parent_revision_id, relation, created_at_ms)
         VALUES ('revision-1', 'revision-missing', 'REINFORCEMENT', 3)`,
      ),
    ).toThrow();
    // Relations outside the fixed enum are rejected (no automatic merge kinds).
    expect(() =>
      db.run(
        `INSERT INTO cg_revisions
           (cognitive_revision_id, cognition_id, revision_no, statement, type, effective_scope,
            scope_project_id, allowed_influence_json, temporal_validity, uncertainty, assertion,
            created_by_operation_id, created_at_ms)
         VALUES ('revision-3', 'cognition-1', 3, 'statement', 'UserPreference', 'PROJECT',
                 'project-1', '["RETRIEVAL"]', 'STANDING', 'LOW', 'USER_CONFIRMED',
                 'operation-1', 3)`,
      ),
    ).not.toThrow();
    expect(() =>
      db.run(
        `INSERT INTO cg_revision_parents (cognitive_revision_id, parent_revision_id, relation, created_at_ms)
         VALUES ('revision-3', 'revision-1', 'MERGES', 3)`,
      ),
    ).toThrow();
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('migrates an empty v23 database forward into the cognition relations schema', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, migrationsThrough(dir, 'v23-migrations', 23));

    expect(runMigrations(db, defaultMigrationsDir)).toEqual(migrationVersions(24));

    const names = db
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .map((row) => row.name);
    expect(names).toContain('cg_semantic_relations');
    // Interpretations durably carry the model's relation claim (nullable pair).
    const interpretationColumns = db
      .all<{ name: string }>("SELECT name FROM pragma_table_info('cg_interpretations')")
      .map((column) => column.name);
    expect(interpretationColumns).toContain('relation_kind');
    expect(interpretationColumns).toContain('relation_revision_id');
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('refuses the relations migration on a pre-0023 predecessor shape', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, migrationsThrough(dir, 'v22-migrations', 22));
    // Apply 0024 alone: without the 0023 coverage/lexical shape its guard
    // must abort before any 0024 object exists.
    const onlyTwentyFour = join(dir, 'only-0024');
    mkdirSync(onlyTwentyFour);
    copyFileSync(
      join(defaultMigrationsDir, '0024_f1_cognition_relations.sql'),
      join(onlyTwentyFour, '0024_f1_cognition_relations.sql'),
    );

    expect(() => runMigrations(db, onlyTwentyFour)).toThrow();
    expect(
      db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'cg_semantic_relations'",
      )?.n,
    ).toBe(0);
  });

  it('pins the semantic relation shape: fixed kinds, distinct endpoints, unique triple', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    db.run(
      `INSERT INTO uc_projects (project_id, name, created_at_ms, updated_at_ms)
       VALUES ('project-1', 'Project', 1, 1)`,
    );
    db.run(
      `INSERT INTO cg_triggers
         (trigger_id, kind, source_revision_id, observed_deletion_generation,
          processor_version, priority, created_at_ms)
       VALUES ('trigger-1', 'EXPLICIT_COMMAND', NULL, 0, 'f1-explicit-v1', 100, 1)`,
    );
    db.run(
      `INSERT INTO cg_operations
         (operation_id, trigger_id, state, input_digest, created_at_ms, updated_at_ms)
       VALUES ('operation-1', 'trigger-1', 'received', 'sha256:test', 1, 1)`,
    );
    db.run(
      `INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle, created_at_ms)
       VALUES ('cognition-1', 'revision-1', 'ACTIVE', 1),
              ('cognition-2', 'revision-2', 'ACTIVE', 1)`,
    );
    db.run(
      `INSERT INTO cg_revisions
         (cognitive_revision_id, cognition_id, revision_no, statement, type, effective_scope,
          scope_project_id, allowed_influence_json, temporal_validity, uncertainty, assertion,
          created_by_operation_id, created_at_ms)
       VALUES ('revision-1', 'cognition-1', 1, 'wide statement', 'UserPreference', 'PROJECT',
               'project-1', '["RETRIEVAL"]', 'STANDING', 'LOW', 'USER_CONFIRMED',
               'operation-1', 1),
              ('revision-2', 'cognition-2', 1, 'narrow statement', 'UserPreference', 'PROJECT',
               'project-1', '["RETRIEVAL"]', 'STANDING', 'LOW', 'USER_CONFIRMED',
               'operation-1', 2)`,
    );
    const insertRelation = (
      relationId: string,
      revisionId: string,
      relatedRevisionId: string,
      relation: string,
    ): void => {
      db.run(
        `INSERT INTO cg_semantic_relations
           (relation_id, revision_id, related_revision_id, relation,
            created_by_operation_id, created_at_ms)
         VALUES (?, ?, ?, ?, 'operation-1', 3)`,
        relationId,
        revisionId,
        relatedRevisionId,
        relation,
      );
    };
    insertRelation('relation-1', 'revision-2', 'revision-1', 'NARROWS');
    insertRelation('relation-2', 'revision-1', 'revision-2', 'CONTRADICTS');
    // The fixed F1 kinds only: no MERGES/SUPERSEDES shell rows in this table.
    expect(() => insertRelation('relation-3', 'revision-2', 'revision-1', 'MERGES')).toThrow();
    expect(() => insertRelation('relation-4', 'revision-2', 'revision-1', 'SUPERSEDES')).toThrow();
    // A relation never points at itself.
    expect(() => insertRelation('relation-5', 'revision-1', 'revision-1', 'NARROWS')).toThrow();
    // One row per (revision, related, relation) triple.
    expect(() => insertRelation('relation-6', 'revision-2', 'revision-1', 'NARROWS')).toThrow();
    // Dangling endpoints are rejected.
    expect(() => insertRelation('relation-7', 'revision-missing', 'revision-1', 'NARROWS')).toThrow();
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('keeps v23 cognition rows intact with nullable relation claims and zero relations', () => {
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, migrationsThrough(dir, 'v23-data-migrations', 23));
    db.run(
      `INSERT INTO uc_projects (project_id, name, created_at_ms, updated_at_ms)
       VALUES ('project-1', 'Project', 1, 1)`,
    );
    db.run(
      `INSERT INTO cg_triggers
         (trigger_id, kind, source_revision_id, observed_deletion_generation,
          processor_version, priority, created_at_ms)
       VALUES ('trigger-1', 'EXPLICIT_COMMAND', NULL, 0, 'f1-explicit-v1', 100, 1)`,
    );
    db.run(
      `INSERT INTO cg_operations
         (operation_id, trigger_id, state, input_digest, created_at_ms, updated_at_ms)
       VALUES ('operation-1', 'trigger-1', 'received', 'sha256:test', 1, 1)`,
    );
    db.run(
      `INSERT INTO cg_model_calls
         (model_call_id, operation_id, round_no, http_attempts, repair_used, latency_ms,
          status, created_at_ms)
       VALUES ('call-1', 'operation-1', 1, 1, 0, 5, 'SUCCEEDED', 1)`,
    );
    db.run(
      `INSERT INTO cg_interpretations
         (interpretation_id, operation_id, model_call_id, round_no, statement, proposed_type,
          proposed_scope, proposed_allowed_influence_json, persistence, temporal_validity,
          uncertainty, target_span_refs_json, source_revision_refs_json, created_at_ms)
       VALUES ('interpretation-1', 'operation-1', 'call-1', 1, 'statement', 'UserPreference',
               'PROJECT', '["RETRIEVAL"]', 'DURABLE', 'STANDING', 'LOW', '["span-1"]',
               '["revision-1"]', 1)`,
    );

    expect(runMigrations(db, defaultMigrationsDir)).toEqual(migrationVersions(24));

    // The pre-existing interpretation survives with a NULL relation claim.
    expect(
      db.get<{ relation_kind: string | null; relation_revision_id: string | null }>(
        `SELECT relation_kind, relation_revision_id FROM cg_interpretations
         WHERE interpretation_id = 'interpretation-1'`,
      ),
    ).toEqual({ relation_kind: null, relation_revision_id: null });
    expect(
      db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cg_semantic_relations')?.n,
    ).toBe(0);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
