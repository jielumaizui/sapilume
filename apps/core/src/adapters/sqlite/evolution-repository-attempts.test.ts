import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BASELINE_BEHAVIOR_BUNDLE, behaviorPolicyDigest } from '../../modules/evolution/behavior-policy.js';
import { EvolutionConfiguration } from '../../modules/evolution/evolution-configuration.js';
import { EvolutionBudgetUnavailable } from '../../modules/evolution/evolution-model-attempt-persistence-contract.js';
import { EvolutionModelWork } from '../../modules/evolution/evolution-model-work.js';
import { BEHAVIOR_POLICY_SLOT } from '../../modules/evolution/evolution-slot.js';
import { AUTONOMY_RECOMMENDED_BUDGET, AutonomyEnvelopeSchema } from '../../modules/user-control/autonomy-envelope.js';
import { freezeModelDestination } from '../../modules/user-control/user-control-contract.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';
import { SqliteConfigurationRepository } from './configuration-repository.js';
import { SqliteEvolutionRepository } from './evolution-repository.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

function tokenBudget(ctx: ReturnType<typeof preparedWork>, limit = 40_000) {
  const policy = ctx.settings.autonomy;
  policy.configure({
    mode: 'BOUNDED_AUTO',
    expectedRevision: policy.readEffective().revision,
    envelope: AutonomyEnvelopeSchema.parse({
      version: 'autonomy-envelope-v1',
      sourceScope: { kind: 'ALL_CURRENT_AND_FUTURE' },
      agentRegistrationIds: [],
      models: [{ role: 'EMBEDDING', profileId: 'embedding', generation: 2, purposes: ['EVOLUTION_EVALUATION'] }],
      capabilityLearning: true,
      useQualifiedCapabilities: true,
      automaticActivation: false,
      publicSearchAuthorization: null,
      ...AUTONOMY_RECOMMENDED_BUDGET,
      dailyTokens: limit,
    }),
  });
}

function tokenAttempt(ctx: ReturnType<typeof preparedWork>, ordinal: number, reservedTokens: number) {
  return {
    attemptId: randomUUID(),
    workId: ctx.workId,
    claimToken: ctx.claimToken,
    unitKey: 'unit',
    arm: 'SHARED' as const,
    ownerKind: 'EV_WORK' as const,
    callKind: 'QUERY_EMBEDDING' as const,
    roundNo: 1,
    ordinal,
    profileId: 'embedding',
    profileGeneration: 2,
    permissionId: 'evaluation-grant',
    permissionGeneration: 1,
    destinationFingerprint: ctx.fingerprint,
    budgetRevision: ctx.settings.read().budgetRevision,
    reservedTokens,
  };
}

describe('original programme token quota and physical attempt facts', () => {
  it('reserves before sending, settles actual usage once, and atomically refuses the next effect', () => {
    const ctx = preparedWork(8);
    tokenBudget(ctx, 1000);
    const first = tokenAttempt(ctx, 1, 800);
    ctx.repository.reserveModelAttempt(first, ctx.nowMs, () => true);
    expect(ctx.db.get('SELECT budget_tokens, budget_attempts FROM ev_programme')).toEqual({ budget_tokens: 800, budget_attempts: 1 });
    expect(() => ctx.repository.reserveModelAttempt(tokenAttempt(ctx, 2, 300), ctx.nowMs, () => true)).toThrow(EvolutionBudgetUnavailable);
    expect(ctx.db.get('SELECT COUNT(*) AS count FROM ev_model_attempts')).toEqual({ count: 1 });
    ctx.repository.sendModelAttempt(first.attemptId, ctx.claimToken, ctx.nowMs + 1, () => true);
    const usage = {
      attemptId: first.attemptId,
      state: 'COMPLETED' as const,
      inputTokens: 100,
      outputTokens: 40,
      latencyMs: 10,
      errorCode: null,
      nowMs: ctx.nowMs + 2,
    };
    ctx.repository.settleModelAttempt(usage);
    expect(() => ctx.repository.settleModelAttempt(usage)).toThrow('EVOLUTION_ATTEMPT_NOT_SENT');
    expect(ctx.db.get('SELECT budget_tokens FROM ev_programme')).toEqual({ budget_tokens: 140 });
    ctx.repository.reserveModelAttempt(tokenAttempt(ctx, 2, 800), ctx.nowMs + 3, () => true);
    expect(ctx.db.get('SELECT budget_tokens, budget_attempts FROM ev_programme')).toEqual({ budget_tokens: 940, budget_attempts: 2 });
  });

  it('holds unknown usage, cannot evade quota by tightening or moving the clock backwards, and resets only a new day', () => {
    const ctx = preparedWork(8);
    tokenBudget(ctx, 1000);
    const first = tokenAttempt(ctx, 1, 900);
    ctx.repository.reserveModelAttempt(first, ctx.nowMs, () => true);
    ctx.repository.sendModelAttempt(first.attemptId, ctx.claimToken, ctx.nowMs + 1, () => true);
    ctx.repository.settleModelAttempt({
      attemptId: first.attemptId,
      state: 'COMPLETED',
      inputTokens: null,
      outputTokens: null,
      latencyMs: 10,
      errorCode: null,
      nowMs: ctx.nowMs + 2,
    });
    expect(ctx.db.get('SELECT budget_tokens FROM ev_programme')).toEqual({ budget_tokens: 900 });
    tokenBudget(ctx, 500);
    expect(ctx.repository.modelCallBudget(ctx.workId, ctx.claimToken, 1, ctx.nowMs - 1)).toBe('WAIT_NEXT_DAY');
    expect(() => ctx.repository.reserveModelAttempt(tokenAttempt(ctx, 2, 100), ctx.nowMs + 3, () => true)).toThrow(EvolutionBudgetUnavailable);
    const next = ctx.nowMs + 86400000;
    ctx.db.run('UPDATE ev_work SET lease_until_ms = ? WHERE work_id = ?', next + 60000, ctx.workId);
    ctx.repository.reserveModelAttempt(tokenAttempt(ctx, 2, 100), next, () => true);
    expect(ctx.db.get('SELECT budget_tokens, budget_attempts FROM ev_programme')).toEqual({ budget_tokens: 100, budget_attempts: 1 });
  });

  it('parks an oversized unsent request until configuration changes without charging a call', () => {
    const ctx = preparedWork(8);
    tokenBudget(ctx, 50);
    let code = '';
    try {
      ctx.repository.reserveModelAttempt(tokenAttempt(ctx, 1, 100), ctx.nowMs, () => true);
    } catch (error) {
      expect(error).toBeInstanceOf(EvolutionBudgetUnavailable);
      code = (error as EvolutionBudgetUnavailable).code;
    }
    ctx.repository.failEvaluationClaim(ctx.workId, ctx.claimToken, ctx.nowMs, code);
    expect(ctx.db.get('SELECT state, wait_reason FROM ev_work WHERE work_id = ?', ctx.workId)).toEqual({
      state: 'PENDING',
      wait_reason: 'BUDGET_CONFIGURATION_REQUIRED',
    });
    expect(ctx.db.get('SELECT budget_attempts FROM ev_programme')).toEqual({ budget_attempts: 0 });
    expect(ctx.repository.claimDueModelEvaluation(ctx.nowMs + 1, randomUUID(), ctx.nowMs + 60001)).toBeNull();
    tokenBudget(ctx, 1000);
    ctx.repository.configureProgramme({
      programmeId: ctx.programmeId,
      expectedRevision: ctx.repository.findProgramme('user')!.revision,
      canLearn: true,
      safetyCommandId: null,
      safetyFingerprint: null,
      nowMs: ctx.nowMs + 2,
    });
    expect(ctx.repository.claimDueModelEvaluation(ctx.nowMs + 2, randomUUID(), ctx.nowMs + 60002)).toBe(ctx.workId);
  });
});

