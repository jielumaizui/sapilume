import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

function beforeMigration() {
  const directory = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir)
    .filter((entry) => /^\d{4}_.+\.sql$/u.test(entry) && Number(entry.slice(0, 4)) <= 56)
    .sort())
    copyFileSync(join(defaultMigrationsDir, name), join(directory, name));
  const database = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(database, directory)).toHaveLength(56);
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
  database.run(`INSERT INTO ct_context_packs (
    pack_id, pack_identity, request_identity, run_id, exposure_id, agent_registration_id,
    connector_installation_id, agent_session_generation, native_session_id, native_turn_id,
    context_permission_generation, deletion_generation_observed, cognition_watermark,
    renderer_version, rendered_content, truncated, evaluated_at_ms, created_at_ms, expires_at_ms, legacy,
    evidence_answer_state, evidence_answer_reason_code
  ) VALUES ('pack-old', 'identity-old', 'request-old', 'run-old', 'exposure-old', 'agent-1',
    'installation-old', 1, 'session-old', 'turn-old', 0, 0, 0, 'old-renderer', 'Original historical body.', 0, 1, 1, 1000, 1,
    'EVIDENCE_LIST_ONLY', 'NO_EVIDENCE')`);
  for (const [index, state] of ['PENDING', 'DEFERRED', 'ANALYSIS_PENDING', 'COMPLETED'].entries()) {
    database.run(
      `INSERT INTO cg_judgment_review_opportunities (
        opportunity_id, identity_digest, target_kind, outcome_owner, outcome_ref,
        trigger_owner, trigger_ref, trigger_generation, review_kind, restore_epoch,
        applicability_digest, policy_version, state, generation, not_before_ms,
        expires_at_ms, next_eligible_at_ms, presentation_ref, answer_evidence_span_id,
        claim_token, lease_until_ms, model_attempt_state, model_attempt_json,
        model_settled_at_ms, created_at_ms, updated_at_ms
      ) VALUES (?, ?, 'OUTCOME_REF', 'SOURCE_EVIDENCE', ?, 'SOURCE_EVIDENCE', 'trigger', 1,
        'TASK_OUTCOME', 0, ?, 1, ?, 1, 1, 1000, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`,
      `review-${index}`,
      String(index).repeat(64),
      `outcome-${index}`,
      'a'.repeat(64),
      state,
      state === 'DEFERRED' ? 100 : null,
      ['ANALYSIS_PENDING', 'COMPLETED'].includes(state) ? `presentation-${index}` : null,
      ['ANALYSIS_PENDING', 'COMPLETED'].includes(state) ? `answer-${index}` : null,
      state === 'ANALYSIS_PENDING' ? 'claim-original' : null,
      state === 'ANALYSIS_PENDING' ? 100 : null,
      state === 'ANALYSIS_PENDING' ? 'SENT_UNKNOWN' : null,
      state === 'ANALYSIS_PENDING' ? '{"attemptId":"historical-call","inputTokens":100}' : null,
      state === 'ANALYSIS_PENDING' ? 2 : null,
    );
  }
  database.run(
    `INSERT INTO cg_judgment_review_findings VALUES ('finding-original', 'review-3', 'answer-3', ?, NULL, 2)`,
    JSON.stringify([{ kind: 'OUTCOME_ONLY', target: { kind: 'OUTCOME_REF', owner: 'SOURCE_EVIDENCE', ref: 'outcome-3' } }]),
  );
  database.run(`INSERT INTO ct_p5_review_render_receipts VALUES ('presentation-3', 'review-3', 'WORKSHOP', 1, 2)`);
  return database;
}

it('preserves completed findings and accepted analysis, while invalidating only unanswered old questions', () => {
  const database = beforeMigration();
  const analysis = database.get(`SELECT * FROM cg_judgment_review_opportunities WHERE opportunity_id = 'review-2'`);
  const finding = database.get(`SELECT * FROM cg_judgment_review_findings`);
  const contextPack = database.get<Record<string, unknown>>(`SELECT * FROM ct_context_packs WHERE pack_id = 'pack-old'`);
  expect(runMigrations(database, defaultMigrationsDir)).toEqual([57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75]);
  expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 75 });
  expect(
    database.all(`SELECT state, reason, generation, next_eligible_at_ms FROM cg_judgment_review_opportunities
    WHERE opportunity_id IN ('review-0', 'review-1') ORDER BY opportunity_id`),
  ).toEqual([
    { state: 'INVALIDATED', reason: 'REVIEW_QUESTION_POLICY_CHANGED', generation: 2, next_eligible_at_ms: null },
    { state: 'INVALIDATED', reason: 'REVIEW_QUESTION_POLICY_CHANGED', generation: 2, next_eligible_at_ms: null },
  ]);
  expect(database.get(`SELECT * FROM cg_judgment_review_opportunities WHERE opportunity_id = 'review-2'`)).toMatchObject(analysis!);
  expect(database.get(`SELECT * FROM cg_judgment_review_findings`)).toEqual(finding);
  expect(database.get(`SELECT * FROM ct_context_packs WHERE pack_id = 'pack-old'`)).toEqual({ ...contextPack, evidence_input_permissions_json: null });
  expect(database.get(`SELECT opportunity_id FROM ct_p5_review_render_receipts WHERE presentation_ref = 'presentation-3'`)).toEqual({
    opportunity_id: 'review-3',
  });
  expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  expect(database.get(`SELECT name FROM sqlite_schema WHERE name = 'cg_review_task_once'`)).toBeDefined();
});

it('rolls the rebuilt owners, query-call constraint and old question states back together on publication failure', () => {
  const database = beforeMigration();
  const rows = database.all('SELECT * FROM cg_judgment_review_opportunities ORDER BY opportunity_id');
  const contextPacks = database.all('SELECT * FROM ct_context_packs');
  database.exec(`CREATE TEMP TRIGGER fail_publish_57 BEFORE UPDATE OF schema_version ON sl_schema_metadata
    WHEN NEW.schema_version = 57 BEGIN SELECT RAISE(ABORT, 'synthetic schema 57 failure'); END`);
  expect(() => runMigrations(database, defaultMigrationsDir)).toThrow('synthetic schema 57 failure');
  expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 56 });
  expect(database.all('SELECT * FROM cg_judgment_review_opportunities ORDER BY opportunity_id')).toEqual(rows);
  expect(database.all('SELECT * FROM ct_context_packs')).toEqual(contextPacks);
  expect(database.get(`SELECT name FROM sqlite_schema WHERE name = 'cg_review_task_once'`)).toBeUndefined();
  expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
});
