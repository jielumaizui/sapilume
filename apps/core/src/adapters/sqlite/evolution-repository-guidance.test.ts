import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';
import { EvolutionConfiguration } from '../../modules/evolution/evolution-configuration.js';
import { BASELINE_BEHAVIOR_BUNDLE, behaviorPolicyDigest } from '../../modules/evolution/behavior-policy.js';
import { freezeModelDestination } from '../../modules/user-control/user-control-contract.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import { SqliteConfigurationRepository } from './configuration-repository.js';
import { SqliteEvolutionRepository } from './evolution-repository.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

function proposedGuidance() {
  const db = harness.databaseAt(`${harness.temporaryDirectory()}/sapilume.db`);
  runMigrations(db, defaultMigrationsDir);
  db.run("INSERT INTO uc_users (user_id, locale, onboarding_step, created_at_ms, updated_at_ms) VALUES ('user', 'en', 'done', 1, 1)");
  const settings = new EvolutionConfiguration(new SqliteConfigurationRepository(db));
  settings.configure({ mode: 'BOUNDED_AUTO', remoteAttemptBudget: 3 });
  const repository = new SqliteEvolutionRepository(db, settings);
  const programmeId = randomUUID();
  const evaluationId = randomUUID();
  const nowMs = Date.UTC(2026, 8, 17, 12);
  repository.createProgramme('user', programmeId, nowMs);
  repository.freezeCognitionGuidanceEvaluation({
    evaluationId,
    programmeId,
    nowMs,
    analysisDay: '2026-09-17',
    validUntilMs: nowMs + 86_400_000,
    restoreEpoch: 0,
    baselineCandidateId: null,
    baselineEvaluationId: null,
    baselinePolicyRevision: 1,
    baselineBundle: BASELINE_BEHAVIOR_BUNDLE,
    contextQaEvaluationId: null,
    profileBindingDigest: 'a'.repeat(64),
    userMaxRounds: 3,
    units: Array.from({ length: 12 }, (_, index) => ({
      signalId: index + 1,
      commandId: `command-${index}`,
      sourceId: `source-${index}`,
      sourceRevisionId: `revision-${index}`,
      cognitionId: `cognition-${Math.floor(index / 4)}`,
      groupKeys: [`session-${Math.floor(index / 4)}`],
      successorRevisionId: `successor-${index}`,
      originalOperationId: `operation-${index}`,
      observedAtMs: nowMs,
      expiresAtMs: nowMs + 86_400_000,
      groupId: `cognition-${Math.floor(index / 4)}`,
      split: index < 8 ? ('TRAINING' as const) : ('VERIFICATION' as const),
    })),
    dependencies: [],
  });
  const destination = freezeModelDestination('https://models.example.test/v1/chat/completions')!;
  const fingerprint = modelDestinationFingerprint(destination);
  db.run(
    `INSERT INTO uc_cognition_model_profiles (
       profile_id, model_role, adapter_kind, endpoint_url, model_id, destination_json,
       credential_ref, credential_fingerprint, limits_json, capability_fingerprint,
       state, generation, created_at_ms, updated_at_ms
     ) VALUES ('llm', 'LLM', 'OPENAI_COMPATIBLE', ?, 'model', ?, NULL, NULL, ?, NULL, 'verified', 2, ?, ?)`,
    'https://models.example.test/v1/chat/completions',
    JSON.stringify(destination),
    JSON.stringify({ kind: 'LLM', inputBudgetTokens: 8192, outputBudgetTokens: 1024, timeoutMs: 30000 }),
    nowMs,
    nowMs,
  );
  const claimToken = randomUUID();
  const workId = repository.claimDueModelEvaluation(nowMs, claimToken, nowMs + 30_000);
  expect(workId).toBe(`proposal:${evaluationId}`);
  const attempt = {
    attemptId: randomUUID(),
    workId: workId!,
    claimToken,
    unitKey: 'proposal',
    arm: 'PROPOSAL' as const,
    ownerKind: 'EV_WORK' as const,
    callKind: 'GUIDANCE_PROPOSAL' as const,
    roundNo: 1,
    ordinal: 1,
    profileId: 'llm',
    profileGeneration: 2,
    permissionId: 'proposal-grant',
    permissionGeneration: 1,
    destinationFingerprint: fingerprint,
    budgetRevision: settings.read().budgetRevision,
  };
  return { db, repository, programmeId, evaluationId, nowMs, claimToken, workId: workId!, attempt };
}