function migratedDatabase() {
  const db = harness.databaseAt(`${harness.temporaryDirectory()}/sapilume.db`);
  runMigrations(db, defaultMigrationsDir);
  return db;
}

function preparedWork(
  budget: number,
  nextStep: 'LOCAL' | 'SELECT' = 'LOCAL',
  reasonCode = nextStep === 'SELECT' ? 'CONTEXT_IRRELEVANT' : 'CONTEXT_OPTIONAL_BUDGET',
  db = migratedDatabase(),
) {
  db.run(`INSERT INTO uc_users (user_id, locale, onboarding_step, created_at_ms, updated_at_ms)
          VALUES ('user', 'en', 'done', 1, 1)`);
  const settings = new EvolutionConfiguration(new SqliteConfigurationRepository(db));
  settings.configure({ mode: 'BOUNDED_AUTO', remoteAttemptBudget: budget });
  const repository = new SqliteEvolutionRepository(db, settings);
  const programmeId = randomUUID();
  const evaluationId = randomUUID();
  const candidateId = randomUUID();
  const nowMs = Date.UTC(2026, 8, 17, 12);
  const bundle = { ...BASELINE_BEHAVIOR_BUNDLE, context: { ...BASELINE_BEHAVIOR_BUNDLE.context, optionalBudgetPercent: 75 as const } };
  repository.createProgramme('user', programmeId, nowMs);
  repository.freezeContextEvaluation({
    evaluationId,
    programmeId,
    nowMs,
    validUntilMs: nowMs + 86_400_000 * 30,
    restoreEpoch: 0,
    analysisDay: '2026-09-17',
    baseline: { candidateId: null, evaluationId: null, budgetPercent: 100, policyRevision: 0 },
    units: [{ unitId: 'unit', groupId: 'group', split: 'TRAINING', feedbackRefs: [], runIds: [] }],
    dependencies: [],
  });
  repository.settleContextProposal({
    evaluationId,
    candidateId,
    programmeId,
    bundleJson: JSON.stringify(bundle),
    payloadDigest: behaviorPolicyDigest(bundle),
    validUntilMs: nowMs + 86_400_000 * 30,
    reasonCode,
    nextStep,
    parentCandidateId: null,
    nowMs,
  });
  const destination = freezeModelDestination('https://models.example.test/v1/embeddings')!;
  const fingerprint = modelDestinationFingerprint(destination);
  db.run(
    `INSERT INTO uc_cognition_model_profiles (
       profile_id, model_role, adapter_kind, endpoint_url, model_id, destination_json,
       credential_ref, credential_fingerprint, limits_json, capability_fingerprint,
       state, generation, created_at_ms, updated_at_ms
     ) VALUES ('embedding', 'EMBEDDING', 'OPENAI_COMPATIBLE', ?, 'model', ?, NULL, NULL, ?,
               NULL, 'verified', 2, ?, ?)`,
    'https://models.example.test/v1/embeddings',
    JSON.stringify(destination),
    JSON.stringify({ kind: 'EMBEDDING', dimension: 3, timeoutMs: 30000 }),
    nowMs,
    nowMs,
  );
  const claimToken = randomUUID();
  const workId = (
    nextStep === 'SELECT'
      ? repository.claimDueModelEvaluation(nowMs, claimToken, nowMs + 60_000)
      : repository.claimDueEvaluation(nowMs, claimToken, nowMs + 60_000)
  )!;
  if (nextStep === 'LOCAL') db.run(`UPDATE ev_work SET next_step = 'SELECT' WHERE work_id = ?`, workId);
  return { db, settings, repository, nowMs, claimToken, workId, fingerprint, evaluationId, candidateId, programmeId };
}

describe('evaluation objectives', () => {
  let routeDb: ReturnType<typeof migratedDatabase>;
  let budgetDb: ReturnType<typeof migratedDatabase>;
  beforeEach(() => {
    routeDb = migratedDatabase();
    budgetDb = migratedDatabase();
  });

  it('freezes a route repair as a quality objective and a shorter Context as a resource objective', () => {
    const route = preparedWork(1, 'SELECT', 'CONTEXT_VECTOR_FAILURE', routeDb);
    expect(route.repository.contextJudgmentObjective(route.evaluationId)).toBe('QUALITY');
    const budget = preparedWork(1, 'LOCAL', 'CONTEXT_OPTIONAL_BUDGET', budgetDb);
    expect(budget.repository.contextJudgmentObjective(budget.evaluationId)).toBe('RESOURCE');
  });
});

it('charges each physical send once and does not refund interrupted or duplicate attempts', () => {
  const ctx = preparedWork(2);
  const identity = (ordinal: number) => ({
    attemptId: randomUUID(),
    workId: ctx.workId,
    claimToken: ctx.claimToken,
    unitKey: 'unit',
    arm: 'SHARED' as const,
    ownerKind: 'EV_WORK' as const,
    callKind: 'QUERY_EMBEDDING' as const,
    roundNo: 1,
    ordinal,
    profileId: 'embedding',
    profileGeneration: 2,
    permissionId: 'evaluation-grant',
    permissionGeneration: 1,
    destinationFingerprint: ctx.fingerprint,
    budgetRevision: ctx.settings.read().budgetRevision,
  });
  expect(ctx.repository.modelCallBudget(ctx.workId, ctx.claimToken, 2, ctx.nowMs)).toBe('READY');
  const first = identity(1);
  expect(() => ctx.repository.reserveModelAttempt(first, ctx.nowMs, () => false)).toThrow('EVOLUTION_ATTEMPT_PERMISSION_STALE');
  expect(ctx.db.get('SELECT attempt_id FROM ev_model_attempts WHERE attempt_id = ?', first.attemptId)).toBeUndefined();
  expect(ctx.db.get('SELECT budget_attempts FROM ev_programme')).toEqual({ budget_attempts: 0 });
  ctx.repository.reserveModelAttempt(first, ctx.nowMs, () => true);
  expect(ctx.db.get('SELECT owner, ref_kind, ref_id, ref_generation FROM ev_dependencies WHERE owner = ?', 'DL')).toEqual({
    owner: 'DL',
    ref_kind: 'GRANT',
    ref_id: 'evaluation-grant',
    ref_generation: '1',
  });
  expect(() => ctx.repository.reserveModelAttempt({ ...first, attemptId: randomUUID() }, ctx.nowMs, () => true)).toThrow();
  expect(ctx.db.get('SELECT budget_attempts FROM ev_programme')).toEqual({ budget_attempts: 1 });
  ctx.repository.sendModelAttempt(first.attemptId, ctx.claimToken, ctx.nowMs + 1, () => true);
  ctx.repository.settleModelAttempt({
    attemptId: first.attemptId,
    state: 'COMPLETED',
    inputTokens: 17,
    outputTokens: null,
    latencyMs: 12,
    errorCode: null,
    nowMs: ctx.nowMs + 2,
  });
  const second = identity(2);
  ctx.repository.reserveModelAttempt(second, ctx.nowMs + 3, () => true);
  expect(ctx.repository.modelCallBudget(ctx.workId, ctx.claimToken, 1, ctx.nowMs + 3)).toBe('WAIT_NEXT_DAY');
  expect(ctx.db.get('SELECT budget_attempts FROM ev_programme')).toEqual({ budget_attempts: 2 });
  expect(ctx.repository.markInterruptedModelAttempts(ctx.workId, ctx.nowMs + 4)).toBe(0);
  ctx.db.run(`UPDATE ev_work SET state = 'PENDING', claim_token = NULL, lease_until_ms = NULL WHERE work_id = ?`, ctx.workId);
  expect(ctx.repository.markInterruptedModelAttempts(ctx.workId, ctx.nowMs + 5)).toBe(1);
  expect(ctx.db.get('SELECT state, error_code FROM ev_model_attempts WHERE attempt_id = ?', second.attemptId)).toEqual({
    state: 'UNKNOWN',
    error_code: 'UNKNOWN_ATTEMPT',
  });
  expect(ctx.db.get('SELECT budget_attempts FROM ev_programme')).toEqual({ budget_attempts: 2 });
});

