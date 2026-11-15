import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AutonomyPolicy } from '../../modules/user-control/autonomy-policy.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';
import { SqliteConfigurationRepository } from './configuration-repository.js';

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

function version54(legacyValue: '0' | '1' | '2') {
  const directory = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir).filter((entry) => /^\d{4}_.+\.sql$/u.test(entry) && Number(entry.slice(0, 4)) <= 54))
    copyFileSync(join(defaultMigrationsDir, name), join(directory, name));
  const db = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(db, directory).at(-1)).toBe(54);
  db.run("INSERT INTO uc_users VALUES ('user', 'en', 'done', 1, 1)");
  db.run("INSERT INTO ev_programme (user_id, programme_id, created_at_ms, updated_at_ms) VALUES ('user', 'programme', 1, 1)");
  db.run("INSERT INTO app_configuration_values VALUES ('evolution.enabled', ?, 4, 7)", legacyValue);
  for (const [index, target] of targets.entries()) {
    db.run(
      `INSERT INTO ev_candidates (candidate_id, programme_id, target, bundle_json, payload_digest, training_evaluation_id,
      prediction_json, rationale_code, binding_json, producer_version, created_at_ms, proposal_expires_at_ms)
      VALUES (?, 'programme', ?, '{}', ?, ?, '{}', 'legacy', '{}', 'V1', 1, 1000)`,
      `candidate-${index}`,
      target,
      'a'.repeat(64),
      `evaluation-${index}`,
    );
    db.run(
      `INSERT INTO ev_evaluations (evaluation_id, programme_id, mode, intent, target, candidate_id, state, metric_version,
      valid_until_ms, restore_epoch, activation_precondition_json, execution_binding_json, input_validity_json, created_at_ms, updated_at_ms)
      VALUES (?, 'programme', 'OFFLINE', 'NEW_CANDIDATE', ?, ?, 'PASS', 'V1', 1000, 0, '{}', '{}', '{}', 1, 1)`,
      `evaluation-${index}`,
      target,
      `candidate-${index}`,
    );
  }
  db.run(`INSERT INTO ev_policy_state (programme_id, revision, state, active_candidate_id, active_evaluation_id,
    active_approval_id, active_authorization_id, previous_candidate_id, previous_evaluation_id, previous_approval_id,
    previous_authorization_id, updated_at_ms) VALUES ('programme', 9, 'ACTIVE', 'candidate-0', 'evaluation-0',
    'approval-current', 'authorization-current', 'candidate-1', 'evaluation-1', 'approval-previous', 'authorization-previous', 12)`);
  return db;
}

describe('P6 capability slots and preserved legacy choice', () => {
  it.each(['0', '1'] as const)('preserves all old targets and activation pins with legacy choice %s', (value) => {
    const db = version54(value);
    const beforeCandidates = db.all('SELECT * FROM ev_candidates ORDER BY candidate_id');
    const beforeEvaluations = db.all<Record<string, unknown>>('SELECT * FROM ev_evaluations ORDER BY evaluation_id');
    const oldPolicy = db.get<Record<string, unknown>>('SELECT * FROM ev_policy_state');
    expect(runMigrations(db, defaultMigrationsDir).at(-1)).toBe(72);
    expect(db.all('SELECT * FROM ev_candidates ORDER BY candidate_id')).toEqual(beforeCandidates);
    expect(db.all<Record<string, unknown>>('SELECT * FROM ev_evaluations ORDER BY evaluation_id')).toEqual(
      beforeEvaluations.map((row) => ({ ...row, retention_class: 'MATERIALIZED', execution_role: 'LEAF' })),
    );
    expect(db.get("SELECT * FROM ev_policy_state WHERE slot_kind = 'BEHAVIOR_POLICY'")).toEqual({
      ...oldPolicy,
      slot_kind: 'BEHAVIOR_POLICY',
      slot_id: 'default',
    });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(new AutonomyPolicy(new SqliteConfigurationRepository(db)).readEffective()).toEqual({
      mode: value === '1' ? 'BOUNDED_AUTO' : 'ARRANGE_ONLY',
      revision: 4,
      canLearn: value === '1',
      canUseValidated: value === '1',
      envelope: null,
    });
    expect(db.get("SELECT 1 FROM app_configuration_values WHERE key = 'evolution.enabled'")).toBeUndefined();
    expect(() =>
      db.run("INSERT INTO ev_policy_state (programme_id, slot_kind, slot_id, updated_at_ms) VALUES ('programme', 'BEHAVIOR_POLICY', 'other', 1)"),
    ).toThrow();
    db.run("INSERT INTO ev_policy_state (programme_id, slot_kind, slot_id, updated_at_ms) VALUES ('programme', 'TASK_CAPABILITY', 'capability', 1)");
    expect(db.get('SELECT count(*) AS count FROM ev_policy_state')).toEqual({ count: 3 });
    expect(db.get("SELECT state,active_candidate_id,active_evaluation_id FROM ev_policy_state WHERE slot_kind = 'LEARNING_METHOD'")).toEqual({
      state: 'BASELINE',
      active_candidate_id: null,
      active_evaluation_id: null,
    });
  });

  it('rolls back choice migration and slots together when metadata publication fails', () => {
    const db = version54('1');
    db.exec(`CREATE TRIGGER reject_p6_publication BEFORE UPDATE ON sl_schema_metadata
      WHEN NEW.schema_version = 55 BEGIN SELECT RAISE(ABORT, 'publication rejected'); END`);
    expect(() => runMigrations(db, defaultMigrationsDir)).toThrow('publication rejected');
    expect(db.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 54 });
    expect(db.get("SELECT value_json FROM app_configuration_values WHERE key = 'evolution.enabled'")).toEqual({ value_json: '1' });
    expect(db.get("SELECT 1 FROM app_configuration_values WHERE key = 'uc.autonomy.policy'")).toBeUndefined();
    expect(db.get('SELECT revision FROM ev_policy_state')).toEqual({ revision: 9 });
    expect(db.all<{ name: string }>('PRAGMA table_info(ev_policy_state)').some(({ name }) => name === 'slot_kind')).toBe(false);
  });

  it('rejects an invalid legacy choice without silently enabling learning or rebuilding slots', () => {
    const db = version54('2');
    expect(() => runMigrations(db, defaultMigrationsDir)).toThrow();
    expect(db.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 54 });
    expect(db.get("SELECT value_json FROM app_configuration_values WHERE key = 'evolution.enabled'")).toEqual({ value_json: '2' });
    expect(db.get('SELECT active_candidate_id FROM ev_policy_state')).toEqual({ active_candidate_id: 'candidate-0' });
  });
});