function queueGuidanceEvaluation(fixture: ReturnType<typeof proposedGuidance>) {
  fixture.repository.reserveModelAttempt(fixture.attempt, fixture.nowMs, () => true);
  fixture.repository.sendModelAttempt(fixture.attempt.attemptId, fixture.claimToken, fixture.nowMs + 1, () => true);
  fixture.repository.settleModelAttempt({
    attemptId: fixture.attempt.attemptId,
    state: 'COMPLETED',
    inputTokens: 100,
    outputTokens: 30,
    latencyMs: 12,
    errorCode: null,
    nowMs: fixture.nowMs + 2,
  });
  expect(
    fixture.repository.settleGuidanceProposal({
      workId: fixture.workId,
      claimToken: fixture.claimToken,
      evaluationId: fixture.evaluationId,
      programmeId: fixture.programmeId,
      candidateId: randomUUID(),
      parentCandidateId: null,
      bundle: { ...BASELINE_BEHAVIOR_BUNDLE, cognition: { ...BASELINE_BEHAVIOR_BUNDLE.cognition, guidanceText: 'Prefer explicit time references.' } },
      prediction: 'Fewer time errors',
      risk: 'May miss implicit time',
      rationale: 'Repeated corrections',
      issueFamily: 'TIME_REFERENCE',
      signalIds: ['1', '2', '3'],
      profileId: 'llm',
      profileGeneration: 2,
      destinationFingerprint: fixture.attempt.destinationFingerprint,
      nowMs: fixture.nowMs + 3,
    }),
  ).toBe(true);
}