it('cancels an offline evaluation by revision without losing a sent attempt or allowing another send', () => {
  const ctx = preparedWork(3, 'SELECT');
  const attempt = {
    attemptId: randomUUID(),
    workId: ctx.workId,
    claimToken: ctx.claimToken,
    unitKey: 'unit',
    arm: 'SHARED' as const,
    ownerKind: 'EV_WORK' as const,
    callKind: 'QUERY_EMBEDDING' as const,
    roundNo: 1,
    ordinal: 1,
    profileId: 'embedding',
    profileGeneration: 2,
    permissionId: 'evaluation-grant',
    permissionGeneration: 1,
    destinationFingerprint: ctx.fingerprint,
    budgetRevision: ctx.settings.read().budgetRevision,
  };
  ctx.repository.reserveModelAttempt(attempt, ctx.nowMs, () => true);
  ctx.repository.sendModelAttempt(attempt.attemptId, ctx.claimToken, ctx.nowMs + 1, () => true);
  const revision = ctx.repository.evaluationSummary('user', ctx.evaluationId)!.revision;
  expect(ctx.repository.cancelOfflineEvaluation({ userId: 'other-user', evaluationId: ctx.evaluationId, expectedRevision: 1, nowMs: ctx.nowMs + 2 })).toBe(
    false,
  );
  expect(ctx.repository.cancelOfflineEvaluation({ userId: 'user', evaluationId: ctx.evaluationId, expectedRevision: revision + 1, nowMs: ctx.nowMs + 2 })).toBe(
    false,
  );
  expect(ctx.repository.cancelOfflineEvaluation({ userId: 'user', evaluationId: ctx.evaluationId, expectedRevision: revision, nowMs: ctx.nowMs + 2 })).toBe(
    true,
  );
  expect(ctx.db.get('SELECT state, revision FROM ev_evaluations WHERE evaluation_id = ?', ctx.evaluationId)).toEqual({
    state: 'CANCELLED',
    revision: revision + 1,
  });
  expect(ctx.db.get('SELECT state, claim_token FROM ev_work WHERE work_id = ?', ctx.workId)).toEqual({ state: 'CANCELLED', claim_token: null });
  expect(ctx.db.get('SELECT state FROM ev_model_attempts WHERE attempt_id = ?', attempt.attemptId)).toEqual({ state: 'SENT' });
  expect(() => ctx.repository.reserveModelAttempt({ ...attempt, attemptId: randomUUID(), ordinal: 2 }, ctx.nowMs + 3, () => true)).toThrow(
    'EVOLUTION_ATTEMPT_CLAIM_STALE',
  );
  ctx.repository.settleModelAttempt({
    attemptId: attempt.attemptId,
    state: 'COMPLETED',
    inputTokens: 1,
    outputTokens: 0,
    latencyMs: 3,
    errorCode: null,
    nowMs: ctx.nowMs + 4,
  });
  expect(ctx.db.get('SELECT state FROM ev_model_attempts WHERE attempt_id = ?', attempt.attemptId)).toEqual({ state: 'COMPLETED' });
  expect(ctx.repository.cancelOfflineEvaluation({ userId: 'user', evaluationId: ctx.evaluationId, expectedRevision: revision, nowMs: ctx.nowMs + 5 })).toBe(
    false,
  );
});

it('holds the UTC budget highwater on clock rollback and respects a lowered cap', () => {
  const ctx = preparedWork(3);
  const base = {
    workId: ctx.workId,
    claimToken: ctx.claimToken,
    unitKey: 'unit',
    arm: 'SHARED' as const,
    ownerKind: 'EV_WORK' as const,
    callKind: 'QUERY_EMBEDDING' as const,
    roundNo: 1,
    profileId: 'embedding',
    profileGeneration: 2,
    permissionId: 'evaluation-grant',
    permissionGeneration: 1,
    destinationFingerprint: ctx.fingerprint,
    budgetRevision: ctx.settings.read().budgetRevision,
  };
  const nextDay = ctx.nowMs + 86_400_000;
  const first = { ...base, attemptId: randomUUID(), ordinal: 1 };
  ctx.db.run('UPDATE ev_work SET lease_until_ms = ? WHERE work_id = ?', nextDay + 60_000, ctx.workId);
  ctx.repository.reserveModelAttempt(first, nextDay, () => true);
  expect(ctx.db.get('SELECT budget_day, budget_attempts FROM ev_programme')).toEqual({ budget_day: '2026-09-18', budget_attempts: 1 });
  ctx.repository.reserveModelAttempt({ ...base, attemptId: randomUUID(), ordinal: 2 }, ctx.nowMs, () => true);
  expect(ctx.db.get('SELECT budget_day, budget_attempts FROM ev_programme')).toEqual({ budget_day: '2026-09-18', budget_attempts: 2 });
  ctx.settings.configure({ mode: 'BOUNDED_AUTO', remoteAttemptBudget: 1 });
  expect(ctx.repository.modelCallBudget(ctx.workId, ctx.claimToken, 1, nextDay)).toBe('WAIT_NEXT_DAY');
  expect(() => ctx.repository.sendModelAttempt(first.attemptId, ctx.claimToken, nextDay + 1, () => false)).toThrow('EVOLUTION_ATTEMPT_PERMISSION_STALE');
  expect(() => ctx.repository.sendModelAttempt(first.attemptId, ctx.claimToken, nextDay + 1, () => true)).toThrow('EVOLUTION_ATTEMPT_BUDGET_CHANGED');
  expect(ctx.db.get('SELECT state FROM ev_model_attempts WHERE attempt_id = ?', first.attemptId)).toEqual({ state: 'RESERVED' });
});

