import { createHash } from 'node:crypto';
import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

function databaseAtVersion36() {
  const directory = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir)
    .filter((name) => /^00(?:0[1-9]|[12][0-9]|3[0-6])_.+\.sql$/u.test(name))
    .sort()) {
    copyFileSync(join(defaultMigrationsDir, name), join(directory, name));
  }
  const database = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(database, directory)).toHaveLength(36);
  return database;
}

function seedVersion36Facts(database: ReturnType<typeof databaseAtVersion36>) {
  const body = Buffer.from('Feedback before P4');
  const digest = createHash('sha256').update(body).digest('hex');
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
  database.run(`INSERT INTO app_configuration_values VALUES ('context.pack_receipt_retention_days', '7', 1, 1)`);
  database.run(`INSERT INTO ar_run_coordination_records (
    run_id, run_key, turn_id, restore_epoch, fidelity, agent_registration_id,
    connector_installation_id, agent_session_generation, native_session_id,
    native_turn_id, initial_context_eligible, context_permission_generation,
    deletion_generation_observed, observability, state, created_at_ms,
    last_observed_at_ms
  ) VALUES ('run-old', 'key-old', 'turn-old', 0, 'TURN_BOUNDED', 'agent-1',
    'installation', 1, 'session', 'native-turn', 0, 0, 0, 'OBSERVABLE', 'OPEN', 100, 100)`);
  database.run(
    `INSERT INTO se_sources (
    source_id, user_id, source_kind, stable_origin_key, source_generation,
    lifecycle_state, created_at_ms
  ) VALUES ('source-old', 'user-1', 'USER_COMMAND', ?, 1, 'ACTIVE', 100)`,
    Buffer.from('old-origin'),
  );
  database.run(`INSERT INTO se_content_objects VALUES ('content-old', ?, ?, ?, 100, NULL)`, digest, body.length, body);
  database.run(`INSERT INTO se_source_revisions (
    source_revision_id, source_id, revision_seq, revision_kind, completeness,
    content_id, permission_generation_observed, deletion_generation_observed,
    occurred_at_ms, captured_at_ms, committed_at_ms
  ) VALUES ('revision-old', 'source-old', 1, 'USER_COMMAND_RECORDED', 'COMPLETE',
    'content-old', 1, 0, 100, 100, 100)`);
  database.run(`INSERT INTO se_evidence (
    evidence_id, source_revision_id, role, fragment_ordinal, agent_registration_id, created_at_ms
  ) VALUES ('evidence-old', 'revision-old', 'USER', 0, NULL, 100)`);
  database.run(`INSERT INTO se_evidence_spans VALUES ('span-old', 'evidence-old', 0, ?, ?, 1, 1, 100)`, body.length, digest);
  database.run(`INSERT INTO ar_run_fact_links (
    link_id, run_id, exposure_id, kind, source_id, source_revision_id,
    evidence_span_id, command_id, created_at_ms
  ) VALUES ('feedback:old-command', 'run-old', NULL, 'USER_FEEDBACK',
    'source-old', 'revision-old', 'span-old', 'old-command', 100)`);
  database.run(`INSERT INTO ct_context_packs (
    pack_id, pack_identity, request_identity, run_id, exposure_id,
    agent_registration_id, connector_installation_id, agent_session_generation,
    native_session_id, native_turn_id, context_permission_generation,
    deletion_generation_observed, cognition_watermark, renderer_version,
    rendered_content, truncated, evaluated_at_ms, created_at_ms,
    evidence_answer_state, evidence_answer_reason_code
  ) VALUES ('pack-old', 'identity-old', 'request-old', 'run-old', 'exposure-old',
    'agent-1', 'installation', 1, 'session', 'native-turn', 0, 0, 0,
    'renderer-old', 'historical content', 0, 100, 100,
    'EVIDENCE_LIST_ONLY', 'NO_EVIDENCE')`);
}

describe('P4 feedback and Context migration', () => {
  it('preserves the 0036 feedback identity and fixes old Pack expiry from the active retention', () => {
    const database = databaseAtVersion36();
    seedVersion36Facts(database);
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([37]);
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 37 });
    expect(database.get('SELECT link_id FROM ar_run_fact_links WHERE command_id = ?', 'old-command')).toEqual({ link_id: 'feedback:old-command' });
    expect(
      database.get('SELECT source_id, source_revision_id, evidence_span_id, typed_kind FROM se_user_command_receipts WHERE command_id = ?', 'old-command'),
    ).toEqual({ source_id: 'source-old', source_revision_id: 'revision-old', evidence_span_id: 'span-old', typed_kind: 'PLAIN' });
    expect(database.get('SELECT expires_at_ms FROM ct_context_packs WHERE pack_id = ?', 'pack-old')).toEqual({ expires_at_ms: 100 + 7 * 86_400_000 });
    expect(database.get('SELECT due_at_ms FROM ct_work_receipts WHERE pack_id = ?', 'pack-old')).toEqual({ due_at_ms: 100 + 7 * 86_400_000 });
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('rolls the entire rebuild back if schema publication fails', () => {
    const database = databaseAtVersion36();
    seedVersion36Facts(database);
    const links = database.all('SELECT * FROM ar_run_fact_links');
    const ledger = database.all('SELECT * FROM sl_schema_migrations ORDER BY version');
    database.exec(`CREATE TEMP TRIGGER reject_schema_37 BEFORE UPDATE OF schema_version ON sl_schema_metadata
      WHEN NEW.schema_version = 37 BEGIN SELECT RAISE(ABORT, 'synthetic schema publication failure'); END`);
    expect(() => runMigrations(database, defaultMigrationsDir)).toThrow('synthetic schema publication failure');
    expect(database.all('SELECT * FROM ar_run_fact_links')).toEqual(links);
    expect(database.all('SELECT * FROM sl_schema_migrations ORDER BY version')).toEqual(ledger);
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 36 });
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
