import { createHash } from 'node:crypto';
import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);
const targets = [
  'CONTEXT_SELECTION_V1',
  'COGNITION_GUIDANCE_V1',
  'COGNITION_RETRY_BUDGET_V1',
  'SAPILUME_LLM_ROUTE_V1',
  'IMPROVEMENT_NUDGE_V1',
  'DECISION_SUPPORT_DELIVERY_V1',
];

function version53(version = 53) {
  const directory = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir).filter((entry) => /^\d{4}_.+\.sql$/u.test(entry) && Number(entry.slice(0, 4)) <= version))
    copyFileSync(join(defaultMigrationsDir, name), join(directory, name));
  const db = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(db, directory).at(-1)).toBe(version);
  db.run("INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)");
  db.run("INSERT INTO ev_programme (user_id, programme_id, created_at_ms, updated_at_ms) VALUES ('user-1', 'programme-1', 1, 1)");
  db.run(`INSERT INTO uc_cognition_model_profiles (profile_id, model_role, adapter_kind, endpoint_url, model_id, destination_json, limits_json,
  state, generation, created_at_ms, updated_at_ms)
    VALUES ('profile', 'LLM', 'OPENAI_COMPATIBLE', 'https://models.example.test/v1/chat/completions', 'synthetic', '{}', '{}', 'candidate', 1, 1, 1)`);
  for (const [index, target] of targets.entries()) {
    const id = String(index);
    db.run(
      `INSERT INTO ev_candidates (candidate_id, programme_id, target, bundle_json, payload_digest, training_evaluation_id, prediction_json,
      rationale_code, binding_json, producer_version, created_at_ms, proposal_expires_at_ms)
      VALUES (?, 'programme-1', ?, '{}', ?, ?, '{}', 'historical', '{}', 'V1', 1, 1000)`,
      `candidate-${id}`,
      target,
      'a'.repeat(64),
      `evaluation-${id}`,
    );
    db.run(
      `INSERT INTO ev_evaluations (evaluation_id, programme_id, mode, intent, target, candidate_id, state, metric_version, valid_until_ms,
      restore_epoch, activation_precondition_json, execution_binding_json, input_validity_json, created_at_ms, updated_at_ms)
      VALUES (?, 'programme-1', 'OFFLINE', 'NEW_CANDIDATE', ?, ?, 'PASS', 'V1', 1000, 0, '{}', '{}', '{}', 1, 1)`,
      `evaluation-${id}`,
      target,
      `candidate-${id}`,
    );
    db.run(
      `INSERT INTO ev_work (work_id, evaluation_id, kind, state, next_due_at_ms, created_at_ms) VALUES (?, ?, 'EVALUATION', 'COMPLETED', 1, 1)`,
      `work-${id}`,
      `evaluation-${id}`,
    );
    db.run(
      `INSERT INTO ev_model_attempts (attempt_id, work_id, unit_key, arm, call_kind, ordinal, profile_id, profile_generation,
      destination_fingerprint, budget_revision, budget_day, state, input_tokens, output_tokens, latency_ms, reserved_at_ms, sent_at_ms,
      settled_at_ms)
      VALUES (?, ?, 'unit', 'PROPOSAL', 'GUIDANCE_PROPOSAL', 1, 'profile', 1, 'destination', 1, '2026-10-01', 'COMPLETED', ?, 40, 0.5, 1, 2, 3)`,
      `attempt-${id}`,
      `work-${id}`,
      index + 1,
    );
  }
  const body = Buffer.from('Historical goal');
  const hash = createHash('sha256').update(body).digest('hex');
  db.run(
    `INSERT INTO se_sources (source_id, user_id, source_kind, stable_origin_key, source_generation, lifecycle_state, created_at_ms)
    VALUES ('source', 'user-1', 'USER_COMMAND', ?, 1, 'ACTIVE', 1)`,
    Buffer.from('origin'),
  );
  db.run('INSERT INTO se_content_objects VALUES (?, ?, ?, ?, ?, NULL)', 'content', hash, body.length, body, 1);
  db.run(`INSERT INTO se_source_revisions (source_revision_id, source_id, revision_seq, revision_kind, completeness, content_id,
  permission_generation_observed, deletion_generation_observed, committed_at_ms)
    VALUES ('revision', 'source', 1, 'USER_COMMAND_RECORDED', 'COMPLETE', 'content', 1, 0, 1)`);
  db.run(`INSERT INTO se_evidence (evidence_id, source_revision_id, role, fragment_ordinal, created_at_ms) VALUES ('evidence', 'revision', 'USER', 0, 1)`);
  db.run(
    `INSERT INTO se_evidence_spans (evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte, quote_sha256, line_start, line_end, created_at_ms)
    VALUES ('span', 'evidence', 0, ?, ?, 1, 1, 1)`,
    body.length,
    hash,
  );
  db.run(`INSERT INTO se_user_command_receipts (command_id, typed_kind, source_id, source_revision_id, evidence_span_id, created_at_ms)
    VALUES ('command', 'PLAIN', 'source', 'revision', 'span', 1)`);
  db.run(`INSERT INTO cg_problem_threads (problem_id, user_id, command_id, revision, status, created_at_ms, updated_at_ms)
    VALUES ('problem', 'user-1', 'command', 1, 'CLOSED', 1, 2)`);
  db.run(
    `INSERT INTO ac_executions (execution_id, invocation_id, user_id, problem_id, caller_key, request_id, payload_digest, origin_kind, method_kind,
    method_version, method_digest, graph_json, budget_json, input_cut_json, input_cut_digest, restore_epoch, due_at_ms, permission_id,
    permission_generation, deletion_generation, revision, state, step_cursor, outcome_state, created_at_ms, updated_at_ms, terminal_at_ms)
    VALUES ('execution', 'invocation', 'user-1', 'problem', 'WORKSHOP', 'action-request', ?, 'WORKSHOP', 'BUILTIN_BASELINE', 'PROBLEM_ANALYSIS_V1',
    ?, '[]', '{}', '{}', ?, 0, 1, 'permission', 1, 0, 2, 'FAILED', 4, 'UNKNOWN', 1, 2, 2)`,
    'a'.repeat(64),
    'b'.repeat(64),
    'c'.repeat(64),
  );
  db.run(
    `INSERT INTO ac_execution_steps (execution_id, node_id, attempt_no, state, input_digest, created_at_ms, updated_at_ms)
    VALUES ('execution', 4, 1, 'FAILED', ?, 1, 2)`,
    'c'.repeat(64),
  );
  db.run(
    `INSERT INTO cg_problem_episodes (episode_id, problem_id, origin_kind, origin_key, input_cut_digest,
      execution_id, independence_group, created_at_ms, updated_at_ms)
     VALUES ('episode', 'problem', 'WORKSHOP', 'execution', ?, 'execution', 'problem', 1, 2)`,
    'c'.repeat(64),
  );
  return db;
}