it('parks a zero-budget step until configuration changes without occupying a claim', () => {
  const ctx = preparedWork(0, 'SELECT');
  expect(ctx.repository.modelCallBudget(ctx.workId, ctx.claimToken, 1, ctx.nowMs)).toBe('BUDGET_CONFIGURATION_REQUIRED');
  expect(ctx.repository.deferModelStep(ctx.workId, ctx.claimToken, 'BUDGET_CONFIGURATION_REQUIRED', ctx.nowMs)).toBe(true);
  expect(ctx.db.get('SELECT state, claim_token, wait_reason FROM ev_work WHERE work_id = ?', ctx.workId)).toEqual({
    state: 'PENDING',
    claim_token: null,
    wait_reason: 'BUDGET_CONFIGURATION_REQUIRED',
  });
  expect(ctx.repository.claimDueModelEvaluation(ctx.nowMs + 1, randomUUID(), ctx.nowMs + 30_001)).toBeNull();
  ctx.settings.configure({ mode: 'BOUNDED_AUTO', remoteAttemptBudget: 1 });
  ctx.repository.configureProgramme({
    programmeId: ctx.programmeId,
    expectedRevision: ctx.repository.findProgramme('user')!.revision,
    canLearn: true,
    safetyCommandId: null,
    safetyFingerprint: null,
    nowMs: ctx.nowMs + 2,
  });
  const nextToken = randomUUID();
  expect(ctx.repository.claimDueModelEvaluation(ctx.nowMs + 2, nextToken, ctx.nowMs + 30_002)).toBe(ctx.workId);
  expect(ctx.repository.modelCallBudget(ctx.workId, nextToken, 1, ctx.nowMs + 2)).toBe('READY');
});

it('defers an exhausted budget to the next UTC day and keeps the claim free', () => {
  const ctx = preparedWork(1, 'SELECT');
  const attemptId = randomUUID();
  ctx.repository.reserveModelAttempt(
    {
      attemptId,
      workId: ctx.workId,
      claimToken: ctx.claimToken,
      unitKey: 'unit',
      arm: 'SHARED',
      ownerKind: 'EV_WORK' as const,
      callKind: 'QUERY_EMBEDDING',
      roundNo: 1,
      ordinal: 1,
      profileId: 'embedding',
      profileGeneration: 2,
      permissionId: 'evaluation-grant',
      permissionGeneration: 1,
      destinationFingerprint: ctx.fingerprint,
      budgetRevision: ctx.settings.read().budgetRevision,
    },
    ctx.nowMs,
    () => true,
  );
  ctx.repository.sendModelAttempt(attemptId, ctx.claimToken, ctx.nowMs + 1, () => true);
  ctx.repository.settleModelAttempt({
    attemptId,
    state: 'COMPLETED',
    inputTokens: 1,
    outputTokens: null,
    latencyMs: 1,
    errorCode: null,
    nowMs: ctx.nowMs + 2,
  });
  expect(
    ctx.repository.saveModelSelectionCut({
      workId: ctx.workId,
      claimToken: ctx.claimToken,
      ordinal: 0,
      baselineSelectionJson: '{}',
      candidateSelectionJson: '{}',
      baselineRemainingMs: 1000,
      candidateRemainingMs: 1000,
      dependencies: [],
      nowMs: ctx.nowMs + 3,
    }),
  ).toBe(true);
  const nextToken = randomUUID();
  expect(ctx.repository.claimDueModelEvaluation(ctx.nowMs + 3, nextToken, ctx.nowMs + 30_003)).toBe(ctx.workId);
  expect(ctx.repository.modelCallBudget(ctx.workId, nextToken, 1, ctx.nowMs + 3)).toBe('WAIT_NEXT_DAY');
  expect(ctx.repository.deferModelStep(ctx.workId, nextToken, 'WAIT_NEXT_DAY', ctx.nowMs + 3)).toBe(true);
  const tomorrow = Date.UTC(2026, 8, 18);
  expect(ctx.db.get('SELECT state, claim_token, next_due_at_ms FROM ev_work WHERE work_id = ?', ctx.workId)).toEqual({
    state: 'PENDING',
    claim_token: null,
    next_due_at_ms: tomorrow,
  });
  expect(ctx.repository.claimDueModelEvaluation(tomorrow - 1, randomUUID(), tomorrow + 30_000)).toBeNull();
  const tomorrowToken = randomUUID();
  expect(ctx.repository.claimDueModelEvaluation(tomorrow, tomorrowToken, tomorrow + 30_000)).toBe(ctx.workId);
  expect(ctx.repository.modelCallBudget(ctx.workId, tomorrowToken, 1, tomorrow)).toBe('READY');
  expect(ctx.db.get('SELECT budget_attempts FROM ev_programme WHERE programme_id = ?', ctx.programmeId)).toEqual({ budget_attempts: 1 });
});

it('closes an expired sent claim as unknown without putting it back on the due queue', () => {
  const ctx = preparedWork(1);
  const attemptId = randomUUID();
  ctx.repository.reserveModelAttempt(
    {
      attemptId,
      workId: ctx.workId,
      claimToken: ctx.claimToken,
      unitKey: 'unit',
      arm: 'SHARED',
      ownerKind: 'EV_WORK' as const,
      callKind: 'QUERY_EMBEDDING',
      roundNo: 1,
      ordinal: 1,
      profileId: 'embedding',
      profileGeneration: 2,
      permissionId: 'evaluation-grant',
      permissionGeneration: 1,
      destinationFingerprint: ctx.fingerprint,
      budgetRevision: ctx.settings.read().budgetRevision,
    },
    ctx.nowMs,
    () => true,
  );
  ctx.repository.sendModelAttempt(attemptId, ctx.claimToken, ctx.nowMs + 1, () => true);
  expect(ctx.repository.recoverExpiredEvaluationClaims(ctx.nowMs + 60_001)).toBe(1);
  expect(ctx.db.get('SELECT state, claim_token FROM ev_work WHERE work_id = ?', ctx.workId)).toEqual({ state: 'FAILED', claim_token: null });
  expect(ctx.db.get('SELECT state, error_code FROM ev_model_attempts WHERE attempt_id = ?', attemptId)).toEqual({
    state: 'UNKNOWN',
    error_code: 'UNKNOWN_ATTEMPT',
  });
  expect(ctx.db.get('SELECT state, result_json FROM ev_evaluations')).toEqual({
    state: 'INSUFFICIENT',
    result_json: '{"reasonCode":"UNKNOWN_ATTEMPT"}',
  });
  expect(ctx.repository.claimDueEvaluation(ctx.nowMs + 120_000, randomUUID(), ctx.nowMs + 150_000)).toBeNull();
});

