import { createHash } from 'node:crypto';
import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

function databaseAtVersion45() {
  const directory = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir)
    .filter((entry) => /^\d{4}_.+\.sql$/u.test(entry) && Number(entry.slice(0, 4)) <= 45)
    .sort()) {
    copyFileSync(join(defaultMigrationsDir, name), join(directory, name));
  }
  const database = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(database, directory)).toHaveLength(45);
  return database;
}

function migrationsThrough46() {
  const directory = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir)
    .filter((entry) => /^\d{4}_.+\.sql$/u.test(entry) && Number(entry.slice(0, 4)) <= 46)
    .sort())
    copyFileSync(join(defaultMigrationsDir, name), join(directory, name));
  return directory;
}

describe('migration 0046 P5 exact feedback', () => {
  it.each([1, 2])('backfills only a provable historical Run origin when linked Run count is %i', (runCount) => {
    const database = databaseAtVersion45();
    const body = Buffer.from('Historical feedback');
    const digest = createHash('sha256').update(body).digest('hex');
    database.run("INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)");
    database.run("INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)");
    database.run(`INSERT INTO ar_run_coordination_records (
      run_id, run_key, turn_id, restore_epoch, fidelity, agent_registration_id,
      connector_installation_id, agent_session_generation, native_session_id,
      native_turn_id, initial_context_eligible, context_permission_generation,
      deletion_generation_observed, observability, state, created_at_ms, last_observed_at_ms
    ) VALUES ('run-old', 'key-old', 'turn-old', 0, 'TURN_BOUNDED', 'agent-1',
      'installation', 1, 'session', 'native-turn', 0, 0, 0, 'OBSERVABLE', 'OPEN', 100, 100)`);
    database.run(
      `INSERT INTO se_sources (
      source_id, user_id, source_kind, stable_origin_key, source_generation, lifecycle_state, created_at_ms
    ) VALUES ('source-old', 'user-1', 'USER_COMMAND', ?, 1, 'ACTIVE', 100)`,
      Buffer.from('old-origin'),
    );
    database.run("INSERT INTO se_content_objects VALUES ('content-old', ?, ?, ?, 100, NULL)", digest, body.length, body);
    database.run(`INSERT INTO se_source_revisions (
      source_revision_id, source_id, revision_seq, revision_kind, completeness, content_id,
      permission_generation_observed, deletion_generation_observed, occurred_at_ms, captured_at_ms, committed_at_ms
    ) VALUES ('revision-old', 'source-old', 1, 'USER_COMMAND_RECORDED', 'COMPLETE', 'content-old', 1, 0, 100, 100, 100)`);
    database.run(`INSERT INTO se_evidence (
      evidence_id, source_revision_id, role, fragment_ordinal, agent_registration_id, created_at_ms
    ) VALUES ('evidence-old', 'revision-old', 'USER', 0, NULL, 100)`);
    database.run("INSERT INTO se_evidence_spans VALUES ('span-old', 'evidence-old', 0, ?, ?, 1, 1, 100)", body.length, digest);
    database.run(
      `INSERT INTO se_user_command_receipts (
      command_id, feedback_id, typed_kind, source_id, source_revision_id, evidence_span_id, command_fingerprint, created_at_ms
    ) VALUES ('command-old', ?, ?, 'source-old', 'revision-old', 'span-old', ?, 100)`,
      runCount === 1 ? null : 'feedback-old',
      runCount === 1 ? 'PLAIN' : 'TASK_OUTCOME_V1',
      digest,
    );
    database.run(`INSERT INTO ar_run_fact_links (
      link_id, run_id, exposure_id, kind, source_id, source_revision_id, evidence_span_id, command_id, created_at_ms
    ) VALUES ('link-old', 'run-old', NULL, 'USER_FEEDBACK', 'source-old', 'revision-old', 'span-old', 'command-old', 100)`);
    if (runCount === 2) {
      database.run(`INSERT INTO ar_run_coordination_records (
        run_id, run_key, turn_id, restore_epoch, fidelity, agent_registration_id,
        connector_installation_id, agent_session_generation, native_session_id,
        native_turn_id, initial_context_eligible, context_permission_generation,
        deletion_generation_observed, observability, state, created_at_ms, last_observed_at_ms
      ) VALUES ('run-other', 'key-other', 'turn-other', 0, 'TURN_BOUNDED', 'agent-1',
        'installation', 1, 'session', 'native-turn-other', 0, 0, 0, 'OBSERVABLE', 'OPEN', 100, 100)`);
      database.run(`INSERT INTO ar_run_fact_links (
        link_id, run_id, exposure_id, kind, source_id, source_revision_id, evidence_span_id, command_id, created_at_ms
      ) VALUES ('link-other', 'run-other', NULL, 'USER_FEEDBACK', 'source-old', 'revision-old', 'span-old', 'command-old', 100)`);
    }
    expect(runMigrations(database, migrationsThrough46())).toEqual([46]);
    expect(database.get('SELECT origin_run_id FROM se_user_command_receipts WHERE command_id = ?', 'command-old')).toEqual({
      origin_run_id: runCount === 1 ? 'run-old' : null,
    });
    database.run("DELETE FROM ar_run_fact_links WHERE link_id = 'link-old'");
    expect(database.get('SELECT origin_run_id FROM se_user_command_receipts WHERE command_id = ?', 'command-old')).toEqual({
      origin_run_id: runCount === 1 ? 'run-old' : null,
    });
  });

  it('retains Source feedback origin and adds only Cognition-owned exact signal and reference facts', () => {
    const database = databaseAtVersion45();
    expect(runMigrations(database, migrationsThrough46())).toEqual([46]);
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 46 });
    expect(database.all<{ name: string }>('PRAGMA table_info(se_user_command_receipts)').some((column) => column.name === 'origin_run_id')).toBe(true);
    expect(
      database
        .all<{ name: string }>(
          "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('cg_judgment_signals', 'cg_user_reference_facts') ORDER BY name",
        )
        .map(({ name }) => name),
    ).toEqual(['cg_judgment_signals', 'cg_user_reference_facts']);
  });

  it('rolls back both tables when the schema publication fails', () => {
    const database = databaseAtVersion45();
    database.exec(`CREATE TEMP TRIGGER reject_schema_46 BEFORE UPDATE OF schema_version ON sl_schema_metadata
      WHEN NEW.schema_version = 46 BEGIN SELECT RAISE(ABORT, 'synthetic schema 46 failure'); END`);
    expect(() => runMigrations(database, migrationsThrough46())).toThrow('synthetic schema 46 failure');
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 45 });
    expect(database.get("SELECT name FROM sqlite_schema WHERE name = 'cg_judgment_signals'")).toBeUndefined();
    expect(database.all<{ name: string }>('PRAGMA table_info(se_user_command_receipts)').some((column) => column.name === 'origin_run_id')).toBe(false);
  });
});