function snapshot(db: ReturnType<typeof version53>) {
  return Object.fromEntries(
    ['ev_candidates', 'ev_evaluations', 'ev_work', 'ev_model_attempts', 'ac_executions', 'ac_execution_steps', 'cg_problem_episodes'].map((table) => [
      table,
      db.all(`SELECT * FROM ${table} ORDER BY 1`),
    ]),
  );
}

describe('P6-02A migration 0054', () => {
  it('preserves all six historical EV targets, linked work, usage, and baseline execution while enforcing trusted training', () => {
    const db = version53();
    const before = snapshot(db);
    expect(runMigrations(db, defaultMigrationsDir)).toEqual([54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75]);
    for (const [table, rows] of Object.entries(before)) expect(db.all(`SELECT ${Object.keys(rows[0]!).join(',')} FROM ${table} ORDER BY 1`)).toEqual(rows);
    expect(db.get('SELECT purpose, capability_revision_id, training_permit_id FROM ac_executions')).toEqual({
      purpose: 'TASK',
      capability_revision_id: null,
      training_permit_id: null,
    });
    expect(() => db.run("UPDATE ac_executions SET purpose = 'TRAIN' WHERE execution_id = 'execution'")).toThrow();
    expect(() => db.run("UPDATE ev_work SET kind = 'CAPABILITY_BUILD' WHERE work_id = 'work-0'")).toThrow();
    expect(() => db.run("UPDATE ev_candidates SET target = 'TASK_CAPABILITY_V1' WHERE candidate_id = 'candidate-0'")).toThrow();
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(db.all("SELECT name FROM sqlite_schema WHERE name LIKE '%v53'")).toEqual([]);
  });

  it('rolls back rebuilt tables, columns, constraints, and publication together', () => {
    const db = version53();
    const before = snapshot(db);
    db.exec(
      `CREATE TEMP TRIGGER reject_54 BEFORE UPDATE OF schema_version ON sl_schema_metadata WHEN NEW.schema_version = 54
      BEGIN SELECT RAISE(ABORT, 'synthetic publication failure'); END`,
    );
    expect(() => runMigrations(db, defaultMigrationsDir)).toThrow('synthetic publication failure');
    expect(snapshot(db)).toEqual(before);
    expect(db.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 53 });
    expect(db.get("SELECT name FROM sqlite_schema WHERE name = 'ev_capability_bodies'")).toBeUndefined();
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('rejects an unknown historical target and preserves the original app/data pair', () => {
    const db = version53();
    db.exec('PRAGMA ignore_check_constraints = ON');
    db.run("UPDATE ev_candidates SET target = 'UNKNOWN_TARGET' WHERE candidate_id = 'candidate-0'");
    db.exec('PRAGMA ignore_check_constraints = OFF');
    expect(() => runMigrations(db, defaultMigrationsDir)).toThrow();
    expect(db.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 53 });
    expect(db.get("SELECT target FROM ev_candidates WHERE candidate_id = 'candidate-0'")).toEqual({ target: 'UNKNOWN_TARGET' });
    expect(db.get("SELECT name FROM sqlite_schema WHERE name = 'ev_capability_bodies'")).toBeUndefined();
  });
});