it('does not send again when a completed model response is lost before the stage commits', () => {
  const ctx = preparedWork(1);
  const attemptId = randomUUID();
  ctx.repository.reserveModelAttempt(
    {
      attemptId,
      workId: ctx.workId,
      claimToken: ctx.claimToken,
      unitKey: 'unit',
      arm: 'SHARED',
      ownerKind: 'EV_WORK' as const,
      callKind: 'QUERY_EMBEDDING',
      roundNo: 1,
      ordinal: 1,
      profileId: 'embedding',
      profileGeneration: 2,
      permissionId: 'evaluation-grant',
      permissionGeneration: 1,
      destinationFingerprint: ctx.fingerprint,
      budgetRevision: ctx.settings.read().budgetRevision,
    },
    ctx.nowMs,
    () => true,
  );
  ctx.repository.sendModelAttempt(attemptId, ctx.claimToken, ctx.nowMs + 1, () => true);
  ctx.repository.settleModelAttempt({
    attemptId,
    state: 'COMPLETED',
    inputTokens: 17,
    outputTokens: null,
    latencyMs: 12,
    errorCode: null,
    nowMs: ctx.nowMs + 2,
  });
  expect(ctx.repository.recoverExpiredEvaluationClaims(ctx.nowMs + 60_001)).toBe(1);
  expect(ctx.db.get('SELECT state FROM ev_model_attempts WHERE attempt_id = ?', attemptId)).toEqual({ state: 'COMPLETED' });
  expect(ctx.db.get('SELECT state FROM ev_work WHERE work_id = ?', ctx.workId)).toEqual({ state: 'FAILED' });
  expect(ctx.db.get('SELECT invalidation_reason FROM ev_evaluation_units WHERE unit_id = ?', 'unit')).toEqual({ invalidation_reason: 'UNKNOWN_ATTEMPT' });
  expect(ctx.db.get('SELECT budget_attempts FROM ev_programme')).toEqual({ budget_attempts: 1 });
});

it('closes a failed claimed step after a send while allowing a later step to recover independently', () => {
  const ctx = preparedWork(2);
  const attemptId = randomUUID();
  ctx.repository.reserveModelAttempt(
    {
      attemptId,
      workId: ctx.workId,
      claimToken: ctx.claimToken,
      unitKey: 'unit',
      arm: 'SHARED',
      ownerKind: 'EV_WORK' as const,
      callKind: 'QUERY_EMBEDDING',
      roundNo: 1,
      ordinal: 1,
      profileId: 'embedding',
      profileGeneration: 2,
      permissionId: 'evaluation-grant',
      permissionGeneration: 1,
      destinationFingerprint: ctx.fingerprint,
      budgetRevision: ctx.settings.read().budgetRevision,
    },
    ctx.nowMs,
    () => true,
  );
  ctx.repository.sendModelAttempt(attemptId, ctx.claimToken, ctx.nowMs + 1, () => true);
  ctx.repository.failEvaluationClaim(ctx.workId, ctx.claimToken, ctx.nowMs + 2, 'TRANSPORT_FAILED');
  expect(ctx.db.get('SELECT state FROM ev_work WHERE work_id = ?', ctx.workId)).toEqual({ state: 'FAILED' });
  expect(ctx.db.get('SELECT state FROM ev_model_attempts WHERE attempt_id = ?', attemptId)).toEqual({ state: 'UNKNOWN' });

  const next = preparedWork(2);
  const oldAttemptId = randomUUID();
  next.repository.reserveModelAttempt(
    {
      attemptId: oldAttemptId,
      workId: next.workId,
      claimToken: next.claimToken,
      unitKey: 'unit',
      arm: 'SHARED',
      ownerKind: 'EV_WORK' as const,
      callKind: 'QUERY_EMBEDDING',
      roundNo: 1,
      ordinal: 1,
      profileId: 'embedding',
      profileGeneration: 2,
      permissionId: 'evaluation-grant',
      permissionGeneration: 1,
      destinationFingerprint: next.fingerprint,
      budgetRevision: next.settings.read().budgetRevision,
    },
    next.nowMs,
    () => true,
  );
  next.repository.sendModelAttempt(oldAttemptId, next.claimToken, next.nowMs + 1, () => true);
  next.repository.settleModelAttempt({
    attemptId: oldAttemptId,
    state: 'COMPLETED',
    inputTokens: 1,
    outputTokens: null,
    latencyMs: 1,
    errorCode: null,
    nowMs: next.nowMs + 2,
  });
  next.db.run(`UPDATE ev_work SET next_step = 'RERANK_BASELINE' WHERE work_id = ?`, next.workId);
  expect(next.repository.recoverExpiredEvaluationClaims(next.nowMs + 60_001)).toBe(1);
  expect(next.db.get('SELECT state FROM ev_work WHERE work_id = ?', next.workId)).toEqual({ state: 'PENDING' });
});

it('resumes the next QA qualification case without replaying a completed earlier case', () => {
  const ctx = preparedWork(5);
  expect(ctx.repository.modelQualificationAttemptOffset(ctx.workId, 'unit')).toBe(0);
  ctx.db.run(
    `INSERT INTO uc_cognition_model_profiles (
       profile_id, model_role, adapter_kind, endpoint_url, model_id, destination_json,
       credential_ref, credential_fingerprint, limits_json, capability_fingerprint,
       state, generation, created_at_ms, updated_at_ms
     ) SELECT 'llm', 'LLM', adapter_kind, endpoint_url, model_id, destination_json,
              NULL, NULL, '{"kind":"LLM","inputBudgetTokens":1000,"outputBudgetTokens":100,"timeoutMs":30000}',
              NULL, 'verified', 2, created_at_ms, updated_at_ms
       FROM uc_cognition_model_profiles WHERE profile_id = 'embedding'`,
  );
  const progress = (nextCaseIndex: number) => JSON.stringify({ nextCaseIndex });
  ctx.db.run(`UPDATE ev_work SET next_step = 'QUALIFY_CANDIDATE', qualification_progress_json = ? WHERE work_id = ?`, progress(0), ctx.workId);
  const first = randomUUID();
  const identity = (attemptId: string, claimToken: string, ordinal: number) => ({
    attemptId,
    workId: ctx.workId,
    claimToken,
    unitKey: 'unit',
    arm: 'QUALIFICATION' as const,
    ownerKind: 'EV_WORK' as const,
    callKind: 'QA_QUALIFICATION' as const,
    roundNo: 1,
    ordinal,
    profileId: 'llm',
    profileGeneration: 2,
    permissionId: 'evaluation-grant',
    permissionGeneration: 1,
    destinationFingerprint: ctx.fingerprint,
    budgetRevision: ctx.settings.read().budgetRevision,
  });
  ctx.repository.reserveModelAttempt(identity(first, ctx.claimToken, 1), ctx.nowMs, () => true);
  ctx.repository.sendModelAttempt(first, ctx.claimToken, ctx.nowMs + 1, () => true);
  ctx.repository.settleModelAttempt({
    attemptId: first,
    state: 'COMPLETED',
    inputTokens: 5,
    outputTokens: 3,
    latencyMs: 4,
    errorCode: null,
    nowMs: ctx.nowMs + 2,
  });
  expect(ctx.repository.modelQualificationAttemptOffset(ctx.workId, 'unit')).toBe(1);
  expect(ctx.repository.advanceModelQualification(ctx.workId, ctx.claimToken, progress(1), ctx.nowMs + 3)).toBe(true);
  const nextToken = randomUUID();
  expect(ctx.repository.claimDueModelEvaluation(ctx.nowMs + 4, nextToken, ctx.nowMs + 60_004)).toBe(ctx.workId);
  expect(ctx.repository.recoverExpiredEvaluationClaims(ctx.nowMs + 60_005)).toBe(1);
  expect(ctx.db.get('SELECT state FROM ev_work WHERE work_id = ?', ctx.workId)).toEqual({ state: 'PENDING' });
  const thirdToken = randomUUID();
  expect(ctx.repository.claimDueModelEvaluation(ctx.nowMs + 120_006, thirdToken, ctx.nowMs + 180_006)).toBe(ctx.workId);
  const second = randomUUID();
  ctx.repository.reserveModelAttempt(identity(second, thirdToken, 2), ctx.nowMs + 120_007, () => true);
  expect(ctx.repository.recoverExpiredEvaluationClaims(ctx.nowMs + 180_007)).toBe(1);
  expect(ctx.db.get('SELECT state FROM ev_work WHERE work_id = ?', ctx.workId)).toEqual({ state: 'FAILED' });
  expect(ctx.db.get('SELECT state FROM ev_model_attempts WHERE attempt_id = ?', first)).toEqual({ state: 'COMPLETED' });
  expect(ctx.db.get('SELECT state FROM ev_model_attempts WHERE attempt_id = ?', second)).toEqual({ state: 'UNKNOWN' });
});

