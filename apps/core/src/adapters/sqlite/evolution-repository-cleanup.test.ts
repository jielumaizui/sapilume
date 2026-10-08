import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { EvolutionConfiguration } from '../../modules/evolution/evolution-configuration.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';
import { SqliteConfigurationRepository } from './configuration-repository.js';
import { SqliteBehaviorApprovalRepository } from './behavior-approval-repository.js';
import { SqliteEvolutionRepository } from './evolution-repository.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

it('allows explicit cleanup below capacity while keeping active evaluations', () => {
  const database = harness.databaseAt(`${harness.temporaryDirectory()}/sapilume.db`);
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users (user_id, locale, onboarding_step, created_at_ms, updated_at_ms)
                VALUES ('user', 'en', 'done', 1, 1)`);
  const repository = new SqliteEvolutionRepository(database, new EvolutionConfiguration(new SqliteConfigurationRepository(database)));
  const programmeId = randomUUID();
  repository.createProgramme('user', programmeId, 1);
  expect(repository.reclaimEvaluationHistoryQuantum(100, true)).toBe('SPACE');
  const terminalId = randomUUID();
  const activeId = randomUUID();
  for (const [evaluationId, nowMs] of [
    [terminalId, 2],
    [activeId, 3],
  ] as const) {
    repository.freezeContextEvaluation({
      evaluationId,
      programmeId,
      nowMs,
      validUntilMs: 1_000_000,
      restoreEpoch: 0,
      analysisDay: '2026-09-16',
      baseline: { candidateId: null, evaluationId: null, budgetPercent: 100, policyRevision: 0 },
      units: [],
      dependencies: evaluationId === terminalId ? [{ owner: 'SE', refKind: 'SOURCE', refId: 'removed-source', refGeneration: '1' }] : [],
    });
    if (evaluationId === terminalId)
      repository.invalidateDependencies({ owner: 'SE', refKind: 'SOURCE', refId: 'removed-source', reasonCode: 'DEPENDENCY_DELETED', nowMs: 4 });
  }
  expect(repository.reclaimEvaluationHistoryQuantum(100)).toBe('SPACE');
  expect(repository.reclaimEvaluationHistoryQuantum(100, true)).toBe('SPACE');
  expect(database.get('SELECT COUNT(*) AS count FROM ev_evaluations')).toEqual({ count: 1 });
  expect(database.get('SELECT evaluation_id AS evaluationId FROM ev_evaluations')).toEqual({ evaluationId: activeId });
});

it('scrubs 10,000 historical unit refs in exact 100-item deletion quanta', () => {
  const database = harness.databaseAt(`${harness.temporaryDirectory()}/sapilume.db`);
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users (user_id, locale, onboarding_step, created_at_ms, updated_at_ms)
                VALUES ('user', 'en', 'done', 1, 1)`);
  const settings = new EvolutionConfiguration(new SqliteConfigurationRepository(database));
  const repository = new SqliteEvolutionRepository(database, settings);
  const programmeId = randomUUID();
  const sourceId = randomUUID();
  repository.createProgramme('user', programmeId, 1);
  const units = Array.from({ length: 100 }, (_, index) => ({
    unitId: `unit-${index}`,
    groupId: `group-${Math.floor(index / 4)}`,
    split: index < 80 ? ('TRAINING' as const) : ('VERIFICATION' as const),
    feedbackRefs: [{ sourceRef: `feedback-${index}`, sourceVersion: '1' }],
    runIds: [`run-${index}`],
  }));
  let finalEvaluationId = '';
  repository.transact(() => {
    for (let index = 0; index < 100; index += 1) {
      finalEvaluationId = randomUUID();
      repository.freezeContextEvaluation({
        evaluationId: finalEvaluationId,
        programmeId,
        nowMs: index + 2,
        validUntilMs: 1_000_000,
        restoreEpoch: 0,
        analysisDay: '2026-09-16',
        baseline: { candidateId: null, evaluationId: null, budgetPercent: 100, policyRevision: 0 },
        units,
        dependencies: [
          { owner: 'SE', refKind: 'SOURCE', refId: sourceId, refGeneration: '1' },
          { owner: 'AR', refKind: 'RUN', refId: `run-${index}`, refGeneration: '1' },
        ],
      });
      if (index < 99) {
        repository.invalidateDependencies({
          owner: 'SE',
          refKind: 'SOURCE',
          refId: sourceId,
          reasonCode: 'HISTORICAL_INPUT_CHANGED',
          nowMs: index + 2,
        });
        expect(database.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', finalEvaluationId)).toEqual({ state: 'INVALIDATED' });
      }
    }
  });
  expect(repository.trainingContextUnits(finalEvaluationId)).toHaveLength(80);
  expect(repository.trainingContextUnits(finalEvaluationId).every((unit) => unit.split === 'TRAINING')).toBe(true);
  expect(database.get('SELECT COUNT(*) AS count FROM ev_evaluation_units')).toEqual({ count: 10_000 });
  for (let quantum = 1; quantum <= 100; quantum += 1) {
    const beforeRefs = database.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_dependencies')!.count;
    const complete = repository.transact(() => repository.deleteSourceSignals(sourceId, 100));
    expect(complete, `quantum ${quantum}`).toBe(false);
    expect(beforeRefs - database.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_dependencies')!.count).toBe(0);
    expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE invalidation_reason = 'DEPENDENCY_DELETED'`)?.count).toBe(
      quantum * 100,
    );
  }
  expect(repository.transact(() => repository.deleteSourceSignals(sourceId, 100))).toBe(false);
  expect(database.get('SELECT COUNT(*) AS count FROM ev_dependencies')).toEqual({ count: 100 });
  expect(repository.transact(() => repository.deleteSourceSignals(sourceId, 100))).toBe(true);
  expect(database.get('SELECT COUNT(*) AS count FROM ev_evaluations WHERE state = ?', 'INVALIDATED')).toEqual({ count: 100 });
  expect(database.get('SELECT COUNT(*) AS count FROM ev_dependencies WHERE ref_id = ?', sourceId)).toEqual({ count: 0 });
  expect(database.get('SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE refs_json != ?', JSON.stringify({ feedbackRefs: [], runIds: [] }))).toEqual({
    count: 0,
  });
  expect(repository.reclaimEvaluationHistoryQuantum(100)).toBe('PROGRESS');
  expect(database.get('SELECT COUNT(*) AS count FROM ev_evaluation_units')).toEqual({ count: 9_900 });
  expect(repository.reclaimEvaluationHistoryQuantum(100)).toBe('SPACE');
  repository.freezeContextEvaluation({
    evaluationId: randomUUID(),
    programmeId,
    nowMs: 200,
    validUntilMs: 1_000_000,
    restoreEpoch: 0,
    analysisDay: '2026-09-17',
    baseline: { candidateId: null, evaluationId: null, budgetPercent: 100, policyRevision: 0 },
    units: [],
    dependencies: [],
  });
  expect(database.get('SELECT COUNT(*) AS count FROM ev_evaluations')).toEqual({ count: 100 });
  expect(database.get('SELECT COUNT(*) AS count FROM ev_evaluation_units')).toEqual({ count: 9_900 });
});

it('refuses the 101st evaluation when every historical candidate is still pinned by a presented nudge', () => {
  const database = harness.databaseAt(`${harness.temporaryDirectory()}/sapilume.db`);
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users (user_id, locale, onboarding_step, created_at_ms, updated_at_ms)
                VALUES ('user', 'en', 'done', 1, 1)`);
  const repository = new SqliteEvolutionRepository(database, new EvolutionConfiguration(new SqliteConfigurationRepository(database)));
  const programmeId = randomUUID();
  repository.createProgramme('user', programmeId, 1);
  for (let index = 0; index < 100; index += 1) {
    const evaluationId = `evaluation-${index}`;
    const candidateId = `candidate-${index}`;
    database.run(
      `INSERT INTO ev_candidates
       (candidate_id,programme_id,target,bundle_json,payload_digest,training_evaluation_id,
        prediction_json,rationale_code,binding_json,producer_version,created_at_ms,proposal_expires_at_ms)
       VALUES (?,?,'CONTEXT_SELECTION_V1','{}','digest',?,'{}','TEST','{}','v1',?,1000000)`,
      candidateId,
      programmeId,
      evaluationId,
      index + 1,
    );
    database.run(
      `INSERT INTO ev_evaluations
       (evaluation_id,programme_id,mode,intent,target,candidate_id,state,metric_version,
        valid_until_ms,restore_epoch,activation_precondition_json,execution_binding_json,input_validity_json,created_at_ms,updated_at_ms)
       VALUES (?,?,'OFFLINE','NEW_CANDIDATE','CONTEXT_SELECTION_V1',?,'PASS','v1',1000000,0,'{}','{}','{}',?,?)`,
      evaluationId,
      programmeId,
      candidateId,
      index + 1,
      index + 1,
    );
    database.run(
      `INSERT INTO ev_nudge_presentations
       (presentation_id,programme_id,candidate_id,prompt_revision,mode,command_id,presented_at_ms)
       VALUES (?,?,?,1,'NORMAL',?,?)`,
      `presentation-${index}`,
      programmeId,
      candidateId,
      `command-${index}`,
      index + 1,
    );
  }
  expect(repository.reclaimEvaluationHistoryQuantum(100)).toBe('BLOCKED');
  expect(() =>
    repository.freezeContextEvaluation({
      evaluationId: randomUUID(),
      programmeId,
      nowMs: 101,
      validUntilMs: 1_000_000,
      restoreEpoch: 0,
      analysisDay: '2026-09-17',
      baseline: { candidateId: null, evaluationId: null, budgetPercent: 100, policyRevision: 0 },
      units: [],
      dependencies: [],
    }),
  ).toThrow('EVOLUTION_EVALUATION_CAPACITY');
  expect(database.get('SELECT COUNT(*) AS count FROM ev_evaluations')).toEqual({ count: 100 });
  repository.setScanError(programmeId, 'EVOLUTION_EVALUATION_CAPACITY');
  database.run('UPDATE ev_programme SET scan_claim_token = ?, scan_lease_until_ms = ? WHERE programme_id = ?', 'capacity-claim', 1_000, programmeId);
  expect(repository.settleScanClaim(programmeId, 'capacity-claim', 2_000)).toBe(true);
  expect(database.get('SELECT scan_error_code AS errorCode FROM ev_programme WHERE programme_id = ?', programmeId)).toEqual({
    errorCode: 'EVOLUTION_EVALUATION_CAPACITY',
  });
  repository.setScanError(programmeId, null);
  expect(database.get('SELECT scan_error_code AS errorCode FROM ev_programme WHERE programme_id = ?', programmeId)).toEqual({ errorCode: null });
});

it('keeps the original user approval owner bounded at 1,000 exact approvals', () => {
  const database = harness.databaseAt(`${harness.temporaryDirectory()}/sapilume.db`);
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users (user_id, locale, onboarding_step, created_at_ms, updated_at_ms) VALUES ('user','en','done',1,1)`);
  database.run(`INSERT INTO ev_programme (user_id,programme_id,created_at_ms,updated_at_ms) VALUES ('user','programme',1,1)`);
  database.run(
    `INSERT INTO ev_candidates
       (candidate_id,programme_id,target,bundle_json,payload_digest,training_evaluation_id,
        prediction_json,rationale_code,binding_json,producer_version,created_at_ms,proposal_expires_at_ms)
     VALUES ('candidate','programme','CONTEXT_SELECTION_V1','{}','digest','evaluation','{}','TEST','{}','v1',1,1000000)`,
  );
  database.run(
    `INSERT INTO ev_evaluations
       (evaluation_id,programme_id,mode,intent,target,candidate_id,state,metric_version,
        valid_until_ms,restore_epoch,activation_precondition_json,execution_binding_json,input_validity_json,created_at_ms,updated_at_ms)
     VALUES ('evaluation','programme','OFFLINE','NEW_CANDIDATE','CONTEXT_SELECTION_V1','candidate','PASS','v1',1000000,0,'{}','{}','{}',1,1)`,
  );
  const approvals = new SqliteBehaviorApprovalRepository(database);
  const record = (index: number) => ({
    approvalId: `approval-${index}`,
    commandId: `command-${index}`,
    userId: 'user',
    candidateId: 'candidate',
    evaluationId: 'evaluation',
    payloadDigest: 'digest',
    expectedRevisionsJson: '{}',
    previousRefJson: '{}',
    approvedAtMs: index,
  });
  for (let index = 0; index < 1_000; index += 1) approvals.insert(record(index));
  expect(() => approvals.insert(record(1_000))).toThrow('BEHAVIOR_APPROVAL_CAPACITY');
  expect(database.get('SELECT COUNT(*) AS count FROM uc_behavior_approvals')).toEqual({ count: 1_000 });
  for (let index = 0; index < 99; index += 1) {
    database.run(
      `INSERT INTO ev_evaluations
       (evaluation_id,programme_id,mode,intent,target,state,metric_version,
        valid_until_ms,restore_epoch,activation_precondition_json,execution_binding_json,input_validity_json,created_at_ms,updated_at_ms)
       VALUES (?,'programme','OFFLINE','NEW_CANDIDATE','CONTEXT_SELECTION_V1','NO_CANDIDATE','v1',1000000,0,'{}','{}','{}',?,?)`,
      `other-${index}`,
      index + 2,
      index + 2,
    );
  }
  const repository = new SqliteEvolutionRepository(database, new EvolutionConfiguration(new SqliteConfigurationRepository(database)));
  for (let quantum = 0; quantum < 10; quantum += 1) {
    expect(database.get('SELECT COUNT(*) AS count FROM uc_behavior_approvals')).toEqual({ count: 1_000 - quantum * 100 });
    expect(repository.reclaimEvaluationHistoryQuantum(100)).toBe('PROGRESS');
  }
  expect(repository.reclaimEvaluationHistoryQuantum(100)).toBe('SPACE');
  expect(database.get('SELECT COUNT(*) AS count FROM uc_behavior_approvals')).toEqual({ count: 0 });
  expect(database.get('SELECT COUNT(*) AS count FROM ev_evaluations')).toEqual({ count: 99 });
});

it('reclaims a settled observation and its exact approval before deleting the historical evaluation', () => {
  const database = harness.databaseAt(`${harness.temporaryDirectory()}/sapilume.db`);
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users (user_id, locale, onboarding_step, created_at_ms, updated_at_ms) VALUES ('user','en','done',1,1)`);
  const digest = 'a'.repeat(64);
  const repository = new SqliteEvolutionRepository(database, new EvolutionConfiguration(new SqliteConfigurationRepository(database)));
  repository.createProgramme('user', 'programme', 1);
  database.run(
    `INSERT INTO ev_candidates
       (candidate_id,programme_id,target,bundle_json,payload_digest,training_evaluation_id,
        prediction_json,rationale_code,binding_json,producer_version,created_at_ms,proposal_expires_at_ms)
     VALUES ('candidate','programme','CONTEXT_SELECTION_V1','{}',?,'evaluation','{}','TEST','{}','v1',1,1000000)`,
    digest,
  );
  database.run(
    `INSERT INTO ev_evaluations
       (evaluation_id,programme_id,mode,intent,target,candidate_id,state,metric_version,
        valid_until_ms,restore_epoch,activation_precondition_json,execution_binding_json,input_validity_json,created_at_ms,updated_at_ms)
     VALUES ('evaluation','programme','OFFLINE','NEW_CANDIDATE','CONTEXT_SELECTION_V1','candidate','PASS','v1',1000000,0,'{}','{}','{}',1,1)`,
  );
  for (let index = 0; index < 99; index += 1) {
    database.run(
      `INSERT INTO ev_evaluations
         (evaluation_id,programme_id,mode,intent,target,state,metric_version,
          valid_until_ms,restore_epoch,activation_precondition_json,execution_binding_json,input_validity_json,created_at_ms,updated_at_ms)
       VALUES (?,'programme','OFFLINE','NEW_CANDIDATE','CONTEXT_SELECTION_V1','NO_CANDIDATE','v1',1000000,0,'{}','{}','{}',?,?)`,
      `other-${index}`,
      index + 2,
      index + 2,
    );
  }
  database.run(
    `INSERT INTO ev_observations (observation_id,evaluation_id,candidate_id,kind,state,started_at_ms,ends_at_ms)
     VALUES ('observation','evaluation','candidate','ACTIVE','HELPFUL',1,2)`,
  );
  database.run(
    `INSERT INTO ev_observation_units (observation_id,unit_id,result,observed_at_ms)
     VALUES ('observation','unit','POSITIVE',1)`,
  );
  const approval = {
    approvalId: 'approval',
    commandId: 'command',
    userId: 'user',
    candidateId: 'candidate',
    evaluationId: 'evaluation',
    payloadDigest: digest,
    expectedRevisionsJson: '{}',
    previousRefJson: '{}',
    approvedAtMs: 1,
  };
  const approvals = new SqliteBehaviorApprovalRepository(database);
  approvals.insert(approval);
  approvals.authorizeManual(approval, 'authorization');
  database.run(
    `INSERT INTO ev_command_receipts (command_id,programme_id,kind,fingerprint,result_ref,command_generation,created_at_ms)
     VALUES ('command','programme','ACTIVATE','digest','candidate',0,1)`,
  );
  database.run(
    `INSERT INTO ev_command_receipts (command_id,programme_id,kind,fingerprint,result_ref,command_generation,created_at_ms)
     VALUES ('create-command','programme','EVALUATION_CREATE','digest',?,0,1)`,
    JSON.stringify({ evaluationId: 'evaluation', state: 'PASS', workId: null }),
  );
  const generation = repository.findProgramme('user')!.commandGeneration;
  expect(repository.transact(() => repository.reclaimEvaluationHistoryQuantum(100))).toBe('SPACE');
  expect(database.get('SELECT COUNT(*) AS count FROM ev_observations')).toEqual({ count: 0 });
  expect(database.get('SELECT COUNT(*) AS count FROM ev_observation_units')).toEqual({ count: 0 });
  expect(database.get('SELECT COUNT(*) AS count FROM uc_behavior_approvals')).toEqual({ count: 0 });
  expect(database.get('SELECT COUNT(*) AS count FROM uc_behavior_activation_authorizations')).toEqual({ count: 0 });
  expect(database.get('SELECT COUNT(*) AS count FROM ev_command_receipts')).toEqual({ count: 0 });
  expect(repository.findProgramme('user')!.commandGeneration).toBe(generation + 1);
  expect(database.get('SELECT COUNT(*) AS count FROM ev_evaluations')).toEqual({ count: 99 });
  expect(database.get('SELECT COUNT(*) AS count FROM ev_candidates')).toEqual({ count: 0 });
});
