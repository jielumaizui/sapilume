import { createHash } from 'node:crypto';
import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

function migrationDirectoryThrough(version: number) {
  const directory = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir)
    .filter((name) => Number(name.slice(0, 4)) <= version && /^\d{4}_.+\.sql$/u.test(name))
    .sort()) {
    copyFileSync(join(defaultMigrationsDir, name), join(directory, name));
  }
  return directory;
}

function databaseAtVersion36() {
  const directory = migrationDirectoryThrough(36);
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
    expect(runMigrations(database, migrationDirectoryThrough(37))).toEqual([37]);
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
    expect(() => runMigrations(database, migrationDirectoryThrough(37))).toThrow('synthetic schema publication failure');
    expect(database.all('SELECT * FROM ar_run_fact_links')).toEqual(links);
    expect(database.all('SELECT * FROM sl_schema_migrations ORDER BY version')).toEqual(ledger);
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 36 });
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});

describe('P4 Context Evolution migration', () => {
  it('preserves existing grants and Runs without inventing an enabled programme or learned policy', () => {
    const database = databaseAtVersion36();
    seedVersion36Facts(database);
    expect(runMigrations(database, migrationDirectoryThrough(37))).toEqual([37]);
    const oldRun = database.get('SELECT run_id, revision, state FROM ar_run_coordination_records WHERE run_id = ?', 'run-old');
    database.run(
      `INSERT INTO dl_data_use_grants (
         permission_id, use_kind, user_id, scope_json, state, generation,
         retention_policy, created_at_ms, updated_at_ms
       ) VALUES ('old-grant', 'USER_COMMAND_CAPTURE', 'user-1', ?, 'granted', 1,
         'KEEP_UNTIL_USER_DELETES', 100, 100)`,
      JSON.stringify({
        agent: { mode: 'ANY' },
        source: { mode: 'EXACT', value: 'source-old' },
        operation: { mode: 'EXACT', value: 'old-command' },
        processingLocation: { mode: 'ANY' },
        provider: { mode: 'ANY' },
        profileGeneration: { mode: 'ANY' },
        binding: { mode: 'ANY' },
        modelRole: { mode: 'ANY' },
        modelPurpose: { mode: 'ANY' },
        destinationFingerprint: { mode: 'ANY' },
      }),
    );
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
    ]);
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 75 });
    expect(database.get('SELECT run_id, revision, state FROM ar_run_coordination_records WHERE run_id = ?', 'run-old')).toEqual(oldRun);
    expect(database.get('SELECT policy_candidate_id, policy_evaluation_id FROM ar_run_coordination_records WHERE run_id = ?', 'run-old')).toEqual({
      policy_candidate_id: null,
      policy_evaluation_id: null,
    });
    expect(database.get('SELECT permission_id FROM dl_data_use_grants WHERE permission_id = ?', 'old-grant')).toEqual({ permission_id: 'old-grant' });
    expect(database.get('SELECT current_generation FROM dl_data_use_generations WHERE use_kind = ?', 'EVOLUTION_ANALYSIS')).toEqual({
      current_generation: 0,
    });
    for (const table of ['ev_programme', 'ev_signals', 'ev_candidates', 'ev_evaluations', 'ev_policy_state', 'uc_behavior_approvals']) {
      expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`)?.count).toBe(0);
    }
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('rolls back the 0038 DL rebuild and EV objects together if publication fails', () => {
    const database = databaseAtVersion36();
    seedVersion36Facts(database);
    expect(runMigrations(database, migrationDirectoryThrough(37))).toEqual([37]);
    const grantsBefore = database.all('SELECT * FROM dl_data_use_generations ORDER BY use_kind');
    const runBefore = database.get('SELECT * FROM ar_run_coordination_records WHERE run_id = ?', 'run-old');
    database.exec(`CREATE TEMP TRIGGER reject_schema_38 BEFORE UPDATE OF schema_version ON sl_schema_metadata
      WHEN NEW.schema_version = 38 BEGIN SELECT RAISE(ABORT, 'synthetic 0038 publication failure'); END`);
    expect(() => runMigrations(database, defaultMigrationsDir)).toThrow('synthetic 0038 publication failure');
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 37 });
    expect(database.all('SELECT * FROM dl_data_use_generations ORDER BY use_kind')).toEqual(grantsBefore);
    expect(database.get('SELECT * FROM ar_run_coordination_records WHERE run_id = ?', 'run-old')).toEqual(runBefore);
    expect(database.get("SELECT 1 FROM sqlite_schema WHERE name = 'ev_programme'")).toBeUndefined();
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});

describe('P4 complete Context evaluation migration', () => {
  it('preserves old command receipts and accepts the controlled input kind at 0039', () => {
    const database = databaseAtVersion36();
    seedVersion36Facts(database);
    expect(runMigrations(database, migrationDirectoryThrough(38))).toEqual([37, 38]);
    expect(runMigrations(database, migrationDirectoryThrough(39))).toEqual([39]);
    expect(database.get('SELECT source_id, typed_kind FROM se_user_command_receipts WHERE command_id = ?', 'old-command')).toEqual({
      source_id: 'source-old',
      typed_kind: 'PLAIN',
    });
    database.run(`INSERT INTO se_user_command_receipts (
      command_id, typed_kind, source_id, source_revision_id, evidence_span_id, created_at_ms
    ) VALUES ('controlled-command', 'CONTROLLED_CONTEXT_INPUT', 'source-old', 'revision-old', 'span-old', 200)`);
    expect(database.get('SELECT typed_kind FROM se_user_command_receipts WHERE command_id = ?', 'controlled-command')).toEqual({
      typed_kind: 'CONTROLLED_CONTEXT_INPUT',
    });
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('rolls back the 0039 receipt rebuild and attempt tables if publication fails', () => {
    const database = databaseAtVersion36();
    seedVersion36Facts(database);
    expect(runMigrations(database, migrationDirectoryThrough(38))).toEqual([37, 38]);
    const receipts = database.all('SELECT * FROM se_user_command_receipts ORDER BY accepted_seq');
    database.exec(`CREATE TEMP TRIGGER reject_schema_39 BEFORE UPDATE OF schema_version ON sl_schema_metadata
      WHEN NEW.schema_version = 39 BEGIN SELECT RAISE(ABORT, 'synthetic 0039 publication failure'); END`);
    expect(() => runMigrations(database, defaultMigrationsDir)).toThrow('synthetic 0039 publication failure');
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 38 });
    expect(database.all('SELECT * FROM se_user_command_receipts ORDER BY accepted_seq')).toEqual(receipts);
    expect(database.get("SELECT 1 FROM sqlite_schema WHERE name = 'ev_model_attempts'")).toBeUndefined();
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});

describe('P4 Cognition Evolution migration', () => {
  function version39WithEvaluation() {
    const database = databaseAtVersion36();
    seedVersion36Facts(database);
    expect(runMigrations(database, migrationDirectoryThrough(39))).toEqual([37, 38, 39]);
    database.run(`INSERT INTO ev_programme (user_id, programme_id, created_at_ms, updated_at_ms)
      VALUES ('user-1', 'programme-1', 1, 1)`);
    const bundle = JSON.stringify({
      context: { weightMode: 'EQUAL', route: 'CURRENT', optionalBudgetPercent: 100 },
      cognition: { guidanceText: '', maxRetryRounds: null },
      llm: { profileRef: null },
      nudge: { mode: 'NORMAL' },
    });
    const digest = createHash('sha256').update(bundle).digest('hex');
    database.run(
      `INSERT INTO ev_candidates (
      candidate_id, programme_id, target, bundle_json, payload_digest, training_evaluation_id,
      prediction_json, rationale_code, binding_json, producer_version, created_at_ms, proposal_expires_at_ms
    ) VALUES ('candidate-1', 'programme-1', 'CONTEXT_SELECTION_V1', ?, ?, 'evaluation-1',
      '{}', 'TEST', '{}', 'fixture', 1, 1000)`,
      bundle,
      digest,
    );
    database.run(`INSERT INTO ev_evaluations (
      evaluation_id, programme_id, mode, intent, target, candidate_id, state, metric_version,
      valid_until_ms, restore_epoch, activation_precondition_json, execution_binding_json,
      input_validity_json, created_at_ms, updated_at_ms
    ) VALUES ('evaluation-1', 'programme-1', 'OFFLINE', 'NEW_CANDIDATE', 'CONTEXT_SELECTION_V1',
      'candidate-1', 'PASS', 'fixture', 1000, 0, '{}', '{}', '{}', 1, 1)`);
    database.run(`INSERT INTO ev_work (work_id, evaluation_id, kind, state, next_due_at_ms, created_at_ms)
      VALUES ('work-1', 'evaluation-1', 'EVALUATION', 'COMPLETED', 1, 1)`);
    return database;
  }

  it('preserves linked candidates, evaluations and work while widening their canonical target checks', () => {
    const database = version39WithEvaluation();
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
    ]);
    expect(database.get(`SELECT target FROM ev_candidates WHERE candidate_id = 'candidate-1'`)).toEqual({ target: 'CONTEXT_SELECTION_V1' });
    expect(database.get(`SELECT target FROM ev_evaluations WHERE evaluation_id = 'evaluation-1'`)).toEqual({ target: 'CONTEXT_SELECTION_V1' });
    expect(database.get(`SELECT evaluation_id, next_step FROM ev_work WHERE work_id = 'work-1'`)).toEqual({
      evaluation_id: 'evaluation-1',
      next_step: 'LOCAL',
    });
    database.run(`UPDATE ev_candidates SET target = 'COGNITION_GUIDANCE_V1' WHERE candidate_id = 'candidate-1'`);
    database.run(`UPDATE ev_evaluations SET target = 'COGNITION_GUIDANCE_V1' WHERE evaluation_id = 'evaluation-1'`);
    database.run(`UPDATE ev_work SET next_step = 'CG_BASELINE' WHERE work_id = 'work-1'`);
    expect(database.get(`SELECT typed_kind FROM se_user_command_receipts WHERE command_id = 'old-command'`)).toEqual({ typed_kind: 'PLAIN' });
    database.run(`INSERT INTO se_user_command_receipts (
      command_id, typed_kind, source_id, source_revision_id, evidence_span_id, created_at_ms
    ) VALUES ('correction-command', 'COGNITION_CORRECTION_V1', 'source-old', 'revision-old', 'span-old', 200)`);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('rolls back all 0040 rebuilds when publication fails', () => {
    const database = version39WithEvaluation();
    const candidate = database.get(`SELECT * FROM ev_candidates WHERE candidate_id = 'candidate-1'`);
    const evaluation = database.get(`SELECT * FROM ev_evaluations WHERE evaluation_id = 'evaluation-1'`);
    const work = database.get(`SELECT * FROM ev_work WHERE work_id = 'work-1'`);
    database.exec(`CREATE TEMP TRIGGER reject_schema_40 BEFORE UPDATE OF schema_version ON sl_schema_metadata
      WHEN NEW.schema_version = 40 BEGIN SELECT RAISE(ABORT, 'synthetic 0040 publication failure'); END`);
    expect(() => runMigrations(database, defaultMigrationsDir)).toThrow('synthetic 0040 publication failure');
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 39 });
    expect(database.get(`SELECT * FROM ev_candidates WHERE candidate_id = 'candidate-1'`)).toEqual(candidate);
    expect(database.get(`SELECT * FROM ev_evaluations WHERE evaluation_id = 'evaluation-1'`)).toEqual(evaluation);
    expect(database.get(`SELECT * FROM ev_work WHERE work_id = 'work-1'`)).toEqual(work);
    expect(database.get("SELECT 1 FROM sqlite_schema WHERE name = 'cg_model_attempt_facts'")).toBeUndefined();
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