it('clears a prior budget wait when QA qualification starts and advances', () => {
  const ctx = preparedWork(2, 'SELECT');
  const progress = (nextCaseIndex: number) => JSON.stringify({ nextCaseIndex });
  ctx.db.run(`UPDATE ev_work SET next_step = 'QA_CANDIDATE', wait_reason = 'WAIT_NEXT_DAY' WHERE work_id = ?`, ctx.workId);
  expect(ctx.repository.beginModelQualification(ctx.workId, ctx.claimToken, progress(0), ctx.nowMs + 1)).toBe(true);
  expect(ctx.db.get('SELECT state, next_step, wait_reason FROM ev_work WHERE work_id = ?', ctx.workId)).toEqual({
    state: 'PENDING',
    next_step: 'QUALIFY_CANDIDATE',
    wait_reason: null,
  });
  const nextToken = randomUUID();
  expect(ctx.repository.claimDueModelEvaluation(ctx.nowMs + 2, nextToken, ctx.nowMs + 60_002)).toBe(ctx.workId);
  ctx.db.run(`UPDATE ev_work SET wait_reason = 'WAIT_NEXT_DAY' WHERE work_id = ?`, ctx.workId);
  expect(ctx.repository.advanceModelQualification(ctx.workId, nextToken, progress(1), ctx.nowMs + 3)).toBe(true);
  expect(ctx.db.get('SELECT state, next_step, wait_reason FROM ev_work WHERE work_id = ?', ctx.workId)).toEqual({
    state: 'PENDING',
    next_step: 'QUALIFY_CANDIDATE',
    wait_reason: null,
  });
});

it('preserves QA benchmark execution time across claims without charging time spent queued', async () => {
  const ctx = preparedWork(4, 'SELECT');
  const selectedSource = {
    sourceId: 'source',
    sourceRevisionId: 'source-revision',
    evidenceSpanId: 'span',
    commandSourceId: 'command-source',
    commandSourceRevisionId: 'command-revision',
    agentRegistrationId: 'agent',
    maxItems: 10,
    outputBudgetChars: 4_000,
    expiresAtMs: ctx.nowMs + 20 * 86_400_000,
  };
  const selectionJson = JSON.stringify({
    retrievalTrace: { lexicalState: 'USED', vectorState: 'DISABLED_INDEX', relationState: 'NOT_USED_NO_MATCHES', rerankState: 'DISABLED_PROFILE' },
  });
  ctx.db.run(
    `UPDATE ev_evaluation_units SET refs_json = ?, baseline_selection_json = ?, candidate_selection_json = ?,
       baseline_remaining_ms = 100, candidate_remaining_ms = 100 WHERE evaluation_id = ?`,
    JSON.stringify({ feedbackRefs: [], runIds: [], controlledInput: selectedSource }),
    selectionJson,
    selectionJson,
    ctx.evaluationId,
  );
  ctx.db.run(
    `UPDATE ev_work SET next_step = 'QUALIFY_CANDIDATE', qualification_progress_json = ? WHERE work_id = ?`,
    JSON.stringify({
      bindingDigest: 'a'.repeat(64),
      modelIdentityKind: 'IMMUTABLE_REVISION',
      mode: 'L1V0N0R0',
      policyPayloadDigest: behaviorPolicyDigest({ ...BASELINE_BEHAVIOR_BUNDLE, context: { ...BASELINE_BEHAVIOR_BUNDLE.context, optionalBudgetPercent: 75 } }),
      nextCaseIndex: 0,
      providerFingerprint: null,
      remainingExecutionBudgetMs: 200,
    }),
    ctx.workId,
  );
  let nowMs = ctx.nowMs + 1;
  vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
  const runCase = vi.fn(async () => {
    await new Promise((resolve) => setTimeout(resolve, 3));
    return 'same-artifact';
  });
  const save = vi.fn();
  const modelWork = new EvolutionModelWork(
    ctx.repository,
    { runFeedback: { resolveControlledContextSource: () => ({ agentRegistrationId: 'agent' }) }, isSourceRevisionAvailable: () => true } as never,
    {} as never,
    {
      evaluationInputRef: () => ({ sourceId: selectedSource.sourceId, sourceRevisionId: selectedSource.sourceRevisionId, agentRegistrationId: 'agent' }),
      evaluationQaPlan: () => ({
        state: 'READY',
        bindingDigest: 'a'.repeat(64),
        modelIdentityKind: 'IMMUTABLE_REVISION',
        profileRef: { profileId: 'llm', generation: 1 },
        timeoutMs: 200,
        caseCount: 2,
      }),
      runEvaluationQualificationCase: runCase,
      saveEvaluationQualification: save,
    } as never,
    {
      checkEligibility: () => ({ eligible: true, matchedGrants: [{ permissionId: 'analysis', generation: 1 }] }),
    } as never,
    'user',
    {} as never,
    {} as never,
    { effectiveScope: () => ({ maxCadence: 'QUIET', maxExpressionDepth: 'COMPACT', allowAutoApply: false, interventionBudgetRevision: 1 }) } as never,
    { read: () => null } as never,
  );
  try {
    await modelWork.executeClaim(
      { ownerId: modelWork.participantId, workId: ctx.workId, claimToken: ctx.claimToken, leaseUntilMs: ctx.nowMs + 60_000, deadlineMs: ctx.nowMs + 60_000 },
      new AbortController().signal,
    );
    const first = ctx.db.get<{ qualification_progress_json: string }>('SELECT qualification_progress_json FROM ev_work WHERE work_id = ?', ctx.workId);
    expect(first).toBeDefined();
    const progress = JSON.parse(first!.qualification_progress_json) as { nextCaseIndex: number; remainingExecutionBudgetMs: number };
    expect(progress.nextCaseIndex).toBe(1);
    expect(progress.remainingExecutionBudgetMs).toBeGreaterThan(0);
    expect(progress.remainingExecutionBudgetMs).toBeLessThan(200);
    nowMs += 86_400_000;
    const claimToken = randomUUID();
    expect(ctx.repository.claimDueModelEvaluation(nowMs, claimToken, nowMs + 60_000)).toBe(ctx.workId);
    await modelWork.executeClaim(
      { ownerId: modelWork.participantId, workId: ctx.workId, claimToken, leaseUntilMs: nowMs + 60_000, deadlineMs: nowMs + 60_000 },
      new AbortController().signal,
    );
    expect(runCase).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenCalledTimes(1);
    expect(ctx.db.get('SELECT next_step, qualification_progress_json FROM ev_work WHERE work_id = ?', ctx.workId)).toEqual({
      next_step: 'QA_CANDIDATE',
      qualification_progress_json: null,
    });
  } finally {
    vi.restoreAllMocks();
  }
});

