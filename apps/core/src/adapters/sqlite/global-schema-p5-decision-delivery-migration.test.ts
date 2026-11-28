import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { BASELINE_BEHAVIOR_BUNDLE, behaviorPolicyDigest, decisionSupportDelivery, nextBehaviorPolicyBundle } from '../../modules/evolution/behavior-policy.js';
import { EvolutionConfiguration } from '../../modules/evolution/evolution-configuration.js';
import { BEHAVIOR_POLICY_SLOT } from '../../modules/evolution/evolution-slot.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';
import { SqliteBehaviorApprovalRepository } from './behavior-approval-repository.js';
import { SqliteConfigurationRepository } from './configuration-repository.js';
import { SqliteEvolutionRepository } from './evolution-repository.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

it('adds the real P5 target without rewriting a live V1 candidate, evaluation, approval, pointer, or observation', () => {
  const directory = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir)
    .filter((entry) => /^\d{4}_.+\.sql$/u.test(entry) && Number(entry.slice(0, 4)) <= 49)
    .sort())
    copyFileSync(join(defaultMigrationsDir, name), join(directory, name));
  const database = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(database, directory)).toHaveLength(49);
  database.run("INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)");
  database.run("INSERT INTO ev_programme (user_id, programme_id, created_at_ms, updated_at_ms) VALUES ('user-1', 'programme-1', 1, 1)");
  const bundleJson = JSON.stringify(BASELINE_BEHAVIOR_BUNDLE);
  database.run(
    `INSERT INTO ev_candidates (candidate_id, programme_id, target, bundle_json, payload_digest,
      training_evaluation_id, prediction_json, rationale_code, binding_json, producer_version, created_at_ms, proposal_expires_at_ms)
     VALUES ('candidate-1', 'programme-1', 'CONTEXT_SELECTION_V1', ?, ?, 'evaluation-1', '{}', 'old', '{}', 'V1', 1, 9999999999999)`,
    bundleJson,
    behaviorPolicyDigest(BASELINE_BEHAVIOR_BUNDLE),
  );
  database.run(
    `INSERT INTO ev_evaluations (evaluation_id, programme_id, mode, intent, target, candidate_id, state, metric_version,
      valid_until_ms, restore_epoch, activation_precondition_json, execution_binding_json, input_validity_json, created_at_ms, updated_at_ms)
     VALUES ('evaluation-1', 'programme-1', 'OFFLINE', 'NEW_CANDIDATE', 'CONTEXT_SELECTION_V1', 'candidate-1', 'PASS', 'V1',
       9999999999999, 0, '{}', '{}', '{}', 1, 1)`,
  );
  database.run(
    `INSERT INTO uc_behavior_approvals (approval_id, command_id, user_id, candidate_id, evaluation_id, payload_digest,
      expected_revisions_json, previous_ref_json, approved_at_ms)
     VALUES ('approval-1', 'command-1', 'user-1', 'candidate-1', 'evaluation-1', ?, '{}', '{}', 1)`,
    behaviorPolicyDigest(BASELINE_BEHAVIOR_BUNDLE),
  );
  database.run(
    `INSERT INTO ev_policy_state (programme_id, state, active_candidate_id, active_evaluation_id, active_approval_id, updated_at_ms)
     VALUES ('programme-1', 'ACTIVE', 'candidate-1', 'evaluation-1', 'approval-1', 1)`,
  );
  database.run(
    `INSERT INTO ev_observations (observation_id, evaluation_id, candidate_id, kind, state, started_at_ms, ends_at_ms)
     VALUES ('observation-1', 'evaluation-1', 'candidate-1', 'ACTIVE', 'OBSERVING', 1, 100)`,
  );
  const before = {
    candidate: database.get('SELECT * FROM ev_candidates'),
    evaluation: database.get('SELECT * FROM ev_evaluations'),
    approval: database.get('SELECT * FROM uc_behavior_approvals'),
    observation: database.get('SELECT * FROM ev_observations'),
  };
  expect(runMigrations(database, defaultMigrationsDir)).toEqual([
    50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
  ]);
  expect(database.get(`SELECT ${Object.keys(before.candidate!).join(',')} FROM ev_candidates`)).toEqual(before.candidate);
  expect(database.get('SELECT learning_attempt_id FROM ev_candidates')).toEqual({ learning_attempt_id: null });
  expect(database.get(`SELECT ${Object.keys(before.evaluation!).join(',')} FROM ev_evaluations`)).toEqual(before.evaluation);
  expect(database.get('SELECT retention_class FROM ev_evaluations')).toEqual({ retention_class: 'MATERIALIZED' });
  expect(database.get('SELECT * FROM uc_behavior_approvals')).toEqual(before.approval);
  expect(database.get('SELECT * FROM ev_observations')).toEqual(before.observation);
  expect(database.get('SELECT active_candidate_id, active_evaluation_id, active_approval_id, active_authorization_id FROM ev_policy_state')).toEqual({
    active_candidate_id: 'candidate-1',
    active_evaluation_id: 'evaluation-1',
    active_approval_id: 'approval-1',
    active_authorization_id: null,
  });
  expect(database.get('SELECT COUNT(*) AS count FROM uc_behavior_activation_authorizations')).toEqual({ count: 0 });
  const configuration = new EvolutionConfiguration(new SqliteConfigurationRepository(database));
  configuration.configure({ mode: 'BOUNDED_AUTO', remoteAttemptBudget: 0 });
  const repository = new SqliteEvolutionRepository(database, configuration);
  const active = repository.activeBehaviorPolicy('user-1', 100);
  expect(active?.payloadDigest).toBe(behaviorPolicyDigest(BASELINE_BEHAVIOR_BUNDLE));
  expect(decisionSupportDelivery(active!.bundle)).toEqual({ state: 'DISABLED_NO_USER_ENABLEMENT' });

  const v2 = {
    ...nextBehaviorPolicyBundle(BASELINE_BEHAVIOR_BUNDLE),
    decisionSupportDelivery: { state: 'ENABLED' as const, cadence: 'QUIET' as const, expressionDepth: 'COMPACT' as const },
  };
  const v2Bytes = JSON.stringify(v2);
  const v2Digest = behaviorPolicyDigest(v2);
  database.run(
    `INSERT INTO ev_candidates (candidate_id, programme_id, parent_candidate_id, target, bundle_json, payload_digest,
      training_evaluation_id, prediction_json, rationale_code, binding_json, producer_version, created_at_ms, proposal_expires_at_ms)
     VALUES ('candidate-2', 'programme-1', 'candidate-1', 'DECISION_SUPPORT_DELIVERY_V1', ?, ?,
       'evaluation-2', '{}', 'decision delivery', '{}', 'P5-07', 101, 9999999999999)`,
    v2Bytes,
    v2Digest,
  );
  database.run(
    `INSERT INTO ev_evaluations (evaluation_id, programme_id, mode, intent, target, candidate_id, baseline_candidate_id,
      state, metric_version, valid_until_ms, restore_epoch, activation_precondition_json, execution_binding_json,
      input_validity_json, created_at_ms, updated_at_ms)
     VALUES ('evaluation-2', 'programme-1', 'OFFLINE', 'NEW_CANDIDATE', 'DECISION_SUPPORT_DELIVERY_V1', 'candidate-2', 'candidate-1',
       'PASS', 'P5-07', 9999999999999, 0, '{}', '{}', '{}', 101, 101)`,
  );
  const approval = {
    approvalId: 'approval-2',
    commandId: 'command-2',
    userId: 'user-1',
    candidateId: 'candidate-2',
    evaluationId: 'evaluation-2',
    payloadDigest: v2Digest,
    expectedRevisionsJson: '{}',
    previousRefJson: '{}',
    approvedAtMs: 101,
  };
  const approvals = new SqliteBehaviorApprovalRepository(database);
  approvals.insert(approval);
  approvals.authorizeManual(approval, 'authorization-2');
  expect(
    repository.activatePolicy({
      slot: BEHAVIOR_POLICY_SLOT,
      programmeId: 'programme-1',
      expectedPolicyRevision: 0,
      candidateId: 'candidate-2',
      evaluationId: 'evaluation-2',
      contextQaEvaluationId: null,
      approvalId: approval.approvalId,
      authorizationId: 'authorization-2',
      nowMs: 101,
    }),
  ).toBe(1);
  expect(repository.policyState('programme-1', BEHAVIOR_POLICY_SLOT)).toMatchObject({
    activeCandidateId: 'candidate-2',
    previousCandidateId: 'candidate-1',
    previousApprovalId: 'approval-1',
    previousAuthorizationId: null,
  });
  expect(decisionSupportDelivery(repository.activeBehaviorPolicy('user-1', 102)!.bundle)).toEqual(v2.decisionSupportDelivery);
  database.run("UPDATE uc_behavior_activation_authorizations SET approval_id = 'approval-1' WHERE authorization_id = 'authorization-2'");
  expect(() => repository.activeBehaviorPolicy('user-1', 102)).toThrow('EVOLUTION_ACTIVE_AUTHORIZATION_CORRUPT');
  database.run("UPDATE uc_behavior_activation_authorizations SET approval_id = 'approval-2' WHERE authorization_id = 'authorization-2'");
  database.run(
    'UPDATE uc_behavior_activation_authorizations SET payload_digest = ? WHERE authorization_id = ?',
    behaviorPolicyDigest(BASELINE_BEHAVIOR_BUNDLE),
    'authorization-2',
  );
  expect(() => repository.activeBehaviorPolicy('user-1', 102)).toThrow('EVOLUTION_ACTIVE_AUTHORIZATION_CORRUPT');
  database.run('UPDATE uc_behavior_activation_authorizations SET payload_digest = ? WHERE authorization_id = ?', v2Digest, 'authorization-2');
  database.run("UPDATE uc_behavior_approvals SET payload_digest = 'wrong' WHERE approval_id = 'approval-2'");
  expect(() => repository.activeBehaviorPolicy('user-1', 102)).toThrow('EVOLUTION_ACTIVE_AUTHORIZATION_CORRUPT');
  database.run('UPDATE uc_behavior_approvals SET payload_digest = ? WHERE approval_id = ?', v2Digest, 'approval-2');
  database.run("UPDATE ev_candidates SET bundle_json = ? WHERE candidate_id = 'candidate-2'", JSON.stringify({ ...v2, schemaVersion: 3 }));
  expect(() => repository.activeBehaviorPolicy('user-1', 102)).toThrow();
  database.run("UPDATE ev_candidates SET bundle_json = ? WHERE candidate_id = 'candidate-2'", v2Bytes);
  let rollbackPolicyResult1: ReturnType<typeof repository.rollbackPolicy> | undefined;
  expect(() => {
    rollbackPolicyResult1 = repository.rollbackPolicy({
      slot: BEHAVIOR_POLICY_SLOT,
      programmeId: 'programme-1',
      expectedEvaluationId: 'evaluation-2',
      previous: { candidateId: 'candidate-1', evaluationId: 'evaluation-1', approvalId: 'approval-1', authorizationId: null },
      reasonCode: 'EXPLICIT_HARM',
      nowMs: 103,
    });
  }).not.toThrow();
  expect(rollbackPolicyResult1).toBe('PREVIOUS');
  expect(decisionSupportDelivery(repository.activeBehaviorPolicy('user-1', 104)!.bundle)).toEqual({ state: 'DISABLED_NO_USER_ENABLEMENT' });
  database.run("UPDATE uc_behavior_approvals SET payload_digest = 'wrong' WHERE approval_id = 'approval-1'");
  expect(() => repository.activeBehaviorPolicy('user-1', 104)).toThrow('EVOLUTION_ACTIVE_AUTHORIZATION_CORRUPT');
  database.run('UPDATE uc_behavior_approvals SET payload_digest = ? WHERE approval_id = ?', behaviorPolicyDigest(BASELINE_BEHAVIOR_BUNDLE), 'approval-1');
  expect(database.get('SELECT * FROM ev_observations WHERE observation_id = ?', 'observation-1')).toEqual(before.observation);
  expect(database.get('SELECT COUNT(*) AS count FROM ev_observations')).toEqual({ count: 2 });
  expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
});