it('keeps validation bodies out of the producer read and closes a sent proposal as UNKNOWN without requeue', () => {
  const fixture = proposedGuidance();
  expect(fixture.repository.trainingGuidanceUnits(fixture.evaluationId)).toHaveLength(8);
  expect(fixture.repository.trainingGuidanceUnits(fixture.evaluationId).map((unit) => unit.commandId)).not.toContain('command-8');
  fixture.repository.reserveModelAttempt(fixture.attempt, fixture.nowMs, () => true);
  fixture.repository.sendModelAttempt(fixture.attempt.attemptId, fixture.claimToken, fixture.nowMs + 1, () => true);
  expect(fixture.repository.recoverExpiredEvaluationClaims(fixture.nowMs + 30_001)).toBe(1);
  expect(fixture.db.get('SELECT state FROM ev_model_attempts WHERE attempt_id = ?', fixture.attempt.attemptId)).toEqual({ state: 'UNKNOWN' });
  expect(fixture.db.get('SELECT state, next_step FROM ev_work WHERE work_id = ?', fixture.workId)).toEqual({ state: 'FAILED', next_step: 'PROPOSAL' });
  expect(fixture.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', fixture.evaluationId)).toEqual({ state: 'INSUFFICIENT' });
  expect(fixture.repository.claimDueModelEvaluation(fixture.nowMs + 60_001, randomUUID(), fixture.nowMs + 90_001)).toBeNull();
  expect(fixture.db.get('SELECT budget_attempts FROM ev_programme WHERE programme_id = ?', fixture.programmeId)).toEqual({ budget_attempts: 1 });
});

it('cannot mint a candidate before a completed send and closes an unchanged result without one', () => {
  const fixture = proposedGuidance();
  const candidate = {
    workId: fixture.workId,
    claimToken: fixture.claimToken,
    evaluationId: fixture.evaluationId,
    programmeId: fixture.programmeId,
    candidateId: randomUUID(),
    parentCandidateId: null,
    bundle: { ...BASELINE_BEHAVIOR_BUNDLE, cognition: { ...BASELINE_BEHAVIOR_BUNDLE.cognition, guidanceText: 'Prefer explicit time references.' } },
    prediction: 'Fewer time errors',
    risk: 'May miss implicit time',
    rationale: 'Repeated corrections',
    issueFamily: 'TIME_REFERENCE',
    signalIds: ['1', '2', '3'],
    profileId: 'llm',
    profileGeneration: 2,
    destinationFingerprint: fixture.attempt.destinationFingerprint,
    nowMs: fixture.nowMs,
  };
  expect(fixture.repository.settleGuidanceProposal(candidate)).toBe(false);
  fixture.repository.reserveModelAttempt(fixture.attempt, fixture.nowMs, () => true);
  fixture.repository.sendModelAttempt(fixture.attempt.attemptId, fixture.claimToken, fixture.nowMs + 1, () => true);
  expect(fixture.repository.settleGuidanceProposal(candidate)).toBe(false);
  fixture.repository.settleModelAttempt({
    attemptId: fixture.attempt.attemptId,
    state: 'COMPLETED',
    inputTokens: 100,
    outputTokens: 30,
    latencyMs: 12,
    errorCode: null,
    nowMs: fixture.nowMs + 2,
  });
  expect(
    fixture.repository.finishGuidanceProposal({
      workId: fixture.workId,
      claimToken: fixture.claimToken,
      evaluationId: fixture.evaluationId,
      state: 'NO_CANDIDATE',
      reasonCode: 'GUIDANCE_UNCHANGED',
      nowMs: fixture.nowMs + 3,
    }),
  ).toBe(true);
  expect(fixture.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', fixture.evaluationId)).toEqual({ state: 'NO_CANDIDATE' });
  expect(fixture.db.get('SELECT COUNT(*) AS count FROM ev_candidates')).toEqual({ count: 0 });
});

it('keeps the frozen unit order through both preview arms and waits for an independent judgment', () => {
  const fixture = proposedGuidance();
  queueGuidanceEvaluation(fixture);
  for (let index = 0; index < 24; index += 1) {
    const nowMs = fixture.nowMs + 4 + index;
    const claimToken = randomUUID();
    const workId = fixture.repository.claimDueModelEvaluation(nowMs, claimToken, nowMs + 30_000);
    expect(workId).toBe(`evaluation:${fixture.evaluationId}`);
    const step = fixture.repository.cognitionEvaluationStep(workId!, claimToken, nowMs);
    expect(step?.ordinal).toBe(Math.floor(index / 2));
    expect(step?.nextStep).toBe(index % 2 === 0 ? 'CG_BASELINE' : 'CG_CANDIDATE');
    expect(
      fixture.repository.saveCognitionPreview({
        workId: workId!,
        claimToken,
        evaluationId: fixture.evaluationId,
        ordinal: step!.ordinal,
        arm: index % 2 === 0 ? 'BASELINE' : 'CANDIDATE',
        resultJson: JSON.stringify({ content: index % 2 === 0 ? 'baseline' : 'candidate' }),
        reasonCode: null,
        nowMs,
      }),
    ).toBe(true);
  }
  const settleToken = randomUUID();
  const settleTime = fixture.nowMs + 30;
  const workId = fixture.repository.claimDueModelEvaluation(settleTime, settleToken, settleTime + 30_000);
  expect(fixture.repository.cognitionEvaluationStep(workId!, settleToken, settleTime)?.nextStep).toBe('CG_SETTLE');
  expect(fixture.repository.settleCognitionPreviews(workId!, settleToken, fixture.evaluationId, settleTime)).toBe(true);
  expect(fixture.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', fixture.evaluationId)).toEqual({ state: 'AWAITING_JUDGMENT' });
  expect(fixture.repository.pairedJudgmentTarget('user', fixture.evaluationId, '1')).toMatchObject({ leftArm: expect.stringMatching(/BASELINE|CANDIDATE/) });
  fixture.db.run(
    "INSERT INTO ev_dependencies (evaluation_id, owner, ref_kind, ref_id, ref_generation) VALUES (?, 'SE', 'SOURCE', 'training-source', 'revision')",
    fixture.evaluationId,
  );
  expect(
    fixture.repository.invalidateDependencies({
      owner: 'SE',
      refKind: 'SOURCE',
      refId: 'training-source',
      reasonCode: 'SOURCE_DELETED',
      nowMs: settleTime + 1,
    }),
  ).toBe(1);
  expect(
    fixture.db.get<{ bundle_json: string }>('SELECT bundle_json FROM ev_candidates WHERE training_evaluation_id = ?', fixture.evaluationId)?.bundle_json,
  ).not.toContain('Prefer explicit time references.');
  expect(fixture.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', fixture.evaluationId)).toEqual({ state: 'INVALIDATED' });
});

it('counts a failed candidate arm as a quality loss across the full guidance denominator', () => {
  const fixture = proposedGuidance();
  queueGuidanceEvaluation(fixture);
  for (let index = 0; index < 24; index += 1) {
    const nowMs = fixture.nowMs + 4 + index;
    const claimToken = randomUUID();
    const workId = fixture.repository.claimDueModelEvaluation(nowMs, claimToken, nowMs + 30_000);
    expect(workId).toBe(`evaluation:${fixture.evaluationId}`);
    const step = fixture.repository.cognitionEvaluationStep(workId!, claimToken, nowMs);
    expect(step?.ordinal).toBe(Math.floor(index / 2));
    const failedCandidate = index === 1;
    expect(
      fixture.repository.saveCognitionPreview({
        workId: workId!,
        claimToken,
        evaluationId: fixture.evaluationId,
        ordinal: step!.ordinal,
        arm: index % 2 === 0 ? 'BASELINE' : 'CANDIDATE',
        resultJson: failedCandidate
          ? JSON.stringify({ content: '{"failureCode":"MODEL_HTTP_TRANSIENT"}', failureCode: 'MODEL_HTTP_TRANSIENT' })
          : JSON.stringify({ content: 'valid interpretation' }),
        reasonCode: null,
        nowMs,
      }),
    ).toBe(true);
  }
  const claimToken = randomUUID();
  const nowMs = fixture.nowMs + 30;
  const workId = fixture.repository.claimDueModelEvaluation(nowMs, claimToken, nowMs + 30_000);
  expect(fixture.repository.settleCognitionPreviews(workId!, claimToken, fixture.evaluationId, nowMs)).toBe(true);
  expect(
    fixture.db.get<{ state: string; result_json: string }>('SELECT state, result_json FROM ev_evaluations WHERE evaluation_id = ?', fixture.evaluationId),
  ).toMatchObject({
    state: 'FAIL',
    result_json: expect.stringContaining('MODEL_CANDIDATE_FAILED'),
  });
  expect(fixture.db.get('SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE evaluation_id = ?', fixture.evaluationId)).toEqual({ count: 12 });
});

it('stops the evaluation when a frozen CG preview input becomes unavailable', () => {
  const fixture = proposedGuidance();
  queueGuidanceEvaluation(fixture);
  const claimToken = randomUUID();
  const nowMs = fixture.nowMs + 4;
  const workId = fixture.repository.claimDueModelEvaluation(nowMs, claimToken, nowMs + 30_000);
  expect(
    fixture.repository.saveCognitionPreview({
      workId: workId!,
      claimToken,
      evaluationId: fixture.evaluationId,
      ordinal: 0,
      arm: 'BASELINE',
      resultJson: null,
      reasonCode: 'FROZEN_INPUT_UNAVAILABLE',
      nowMs,
    }),
  ).toBe(true);
  expect(fixture.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', fixture.evaluationId)).toEqual({ state: 'INSUFFICIENT' });
  expect(fixture.db.get('SELECT state FROM ev_work WHERE work_id = ?', workId)).toEqual({ state: 'COMPLETED' });
  expect(fixture.repository.claimDueModelEvaluation(nowMs + 1, randomUUID(), nowMs + 30_001)).toBeNull();
});

it('does not route a Cognition candidate through the Context shadow reader', () => {
  const fixture = proposedGuidance();
  queueGuidanceEvaluation(fixture);
  const candidate = fixture.db.get<{ candidate_id: string }>('SELECT candidate_id FROM ev_candidates WHERE training_evaluation_id = ?', fixture.evaluationId);
  expect(candidate).toBeDefined();
  expect(fixture.repository.contextShadowSource('user', candidate!.candidate_id)).toBeNull();
});

it('invalidates and scrubs an inherited guidance asset when its training Source is withdrawn', () => {
  const fixture = proposedGuidance();
  const originalCandidateId = randomUUID();
  const childCandidateId = randomUUID();
  const childEvaluationId = randomUUID();
  const guidance = 'Prefer explicit time references.';
  const original = { ...BASELINE_BEHAVIOR_BUNDLE, cognition: { ...BASELINE_BEHAVIOR_BUNDLE.cognition, guidanceText: guidance } };
  const child = { ...original, context: { ...original.context, optionalBudgetPercent: 75 as const } };
  const insertCandidate = (candidateId: string, parentId: string | null, evaluationId: string, target: string, bundle: typeof original) => {
    fixture.db.run(
      `INSERT INTO ev_candidates (candidate_id, programme_id, parent_candidate_id, target, bundle_json, payload_digest,
         training_evaluation_id, prediction_json, rationale_code, binding_json, producer_version, created_at_ms, proposal_expires_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, '{}', 'TEST', '{}', 'TEST', ?, ?)`,
      candidateId,
      fixture.programmeId,
      parentId,
      target,
      JSON.stringify(bundle),
      behaviorPolicyDigest(bundle),
      evaluationId,
      fixture.nowMs,
      fixture.nowMs + 86_400_000,
    );
  };
  insertCandidate(originalCandidateId, null, fixture.evaluationId, 'COGNITION_GUIDANCE_V1', original);
  fixture.db.run("UPDATE ev_evaluations SET candidate_id = ?, state = 'PASS' WHERE evaluation_id = ?", originalCandidateId, fixture.evaluationId);
  fixture.db.run(
    `INSERT INTO ev_evaluations (evaluation_id, programme_id, mode, intent, target, baseline_candidate_id, state,
       metric_version, valid_until_ms, restore_epoch, activation_precondition_json, execution_binding_json,
       input_validity_json, created_at_ms, updated_at_ms)
     VALUES (?, ?, 'OFFLINE', 'NEW_CANDIDATE', 'CONTEXT_SELECTION_V1', ?, 'PROPOSING', 'TEST', ?, 0, ?, '{}', '{}', ?, ?)`,
    childEvaluationId,
    fixture.programmeId,
    originalCandidateId,
    fixture.nowMs + 86_400_000,
    JSON.stringify({ bundle: original }),
    fixture.nowMs,
    fixture.nowMs,
  );
  insertCandidate(childCandidateId, originalCandidateId, childEvaluationId, 'CONTEXT_SELECTION_V1', child);
  fixture.db.run("UPDATE ev_evaluations SET candidate_id = ?, state = 'PASS' WHERE evaluation_id = ?", childCandidateId, childEvaluationId);
  expect(fixture.repository.guidanceAssetId(childCandidateId)).toBe(originalCandidateId);
  expect(fixture.repository.cognitionSupportEvaluations(childCandidateId)).toEqual({ guidance: fixture.evaluationId, retry: null });
  fixture.db.run(
    "INSERT INTO ev_dependencies (evaluation_id, owner, ref_kind, ref_id, ref_generation) VALUES (?, 'SE', 'SOURCE', 'training-source', 'revision')",
    fixture.evaluationId,
  );
  expect(
    fixture.repository.invalidateDependencies({
      owner: 'SE',
      refKind: 'SOURCE',
      refId: 'training-source',
      reasonCode: 'SOURCE_DELETED',
      nowMs: fixture.nowMs + 1,
    }),
  ).toBe(2);
  expect(fixture.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', childEvaluationId)).toEqual({ state: 'INVALIDATED' });
  expect(fixture.db.get<{ bundle_json: string }>('SELECT bundle_json FROM ev_candidates WHERE candidate_id = ?', childCandidateId)?.bundle_json).not.toContain(
    guidance,
  );
  expect(
    fixture.db.get<{ activation_precondition_json: string }>(
      'SELECT activation_precondition_json FROM ev_evaluations WHERE evaluation_id = ?',
      childEvaluationId,
    )?.activation_precondition_json,
  ).not.toContain(guidance);
});

it('expires approval support without deleting the immutable guidance asset while its Source remains', () => {
  const fixture = proposedGuidance();
  const candidateId = randomUUID();
  const bundle = {
    ...BASELINE_BEHAVIOR_BUNDLE,
    cognition: { ...BASELINE_BEHAVIOR_BUNDLE.cognition, guidanceText: 'Prefer the explicit date in the current task.' },
  };
  fixture.db.run(
    `INSERT INTO ev_candidates (candidate_id, programme_id, parent_candidate_id, target, bundle_json, payload_digest,
       training_evaluation_id, prediction_json, rationale_code, binding_json, producer_version, created_at_ms, proposal_expires_at_ms)
     VALUES (?, ?, NULL, 'COGNITION_GUIDANCE_V1', ?, ?, ?, '{}', 'TEST', '{}', 'TEST', ?, ?)`,
    candidateId,
    fixture.programmeId,
    JSON.stringify(bundle),
    behaviorPolicyDigest(bundle),
    fixture.evaluationId,
    fixture.nowMs,
    fixture.nowMs + 86_400_000,
  );
  fixture.db.run("UPDATE ev_evaluations SET candidate_id = ?, state = 'PASS' WHERE evaluation_id = ?", candidateId, fixture.evaluationId);
  expect(fixture.repository.expireBehaviorEvaluations(fixture.programmeId, fixture.nowMs + 86_400_000)).toBe(1);
  expect(fixture.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', fixture.evaluationId)).toEqual({ state: 'INVALIDATED' });
  expect(fixture.db.get<{ bundle_json: string }>('SELECT bundle_json FROM ev_candidates WHERE candidate_id = ?', candidateId)?.bundle_json).toContain(
    'Prefer the explicit date in the current task.',
  );
});