it('does not save a ready preview that finishes after the remaining Context deadline', async () => {
  const ctx = preparedWork(4, 'SELECT');
  const controlled = {
    sourceId: 'source',
    sourceRevisionId: 'source-revision',
    evidenceSpanId: 'span',
    commandSourceId: 'command-source',
    commandSourceRevisionId: 'command-revision',
    agentRegistrationId: 'agent',
    maxItems: 10,
    outputBudgetChars: 4_000,
    expiresAtMs: ctx.nowMs + 86_400_000,
  };
  const selectionJson = JSON.stringify({ candidateRefs: [], retrievalTrace: { rerankState: 'DISABLED_POLICY' } });
  ctx.db.run(
    `UPDATE ev_evaluation_units SET refs_json = ?, baseline_selection_json = ?, candidate_selection_json = ?,
       baseline_remaining_ms = 5, candidate_remaining_ms = 5 WHERE evaluation_id = ?`,
    JSON.stringify({ feedbackRefs: [], runIds: [], controlledInput: controlled }),
    selectionJson,
    selectionJson,
    ctx.evaluationId,
  );
  ctx.db.run(`UPDATE ev_work SET next_step = 'QA_BASELINE' WHERE work_id = ?`, ctx.workId);
  vi.spyOn(Date, 'now').mockReturnValue(ctx.nowMs + 1);
  const modelWork = new EvolutionModelWork(
    ctx.repository,
    { runFeedback: { resolveControlledContextSource: () => ({ agentRegistrationId: 'agent' }) }, isSourceRevisionAvailable: () => true } as never,
    {} as never,
    {
      evaluationInputRef: () => ({ sourceId: controlled.sourceId, sourceRevisionId: controlled.sourceRevisionId, agentRegistrationId: 'agent' }),
      evaluationQaPlan: () => ({ state: 'NOT_REQUIRED' }),
      previewEvaluationArm: async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        return { state: 'READY', content: 'late result', answerKind: 'EVIDENCE_LIST_ONLY', revisionIds: [], ordinaryChars: 11, evidenceSources: [] };
      },
    } as never,
    { checkEligibility: () => ({ eligible: true, matchedGrants: [{ permissionId: 'analysis', generation: 1 }] }) } as never,
    'user',
    {} as never,
    {} as never,
    { effectiveScope: () => ({ maxCadence: 'QUIET', maxExpressionDepth: 'COMPACT', allowAutoApply: false, interventionBudgetRevision: 1 }) } as never,
    { read: () => null } as never,
  );
  try {
    await modelWork.executeClaim(
      { ownerId: modelWork.participantId, workId: ctx.workId, claimToken: ctx.claimToken, leaseUntilMs: ctx.nowMs + 60_000, deadlineMs: ctx.nowMs + 60_000 },
      new AbortController().signal,
    );
    expect(ctx.db.get('SELECT baseline_result_json, invalidation_reason FROM ev_evaluation_units WHERE evaluation_id = ?', ctx.evaluationId)).toEqual({
      baseline_result_json: null,
      invalidation_reason: 'CONTEXT_DEADLINE_EXCEEDED',
    });
    expect(ctx.db.get('SELECT next_step FROM ev_work WHERE work_id = ?', ctx.workId)).toEqual({ next_step: 'SETTLE' });
  } finally {
    vi.restoreAllMocks();
  }
});