function legacyAutonomyCosts(version = 57) {
  const db = version53(version),
    now = Date.now();
  db.run('UPDATE ev_programme SET budget_day = ?', new Date(now).toISOString().slice(0, 10));
  db.run('UPDATE ev_model_attempts SET budget_day = ?', new Date(now).toISOString().slice(0, 10));
  db.run(
    `INSERT INTO ev_learning_attempts (
    learning_attempt_id,programme_id,user_id,problem_id,caller_key,request_id,payload_digest,input_cut_json,input_cut_digest,
    lineage_refs_json,model_snapshot_json,permission_id,permission_generation,restore_epoch,state,revision,created_at_ms,updated_at_ms,
    root_learning_attempt_id,authorization_operation_id
  ) VALUES ('learning','programme-1','user-1','problem','WORKSHOP','learning-request',?,'{}',?,'[]','{}','permission',1,0,'FAILED',1,?,?,
    'learning','learning')`,
    'a'.repeat(64),
    'b'.repeat(64),
    now,
    now,
  );
  db.run(
    `INSERT INTO ev_candidates (
    candidate_id,programme_id,target,bundle_json,payload_digest,learning_attempt_id,prediction_json,rationale_code,binding_json,
    producer_version,created_at_ms,proposal_expires_at_ms
  ) VALUES ('generated','programme-1','TASK_CAPABILITY_V1','{}',?,'learning','{}','migration fixture','{}','V1',?,?)`,
    'a'.repeat(64),
    now,
    now + 10000,
  );
  db.run(
    `INSERT INTO ev_capability_bodies (
    candidate_id,capability_id,revision_id,role,manifest_json,manifest_digest,content_state,created_at_ms
  ) VALUES ('generated','capability','generated-revision','TASK_METHOD',?,?,'AVAILABLE',?)`,
    JSON.stringify({
      specification: {
        workflow: [
          { nodeId: 1, kind: 'read_evidence' },
          { nodeId: 2, kind: 'compute' },
          { nodeId: 3, kind: 'compute' },
        ],
      },
    }),
    'c'.repeat(64),
    now,
  );
  db.transaction(() => {
    db.run(`INSERT INTO ev_training_permits VALUES ('permit','learning','generated-revision',?,'TRAIN','execution',0,?)`, 'b'.repeat(64), now);
    db.run(
      `UPDATE ac_executions SET purpose = 'TRAIN',origin_kind = 'EV_TRAINING',method_kind = 'LEARNED',
      capability_revision_id = 'generated-revision',training_permit_id = 'permit',updated_at_ms = ? WHERE execution_id = 'execution'`,
      now,
    );
  });
  db.run(
    `INSERT INTO ac_execution_steps (execution_id,node_id,attempt_no,state,created_at_ms,updated_at_ms)
    VALUES ('execution',2,1,'FAILED',?,?),('execution',3,1,'FAILED',?,?)`,
    now,
    now,
    now,
    now,
  );
  db.run(
    `INSERT INTO ev_training_artifacts VALUES ('artifact','learning','execution',2,1,?,NULL,'SYNTHETIC_FAILURE',?,?)`,
    'c'.repeat(64),
    JSON.stringify({ kind: 'COMPUTE', elapsedMs: 171.25 }),
    now,
  );
  db.run(
    `INSERT INTO uc_behavior_approvals (
    approval_id,command_id,user_id,candidate_id,evaluation_id,payload_digest,expected_revisions_json,previous_ref_json,approved_at_ms
  ) VALUES ('approval','command','user-1','candidate-0','evaluation-0',?,'{}','{}',?)`,
    'a'.repeat(64),
    now,
  );
  db.run(
    `INSERT INTO uc_behavior_activation_authorizations (
    authorization_id,kind,approval_id,candidate_id,evaluation_id,payload_digest,owner_watermarks_json,created_at_ms
  ) VALUES ('authorization','USER_APPROVAL','approval','candidate-0','evaluation-0',?,'{}',?)`,
    'a'.repeat(64),
    now,
  );
  return db;
}