it('queues remote shadow frames in the same model work row and reopens it for the next frame', () => {
  const ctx = preparedWork(3, 'SELECT');
  ctx.db.run(`UPDATE ev_evaluations SET state = 'PASS' WHERE evaluation_id = ?`, ctx.evaluationId);
  ctx.db.run(`UPDATE ev_work SET state = 'COMPLETED', claim_token = NULL, lease_until_ms = NULL WHERE work_id = ?`, ctx.workId);
  const shadowId = randomUUID();
  ctx.repository.startContextShadow({
    shadowId,
    programmeId: ctx.programmeId,
    candidateId: ctx.candidateId,
    sourceEvaluationId: ctx.evaluationId,
    baselineCandidateId: null,
    baselineEvaluationId: null,
    baselinePolicyRevision: ctx.repository.policyState(ctx.programmeId, BEHAVIOR_POLICY_SLOT).revision,
    baselineBudgetPercent: 100,
    baselineContextPolicy: BASELINE_BEHAVIOR_BUNDLE.context,
    remote: true,
    nowMs: ctx.nowMs,
    validUntilMs: ctx.nowMs + 86_400_000,
    restoreEpoch: 0,
  });
  const capture = (index: number) =>
    ctx.repository.captureContextShadowFrame({
      programmeId: ctx.programmeId,
      runId: `run-${index}`,
      packId: `pack-${index}`,
      baselineCandidateId: null,
      baselineEvaluationId: null,
      dependencies: [],
      nowMs: ctx.nowMs + index,
    });
  capture(1);
  const workId = `evaluation:${shadowId}`;
  expect(ctx.db.get('SELECT state, next_step, current_unit_ordinal FROM ev_work WHERE work_id = ?', workId)).toEqual({
    state: 'PENDING',
    next_step: 'SELECT',
    current_unit_ordinal: 0,
  });
  const claimToken = randomUUID();
  expect(ctx.repository.claimDueModelEvaluation(ctx.nowMs + 1, claimToken, ctx.nowMs + 30_000)).toBe(workId);
  expect(ctx.repository.modelEvaluationStep(workId, claimToken, ctx.nowMs + 1)?.mode).toBe('SHADOW');
  ctx.db.run(`UPDATE ev_evaluation_units SET candidate_result_json = '{}' WHERE evaluation_id = ? AND ordinal = 0`, shadowId);
  expect(ctx.repository.finishShadowBatch(workId, claimToken, ctx.nowMs + 2)).toBe(true);
  capture(3);
  expect(ctx.db.get('SELECT state, next_step, current_unit_ordinal FROM ev_work WHERE work_id = ?', workId)).toEqual({
    state: 'PENDING',
    next_step: 'SELECT',
    current_unit_ordinal: 1,
  });
  expect(ctx.db.get('SELECT COUNT(*) AS count FROM ev_work WHERE evaluation_id = ?', shadowId)).toEqual({ count: 1 });
  const secondClaim = randomUUID();
  expect(ctx.repository.claimDueModelEvaluation(ctx.nowMs + 3, secondClaim, ctx.nowMs + 30_003)).toBe(workId);
  const attemptId = randomUUID();
  ctx.repository.reserveModelAttempt(
    {
      attemptId,
      workId,
      claimToken: secondClaim,
      unitKey: 'run-3',
      arm: 'SHARED',
      ownerKind: 'EV_WORK' as const,
      callKind: 'QUERY_EMBEDDING',
      roundNo: 1,
      ordinal: 1,
      profileId: 'embedding',
      profileGeneration: 2,
      permissionId: 'evaluation-grant',
      permissionGeneration: 1,
      destinationFingerprint: ctx.fingerprint,
      budgetRevision: ctx.settings.read().budgetRevision,
    },
    ctx.nowMs + 4,
    () => true,
  );
  ctx.repository.sendModelAttempt(attemptId, secondClaim, ctx.nowMs + 5, () => true);
  ctx.repository.failEvaluationClaim(workId, secondClaim, ctx.nowMs + 6, 'MODEL_FAILURE');
  expect(ctx.db.get('SELECT state FROM ev_observations WHERE observation_id = ?', shadowId)).toEqual({ state: 'INCONCLUSIVE' });
  expect(JSON.parse(ctx.db.get<{ result_json: string }>('SELECT result_json FROM ev_evaluations WHERE evaluation_id = ?', shadowId)!.result_json)).toEqual({
    reasonCode: 'UNKNOWN_ATTEMPT',
  });
  expect(ctx.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', shadowId)).toEqual({ state: 'INSUFFICIENT' });
});

it.each(['PENDING', 'CLAIMED'] as const)('settles an expired remote shadow with %s work and preserves unknown attempts', (workState) => {
  const ctx = preparedWork(3, 'SELECT');
  ctx.db.run(`UPDATE ev_evaluations SET state = 'PASS' WHERE evaluation_id = ?`, ctx.evaluationId);
  ctx.db.run(`UPDATE ev_work SET state = 'COMPLETED', claim_token = NULL, lease_until_ms = NULL WHERE work_id = ?`, ctx.workId);
  const shadowId = randomUUID();
  ctx.repository.startContextShadow({
    shadowId,
    programmeId: ctx.programmeId,
    candidateId: ctx.candidateId,
    sourceEvaluationId: ctx.evaluationId,
    baselineCandidateId: null,
    baselineEvaluationId: null,
    baselinePolicyRevision: 0,
    baselineBudgetPercent: 100,
    baselineContextPolicy: BASELINE_BEHAVIOR_BUNDLE.context,
    remote: true,
    nowMs: ctx.nowMs,
    validUntilMs: ctx.nowMs + 10,
    restoreEpoch: 0,
  });
  ctx.repository.captureContextShadowFrame({
    programmeId: ctx.programmeId,
    runId: 'expiring-run',
    packId: 'expiring-pack',
    baselineCandidateId: null,
    baselineEvaluationId: null,
    dependencies: [],
    nowMs: ctx.nowMs + 1,
  });
  const workId = `evaluation:${shadowId}`;
  if (workState === 'CLAIMED') {
    const claimToken = randomUUID();
    expect(ctx.repository.claimDueModelEvaluation(ctx.nowMs + 2, claimToken, ctx.nowMs + 30_000)).toBe(workId);
    const attemptId = randomUUID();
    ctx.repository.reserveModelAttempt(
      {
        attemptId,
        workId,
        claimToken,
        unitKey: 'expiring-run',
        arm: 'SHARED',
        ownerKind: 'EV_WORK' as const,
        callKind: 'QUERY_EMBEDDING',
        roundNo: 1,
        ordinal: 1,
        profileId: 'embedding',
        profileGeneration: 2,
        permissionId: 'evaluation-grant',
        permissionGeneration: 1,
        destinationFingerprint: ctx.fingerprint,
        budgetRevision: ctx.settings.read().budgetRevision,
      },
      ctx.nowMs + 3,
      () => true,
    );
    ctx.repository.sendModelAttempt(attemptId, claimToken, ctx.nowMs + 4, () => true);
  }
  expect(ctx.repository.settleDueShadows(ctx.programmeId, ctx.nowMs + 10)).toBe(1);
  expect(ctx.db.get('SELECT state FROM ev_work WHERE work_id = ?', workId)).toEqual({ state: 'CANCELLED' });
  expect(ctx.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', shadowId)).toEqual({ state: 'INSUFFICIENT' });
  expect(ctx.db.get('SELECT state FROM ev_observations WHERE observation_id = ?', shadowId)).toEqual({ state: 'INCONCLUSIVE' });
  expect(
    JSON.parse(ctx.db.get<{ result_json: string }>('SELECT result_json FROM ev_evaluations WHERE evaluation_id = ?', shadowId)!.result_json),
  ).toMatchObject({
    reasonCode: 'SHADOW_OBSERVATION_ONLY',
    total: 1,
    evaluable: 0,
    technicalViolations: 0,
    unknown: 1,
    unjudged: 1,
  });
  expect(ctx.db.get('SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE evaluation_id = ? AND candidate_result_json IS NULL', shadowId)).toEqual({
    count: 1,
  });
  expect(ctx.db.get('SELECT COUNT(*) AS count FROM ev_model_attempts WHERE work_id = ? AND state = ?', workId, 'UNKNOWN')).toEqual({
    count: workState === 'CLAIMED' ? 1 : 0,
  });
});

it('stops accepting remote shadow frames at fifty and settles the unevaluated tail honestly', () => {
  const ctx = preparedWork(3, 'SELECT');
  ctx.db.run(`UPDATE ev_evaluations SET state = 'PASS' WHERE evaluation_id = ?`, ctx.evaluationId);
  ctx.db.run(`UPDATE ev_work SET state = 'COMPLETED', claim_token = NULL, lease_until_ms = NULL WHERE work_id = ?`, ctx.workId);
  const shadowId = randomUUID();
  ctx.repository.startContextShadow({
    shadowId,
    programmeId: ctx.programmeId,
    candidateId: ctx.candidateId,
    sourceEvaluationId: ctx.evaluationId,
    baselineCandidateId: null,
    baselineEvaluationId: null,
    baselinePolicyRevision: 0,
    baselineBudgetPercent: 100,
    baselineContextPolicy: BASELINE_BEHAVIOR_BUNDLE.context,
    remote: true,
    nowMs: ctx.nowMs,
    validUntilMs: ctx.nowMs + 7 * 86_400_000,
    restoreEpoch: 0,
  });
  for (let index = 0; index < 51; index += 1) {
    ctx.repository.captureContextShadowFrame({
      programmeId: ctx.programmeId,
      runId: `run-${index}`,
      packId: `pack-${index}`,
      baselineCandidateId: null,
      baselineEvaluationId: null,
      dependencies: [],
      nowMs: ctx.nowMs + index + 1,
    });
  }
  expect(ctx.db.get('SELECT observed_unit_count FROM ev_observations WHERE observation_id = ?', shadowId)).toEqual({ observed_unit_count: 50 });
  expect(ctx.repository.settleDueShadows(ctx.programmeId, ctx.nowMs + 52)).toBe(1);
  expect(ctx.db.get('SELECT state FROM ev_evaluations WHERE evaluation_id = ?', shadowId)).toEqual({ state: 'INSUFFICIENT' });
  expect(ctx.db.get('SELECT COUNT(*) AS count FROM ev_evaluation_units WHERE evaluation_id = ?', shadowId)).toEqual({ count: 50 });
  expect(ctx.db.get('SELECT state FROM ev_work WHERE evaluation_id = ?', shadowId)).toEqual({ state: 'CANCELLED' });
});