describe('P6-05 migration 0058', () => {
  it.each([false, true])('preserves existing authorizations and known/unknown quota facts (unknown tokens: %s)', (unknownTokens) => {
    const db = legacyAutonomyCosts();
    if (unknownTokens) db.run(`UPDATE ev_model_attempts SET input_tokens = NULL WHERE attempt_id = 'attempt-0'`);
    const authorization = db.get<Record<string, unknown>>('SELECT * FROM uc_behavior_activation_authorizations');
    expect(runMigrations(db, defaultMigrationsDir)).toEqual([58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75]);
    expect(db.get(`SELECT compute_elapsed_ms,reserved_compute_ms FROM ac_execution_steps WHERE node_id = 2`)).toEqual({
      compute_elapsed_ms: 171.25,
      reserved_compute_ms: 172,
    });
    expect(db.get(`SELECT compute_elapsed_ms,reserved_compute_ms FROM ac_execution_steps WHERE node_id = 3`)).toEqual({
      compute_elapsed_ms: null,
      reserved_compute_ms: 10000,
    });
    expect(db.get('SELECT budget_tokens,budget_compute_ms FROM ev_programme')).toEqual({ budget_tokens: unknownTokens ? null : 261, budget_compute_ms: 10172 });
    expect(db.get('SELECT * FROM uc_behavior_activation_authorizations')).toEqual({
      ...authorization,
      autonomy_revision: null,
      autonomy_envelope_digest: null,
    });
    expect(db.get('SELECT problem_class FROM cg_problem_threads')).toEqual({ problem_class: 'GENERAL' });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(db.get(`SELECT name FROM sqlite_temp_schema WHERE name = 'p6_legacy_computation'`)).toBeUndefined();
    expect(() => db.run(`UPDATE uc_behavior_activation_authorizations SET kind = 'AUTONOMY_ENVELOPE_DERIVATION'`)).toThrow();
  });

  it('rolls back cost facts, authorization rebuild and readiness fields on publication failure', () => {
    const db = legacyAutonomyCosts(),
      before = snapshot(db),
      authorization = db.get('SELECT * FROM uc_behavior_activation_authorizations');
    db.exec(`CREATE TEMP TRIGGER reject_58 BEFORE UPDATE OF schema_version ON sl_schema_metadata
      WHEN NEW.schema_version = 58 BEGIN SELECT RAISE(ABORT,'synthetic schema 58 failure'); END`);
    expect(() => runMigrations(db, defaultMigrationsDir)).toThrow('synthetic schema 58 failure');
    expect(snapshot(db)).toEqual(before);
    expect(db.get('SELECT * FROM uc_behavior_activation_authorizations')).toEqual(authorization);
    expect(db.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 57 });
    expect(db.all<{ name: string }>('PRAGMA table_info(ac_execution_steps)').some((row) => row.name === 'reserved_compute_ms')).toBe(false);
    expect(db.get(`SELECT name FROM sqlite_schema WHERE name = 'cg_triggers_readiness_generation'`)).toBeUndefined();
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});

describe('P6-06 migration 0059', () => {
  const tables = [
    'ev_candidates',
    'ev_evaluations',
    'ev_learning_attempts',
    'ev_capability_bodies',
    'ev_training_permits',
    'ev_work',
    'ev_model_attempts',
    'ac_executions',
    'ac_execution_steps',
    'uc_behavior_activation_authorizations',
  ];
  it('preserves all historical owners and fees and seeds only the separate baseline learner slot', () => {
    const db = legacyAutonomyCosts(58),
      before = Object.fromEntries(tables.map((table) => [table, db.all<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY 1`)]));
    db.run("INSERT INTO ev_policy_state (programme_id,slot_kind,slot_id,updated_at_ms) VALUES ('programme-1','BEHAVIOR_POLICY','default',1)");
    const policy = db.get("SELECT * FROM ev_policy_state WHERE slot_kind = 'BEHAVIOR_POLICY'");
    expect(runMigrations(db, defaultMigrationsDir)).toEqual([59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75]);
    for (const [table, rows] of Object.entries(before)) expect(db.all(`SELECT ${Object.keys(rows[0]!).join(',')} FROM ${table} ORDER BY 1`)).toEqual(rows);
    expect(db.get("SELECT * FROM ev_policy_state WHERE slot_kind = 'BEHAVIOR_POLICY'")).toEqual(policy);
    expect(db.get("SELECT state,revision,active_candidate_id,active_authorization_id FROM ev_policy_state WHERE slot_kind = 'LEARNING_METHOD'")).toEqual({
      state: 'BASELINE',
      revision: 0,
      active_candidate_id: null,
      active_authorization_id: null,
    });
    expect(db.all('SELECT DISTINCT execution_role FROM ev_evaluations')).toEqual([{ execution_role: 'LEAF' }]);
    expect(db.get('SELECT output_role,orchestrator_evaluation_id,method_ref_json FROM ev_learning_attempts')).toEqual({
      output_role: 'TASK_METHOD',
      orchestrator_evaluation_id: null,
      method_ref_json: null,
    });
    expect(db.get('SELECT permit_kind,parent_execution_id,input_json FROM ev_training_permits')).toEqual({
      permit_kind: 'CANDIDATE',
      parent_execution_id: null,
      input_json: null,
    });
    expect(() => db.run("UPDATE ev_learning_attempts SET output_role = 'LEARNING_METHOD'")).toThrow('LEARNING_COMPARISON_IDENTITY_IMMUTABLE');
    expect(() => db.run("UPDATE ev_evaluations SET execution_role = 'ORCHESTRATOR' WHERE evaluation_id = 'evaluation-0'")).toThrow();
    expect(db.all("SELECT name FROM sqlite_schema WHERE name LIKE '%v58'")).toEqual([]);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
  it('rolls back all rebuilt identities, indexes, triggers and learner defaults when publication fails', () => {
    const db = legacyAutonomyCosts(58),
      before = snapshot(db),
      bodies = db.all('SELECT * FROM ev_capability_bodies'),
      schema = db.all('SELECT name,type,sql FROM sqlite_schema ORDER BY name');
    db.exec(
      `CREATE TEMP TRIGGER reject_59 BEFORE UPDATE OF schema_version ON sl_schema_metadata
        WHEN NEW.schema_version = 59 BEGIN SELECT RAISE(ABORT,'synthetic schema 59 failure'); END`,
    );
    expect(() => runMigrations(db, defaultMigrationsDir)).toThrow('synthetic schema 59 failure');
    expect(snapshot(db)).toEqual(before);
    expect(db.all('SELECT * FROM ev_capability_bodies')).toEqual(bodies);
    expect(db.all('SELECT name,type,sql FROM sqlite_schema ORDER BY name')).toEqual(schema);
    expect(db.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 58 });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
