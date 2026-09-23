import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExternalEvidenceQueryPlan } from '../../modules/cognition/external-evidence-query-plan.js';
import type { EvidenceGapRecord } from '../../modules/cognition/evidence-gap-contract.js';
import { evidenceGapSourceCutDigest } from '../../modules/cognition/evidence-gap-digest.js';
import type { ExternalSearchAuthorization } from '../../modules/data-lifecycle/external-search-authorization.js';
import type { ExternalSearchProfile } from '../../modules/user-control/external-search-profile-contract.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';
import { ExternalEvidenceSearchConflict, SqliteSourceExternalSearchRepository } from './source-external-search-repository.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

const nowMs = Date.UTC(2026, 8, 23, 3, 0, 0);
const digest = (character: string) => character.repeat(64);
const searchSnapshot = (attempt: { roundOrdinal: number; requestDigest: string }) => ({
  planId: 'plan-1',
  roundOrdinal: attempt.roundOrdinal,
  queryDigest: attempt.requestDigest,
  maxResults: 5 as const,
});

function fixture() {
  const database = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  runMigrations(database, defaultMigrationsDir);
  database.run("INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)");
  return { database, repository: new SqliteSourceExternalSearchRepository(database) };
}

function profile(input: { remainingCredits?: number; slotCount?: 1 | 2 | 3 } = {}): ExternalSearchProfile {
  return {
    profileId: randomUUID(),
    generation: 1,
    restoreEpoch: 0,
    enabled: true,
    providerAdapterId: 'TAVILY_SEARCH_V1',
    destinationFingerprint: 'sha256:cd7e765e5d792cc49ea23bd65054a5060d32a93ccbb5593260f30399bfc833ce',
    searchDepth: 'BASIC',
    topic: 'GENERAL',
    fetchEgressClass: 'PUBLIC_HTTPS_SSRF_GUARDED',
    resultHostAllowlist: [],
    redirectPolicy: 'SAME_ORIGIN_ONLY',
    credentialSlots: Array.from({ length: input.slotCount ?? 1 }, (_, index) => ({
      ordinal: index + 1,
      credentialRef: `credential-${index + 1}`,
      quotaPoolRef: 'default' as const,
      status: 'READY' as const,
    })),
    confirmedCreditAllowance: {
      observedAtMs: nowMs - 1_000,
      contractDigest: digest('a'),
      pools: [{ quotaPoolRef: 'default', remainingCredits: input.remainingCredits ?? 1_000, resetAtMs: nowMs + 86_400_000 }],
    },
    automaticSearchDailyLimit: 20,
    automaticSearchMonthlyCreditLimit: 600,
    totalSearchDailyLimit: 25,
    totalSearchMonthlyCreditLimit: 800,
    monthlyReserveCreditFloor: 200,
    maxProviderSendIntents: 2,
    maxSemanticRounds: 2,
    maxResultsPerRound: 5,
    maxFetches: 5,
    fetchRequestDailyLimit: 25,
    byteDailyLimit: 50 * 1024 * 1024,
    knownCostDailyLimitUsd: 0,
    allowUnknownCost: false,
    updatedAtMs: nowMs,
  };
}

function authorization(searchProfile: ExternalSearchProfile): ExternalSearchAuthorization {
  return {
    authorizationId: randomUUID(),
    userId: 'user-1',
    generation: 1,
    state: 'ACTIVE',
    scope: {
      allowedGapTargetKinds: ['USER_REQUEST', 'STANDARD_REQUIREMENT'],
      queryPayloadClass: 'PUBLIC_ABSTRACTED_GAP_V1',
      allowRawUserTerms: false,
      providerApiDestinationFingerprint: searchProfile.destinationFingerprint,
      resultFetchEgressClass: 'PUBLIC_HTTPS_SSRF_GUARDED',
      hostAllowlist: [],
      allowedMediaTypes: ['text/html', 'text/plain', 'application/pdf'],
      maxRepresentationBytes: 1024,
      retentionPolicy: { kind: 'EXCERPT', maxDurationDays: 30 },
      validUntilMs: null,
    },
    scopeDigest: digest('b'),
    searchPermissionId: 'search-grant',
    fetchPermissionId: 'fetch-grant',
    approvalEvidenceSpanId: 'approval-span',
    approvalCommandId: randomUUID(),
    profileId: searchProfile.profileId,
    profileGeneration: searchProfile.generation,
    dataPermissionGeneration: 2,
    deletionGeneration: 0,
    restoreEpoch: 0,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    revokedAtMs: null,
  };
}

function gap(index: number): EvidenceGapRecord {
  return {
    gapId: randomUUID(),
    target: {
      kind: 'USER_REQUEST',
      judgmentRevisionId: `revision-${index}`,
      requirementOrdinal: 0,
      userEvidenceSpanId: `span-${index}`,
      situationDigest: null,
    },
    requirement: {
      role: 'SUPPORT',
      description: 'Independent public evidence',
      requiresObjectiveObservation: false,
      acceptableSourceKindIds: ['WEB'],
      minIndependentGroups: 1,
    },
    applicability: {
      summary: 'Public evidence for this request',
      activities: [],
      objects: [],
      toolsTechnologies: [],
      environments: [],
      audiences: [],
    },
    state: 'OPEN',
    sourceCutDigest: evidenceGapSourceCutDigest([]),
    causalRootRef: `user-request:span-${index}`,
    autoSearchDepth: 0,
    generation: 1,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  };
}

function plan(target: EvidenceGapRecord, automatic = false): ExternalEvidenceQueryPlan {
  return {
    planId: randomUUID(),
    planGeneration: 1,
    parentPlanRef: null,
    gapId: target.gapId,
    gapGeneration: target.generation,
    causalRootRef: target.causalRootRef,
    autoSearchDepth: 0,
    checkpointId: randomUUID(),
    checkpointOrdinal: automatic ? 3 : null,
    rollingSummaryRef: automatic ? randomUUID() : null,
    rollingSummaryDigest: automatic ? digest('f') : null,
    publicQueryApprovalCommandId: automatic ? randomUUID() : null,
    rounds: [
      {
        ordinal: 1,
        publicQuestion: 'What public evidence supports this requirement?',
        maxResults: 5,
        queryDigest: digest('d'),
        prerequisiteRoundRef: null,
        reformulationReason: null,
      },
    ],
    requiredSourceKindIds: ['WEB'],
    excludedSensitiveTerms: [],
    freshnessRequirement: 'CURRENT_PUBLIC_EVIDENCE',
    maxFetches: 5,
    maxProviderSendIntents: 2,
    planVersion: 1,
    deleteGeneration: 0,
    retentionClass: 'LOCAL_PROTECTED_QUERY',
    createdAtMs: nowMs,
    canonicalDigest: digest('e'),
  };
}

function create(
  repository: SqliteSourceExternalSearchRepository,
  searchProfile: ExternalSearchProfile,
  index: number,
  input: { automatic?: boolean; role?: 'SUPPORT' | 'CHALLENGE'; slot?: number; atMs?: number } = {},
) {
  const initial = gap(index);
  const target = input.role === undefined ? initial : { ...initial, requirement: { ...initial.requirement, role: input.role } };
  return repository.createOperation({
    userId: 'user-1',
    gap: target,
    plan: plan(target, input.automatic ?? false),
    profile: searchProfile,
    authorization: authorization(searchProfile),
    credentialSlotOrdinal: input.slot ?? 1,
    maximumFetchBytes: 5 * 1024,
    automatic: input.automatic ?? false,
    nowMs: input.atMs ?? nowMs,
  });
}

function consumeSearchBudget(repository: SqliteSourceExternalSearchRepository, searchProfile: ExternalSearchProfile, index: number): void {
  const operation = create(repository, searchProfile, index, {
    automatic: true,
    slot: index % 2 === 0 ? 1 : 2,
    atMs: nowMs + index,
  });
  const ownerClaim = repository.claimDue(nowMs + index, 1, 10_000)[0]!;
  const claim = { operationId: ownerClaim.workId, claimToken: ownerClaim.claimToken, leaseUntilMs: ownerClaim.leaseUntilMs };
  for (const ordinal of [1, 2] as const) {
    const attempt = repository.reserveAttempt({
      claim,
      kind: 'SEARCH',
      roundOrdinal: ordinal,
      resultId: null,
      requestDigest: digest(String(ordinal)),
      destination: { provider: 'TAVILY_SEARCH_V1' },
      reservedBytes: 0,
      nowMs: nowMs + index,
    });
    repository.markSendIntentDurable({ claim, attemptId: attempt.attemptId, inputSnapshot: searchSnapshot(attempt), nowMs: nowMs + index });
    repository.settleAttempt({
      attemptId: attempt.attemptId,
      state: 'SUCCEEDED',
      actualCredits: 1,
      actualBytes: 0,
      knownCostMicrousd: 0,
      responseStatus: 200,
      responseDigest: digest('a'),
      errorCode: null,
      settledAtMs: nowMs + index,
    });
  }
  repository.finishOperation({ claim, status: 'FAILED', reason: 'NO_QUALIFYING_EVIDENCE', resultSetDigest: null, nowMs: nowMs + index });
  expect(repository.read(operation.operationId)).toMatchObject({ status: 'FAILED', sendIntentCount: 2 });
}

describe('SqliteSourceExternalSearchRepository', () => {
  it('rejects query text in the SourceEvidence send snapshot before any send intent', () => {
    const { repository } = fixture();
    const operation = create(repository, profile(), 1);
    const ownerClaim = repository.claimDue(nowMs, 1, 10_000)[0]!;
    const claim = { operationId: ownerClaim.workId, claimToken: ownerClaim.claimToken, leaseUntilMs: ownerClaim.leaseUntilMs };
    const attempt = repository.reserveAttempt({
      claim,
      kind: 'SEARCH',
      roundOrdinal: 1,
      resultId: null,
      requestDigest: digest('f'),
      destination: { provider: 'TAVILY_SEARCH_V1' },
      reservedBytes: 0,
      nowMs,
    });
    const leaked = { ...searchSnapshot(attempt), publicQuestion: 'Private query text' };
    expect(() => repository.markSendIntentDurable({ claim, attemptId: attempt.attemptId, inputSnapshot: leaked, nowMs })).toThrow();
    expect(repository.read(operation.operationId)).toMatchObject({ sendIntentCount: 0 });
    expect(repository.listAttempts(operation.operationId)).toMatchObject([{ state: 'RESERVED' }]);
  });

  it('does not publish a send intent after its product window or provider allowance expires', () => {
    for (const expiredAtMs of [nowMs + 86_400_000, nowMs + 1_001]) {
      const { repository } = fixture();
      const base = profile();
      const searchProfile =
        expiredAtMs === nowMs + 1_001
          ? {
              ...base,
              confirmedCreditAllowance: {
                ...base.confirmedCreditAllowance!,
                pools: [{ ...base.confirmedCreditAllowance!.pools[0]!, resetAtMs: nowMs + 1_000 }],
              },
            }
          : base;
      const operation = create(repository, searchProfile, 1);
      const ownerClaim = repository.claimDue(nowMs, 1, 120_000_000)[0]!;
      const claim = { operationId: ownerClaim.workId, claimToken: ownerClaim.claimToken, leaseUntilMs: ownerClaim.leaseUntilMs };
      const attempt = repository.reserveAttempt({
        claim,
        kind: 'SEARCH',
        roundOrdinal: 1,
        resultId: null,
        requestDigest: digest('a'),
        destination: { provider: 'TAVILY_SEARCH_V1' },
        reservedBytes: 0,
        nowMs,
      });
      expect(() =>
        repository.markSendIntentDurable({ claim, attemptId: attempt.attemptId, inputSnapshot: searchSnapshot(attempt), nowMs: expiredAtMs }),
      ).toThrow(expiredAtMs === nowMs + 1_001 ? 'PROVIDER_ALLOWANCE_STALE' : 'EXTERNAL_SEARCH_BUDGET_STALE');
      expect(repository.read(operation.operationId)).toMatchObject({ sendIntentCount: 0 });
      expect(repository.listAttempts(operation.operationId)).toMatchObject([{ state: 'RESERVED' }]);
    }
  });

  it('reserves one global budget across credential slots and preserves the monthly safety floor', () => {
    const { database, repository } = fixture();
    const searchProfile = profile({ slotCount: 2 });
    for (let index = 0; index < 10; index += 1) consumeSearchBudget(repository, searchProfile, index);
    expect(database.get('SELECT automatic_day_consumed, total_day_consumed FROM se_external_search_budget_buckets')).toEqual({
      automatic_day_consumed: 20,
      total_day_consumed: 20,
    });
    expect(() => create(repository, searchProfile, 11, { automatic: true, slot: 2, atMs: nowMs + 10 })).toThrowError(
      expect.objectContaining<Partial<ExternalEvidenceSearchConflict>>({ code: 'PRODUCT_BUDGET_EXHAUSTED' }),
    );

    const floorProfile = profile({ remainingCredits: 201 });
    const second = fixture();
    expect(() => create(second.repository, floorProfile, 20)).toThrowError(
      expect.objectContaining<Partial<ExternalEvidenceSearchConflict>>({ code: 'PRODUCT_BUDGET_EXHAUSTED' }),
    );
  });

  it('does not reset product monthly consumption at an unverified calendar boundary', () => {
    const { database, repository } = fixture();
    const base = profile();
    const operation = create(repository, base, 101);
    const ownerClaim = repository.claimDue(nowMs, 1, 10_000)[0]!;
    const claim = { operationId: ownerClaim.workId, claimToken: ownerClaim.claimToken, leaseUntilMs: ownerClaim.leaseUntilMs };
    const attempt = repository.reserveAttempt({
      claim,
      kind: 'SEARCH',
      roundOrdinal: 1,
      resultId: null,
      requestDigest: digest('f'),
      destination: { provider: 'TAVILY_SEARCH_V1' },
      reservedBytes: 0,
      nowMs,
    });
    repository.markSendIntentDurable({ claim, attemptId: attempt.attemptId, inputSnapshot: searchSnapshot(attempt), nowMs });
    repository.settleAttempt({
      attemptId: attempt.attemptId,
      state: 'SUCCEEDED',
      actualCredits: 1,
      actualBytes: 0,
      knownCostMicrousd: 0,
      responseStatus: 200,
      responseDigest: digest('a'),
      errorCode: null,
      settledAtMs: nowMs,
    });
    repository.finishOperation({ claim, status: 'COMPLETED', reason: 'RESULTS_COMMITTED', resultSetDigest: null, nowMs });
    expect(repository.read(operation.operationId)?.status).toBe('COMPLETED');
    database.run('UPDATE se_external_search_budget_buckets SET total_month_consumed = 799 WHERE user_id = ?', 'user-1');

    const nextMonth = Date.UTC(2026, 9, 1, 3);
    const refreshed: ExternalSearchProfile = {
      ...base,
      generation: 2,
      confirmedCreditAllowance: {
        observedAtMs: nextMonth,
        contractDigest: digest('b'),
        pools: [{ quotaPoolRef: 'default', remainingCredits: 999, resetAtMs: null }],
      },
    };
    expect(repository.previewBudget({ userId: 'user-1', profile: refreshed, automatic: false, nowMs: nextMonth }).productCreditsRemaining).toBe(1);
    expect(() => create(repository, refreshed, 102, { atMs: nextMonth })).toThrowError(
      expect.objectContaining<Partial<ExternalEvidenceSearchConflict>>({ code: 'PRODUCT_BUDGET_EXHAUSTED' }),
    );
    expect(database.get('SELECT total_month_consumed, total_month_reserved FROM se_external_search_budget_buckets')).toEqual({
      total_month_consumed: 799,
      total_month_reserved: 0,
    });
  });

  it('reconciles yesterday’s reservations before opening a new daily window', () => {
    const { database, repository } = fixture();
    const base = profile();
    create(repository, base, 103);
    const nextDay = nowMs + 86_400_000;
    const refreshed: ExternalSearchProfile = {
      ...base,
      generation: 2,
      confirmedCreditAllowance: {
        observedAtMs: nextDay,
        contractDigest: digest('c'),
        pools: [{ quotaPoolRef: 'default', remainingCredits: 1_000, resetAtMs: null }],
      },
    };
    expect(repository.previewBudget({ userId: 'user-1', profile: refreshed, automatic: false, nowMs: nextDay }).available).toBe(false);
    expect(() => create(repository, refreshed, 104, { atMs: nextDay })).toThrowError(
      expect.objectContaining<Partial<ExternalEvidenceSearchConflict>>({ code: 'EXTERNAL_SEARCH_BUDGET_STALE' }),
    );
    expect(repository.recoverExpiredClaims(nextDay)).toBe(1);
    expect(create(repository, refreshed, 104, { atMs: nextDay }).status).toBe('QUEUED');
    expect(database.get('SELECT total_day_reserved, total_month_reserved FROM se_external_search_budget_buckets')).toEqual({
      total_day_reserved: 2,
      total_month_reserved: 2,
    });
  });

  it('keeps quota-exhausted work across a day boundary and rebooks only its unused send after confirmed recovery', () => {
    const { database, repository } = fixture();
    const initial = profile();
    const operation = create(repository, initial, 105);
    const firstOwner = repository.claimDue(nowMs, 1, 10_000)[0]!;
    const first = { operationId: firstOwner.workId, claimToken: firstOwner.claimToken, leaseUntilMs: firstOwner.leaseUntilMs };
    const firstAttempt = repository.reserveAttempt({
      claim: first,
      kind: 'SEARCH',
      roundOrdinal: 1,
      resultId: null,
      requestDigest: digest('f'),
      destination: { provider: 'TAVILY_SEARCH_V1' },
      reservedBytes: 0,
      nowMs,
    });
    repository.markSendIntentDurable({ claim: first, attemptId: firstAttempt.attemptId, inputSnapshot: searchSnapshot(firstAttempt), nowMs });
    repository.markSent({ attemptId: firstAttempt.attemptId, acceptedInputCut: { roundOrdinal: 1 }, sentAtMs: nowMs });
    repository.settleAttempt({
      attemptId: firstAttempt.attemptId,
      state: 'FAILED_TERMINAL',
      actualCredits: null,
      actualBytes: 0,
      knownCostMicrousd: null,
      responseStatus: 432,
      responseDigest: digest('b'),
      errorCode: 'QUOTA_POOL_EXHAUSTED',
      settledAtMs: nowMs,
    });
    repository.recordSearchOutcome({
      operationId: operation.operationId,
      attemptId: firstAttempt.attemptId,
      code: 'QUOTA_POOL_EXHAUSTED',
      retryAfterMs: null,
      nowMs,
    });
    repository.deferClaim({ claim: first, notBeforeMs: null, waitReason: 'ALL_QUOTA_POOLS_EXHAUSTED', nowMs });
    const nextDay = nowMs + 86_400_000;
    expect(repository.recoverExpiredClaims(nextDay)).toBe(0);
    expect(repository.claimDue(nextDay, 1, 10_000)).toEqual([]);
    const refreshed = {
      ...initial,
      confirmedCreditAllowance: {
        observedAtMs: nextDay,
        contractDigest: digest('c'),
        pools: [{ quotaPoolRef: 'default' as const, remainingCredits: 1_000, resetAtMs: null }],
      },
    };
    repository.recordAllowance('user-1', initial, refreshed.confirmedCreditAllowance);
    expect(repository.resumeQuotaWait('user-1', refreshed, nextDay)).toBe(1);
    const secondOwner = repository.claimDue(nextDay, 1, 10_000)[0]!;
    const second = { operationId: secondOwner.workId, claimToken: secondOwner.claimToken, leaseUntilMs: secondOwner.leaseUntilMs };
    const secondAttempt = repository.reserveAttempt({
      claim: second,
      kind: 'SEARCH',
      roundOrdinal: 1,
      resultId: null,
      requestDigest: digest('f'),
      destination: { provider: 'TAVILY_SEARCH_V1' },
      reservedBytes: 0,
      nowMs: nextDay,
    });
    repository.markSendIntentDurable({ claim: second, attemptId: secondAttempt.attemptId, inputSnapshot: searchSnapshot(secondAttempt), nowMs: nextDay });
    repository.markSent({ attemptId: secondAttempt.attemptId, acceptedInputCut: { roundOrdinal: 1 }, sentAtMs: nextDay });
    repository.settleAttempt({
      attemptId: secondAttempt.attemptId,
      state: 'SUCCEEDED',
      actualCredits: 1,
      actualBytes: 0,
      knownCostMicrousd: null,
      responseStatus: 200,
      responseDigest: digest('d'),
      errorCode: null,
      settledAtMs: nextDay,
    });
    repository.finishOperation({ claim: second, status: 'PARTIAL', reason: 'NO_QUALIFYING_EVIDENCE', resultSetDigest: null, nowMs: nextDay });
    expect(repository.read(operation.operationId)).toMatchObject({ status: 'PARTIAL', sendIntentCount: 2, waitReason: null });
    expect(database.get('SELECT total_day_consumed, total_day_reserved, total_month_consumed FROM se_external_search_budget_buckets')).toEqual({
      total_day_consumed: 1,
      total_day_reserved: 0,
      total_month_consumed: 2,
    });
  });

  it('makes send intent durable before transport and reconciles an expired uncertain claim without replay', () => {
    const { database, repository } = fixture();
    const operation = create(repository, profile(), 1);
    const ownerClaim = repository.claimDue(nowMs, 1, 10_000)[0]!;
    const claim = { operationId: ownerClaim.workId, claimToken: ownerClaim.claimToken, leaseUntilMs: ownerClaim.leaseUntilMs };
    const attempt = repository.reserveAttempt({
      claim,
      kind: 'SEARCH',
      roundOrdinal: 1,
      resultId: null,
      requestDigest: digest('f'),
      destination: { provider: 'TAVILY_SEARCH_V1' },
      reservedBytes: 0,
      nowMs,
    });
    repository.markSendIntentDurable({ claim, attemptId: attempt.attemptId, inputSnapshot: searchSnapshot(attempt), nowMs: nowMs + 1 });
    expect(repository.read(operation.operationId)).toMatchObject({ status: 'SEARCHING', sendIntentCount: 1 });

    expect(repository.recoverExpiredClaims(ownerClaim.leaseUntilMs + 1)).toBe(1);
    expect(repository.read(operation.operationId)).toMatchObject({ status: 'RECONCILING', terminalReason: 'SENT_UNKNOWN' });
    expect(repository.listAttempts(operation.operationId)).toEqual([
      expect.objectContaining({ state: 'SENT_UNKNOWN', errorCode: 'RECOVERED_AFTER_DURABLE_INTENT' }),
    ]);
    expect(repository.claimDue(ownerClaim.leaseUntilMs + 2, 1, 10_000)).toEqual([]);
    expect(database.get('SELECT total_day_consumed, total_day_reserved FROM se_external_search_budget_buckets')).toEqual({
      total_day_consumed: 1,
      total_day_reserved: 0,
    });
  });

  it('releases deleted-plan reservations and conservatively settles an already durable send', () => {
    const { database, repository } = fixture();
    const searchProfile = profile();
    const inFlight = create(repository, searchProfile, 1);
    const queued = create(repository, searchProfile, 2);
    const ownerClaim = repository.claimDue(nowMs, 1, 10_000)[0]!;
    const claim = { operationId: ownerClaim.workId, claimToken: ownerClaim.claimToken, leaseUntilMs: ownerClaim.leaseUntilMs };
    const attempt = repository.reserveAttempt({
      claim,
      kind: 'SEARCH',
      roundOrdinal: 1,
      resultId: null,
      requestDigest: digest('f'),
      destination: { provider: 'TAVILY_SEARCH_V1' },
      reservedBytes: 0,
      nowMs,
    });
    repository.markSendIntentDurable({ claim, attemptId: attempt.attemptId, inputSnapshot: searchSnapshot(attempt), nowMs });
    database.run(
      `UPDATE se_external_search_operations
       SET status = 'INVALIDATED', terminal_reason = 'QUERY_PLAN_INVALIDATED',
           claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL
       WHERE operation_id IN (?, ?)`,
      queued.operationId,
      inFlight.operationId,
    );
    expect(repository.settleInvalidated(nowMs + 1)).toBe(2);
    expect(repository.settleInvalidated(nowMs + 2)).toBe(0);
    expect(repository.listAttempts(inFlight.operationId)).toMatchObject([{ state: 'SENT_UNKNOWN', errorCode: 'QUERY_PLAN_INVALIDATED' }]);
    expect(database.get('SELECT total_day_reserved, total_day_consumed FROM se_external_search_budget_buckets')).toEqual({
      total_day_reserved: 0,
      total_day_consumed: 1,
    });
    expect(database.get('SELECT reserved_credits, consumed_credits FROM se_external_search_pool_usage')).toEqual({
      reserved_credits: 0,
      consumed_credits: 1,
    });
  });

  it('anchors provider remaining credits to the latest confirmed snapshot while retaining the product ledger', () => {
    const { database, repository } = fixture();
    const initial = profile();
    consumeSearchBudget(repository, initial, 0);
    const refreshed: ExternalSearchProfile = {
      ...initial,
      generation: 2,
      confirmedCreditAllowance: {
        observedAtMs: nowMs + 100,
        contractDigest: digest('a'),
        pools: [{ quotaPoolRef: 'default', remainingCredits: 998, resetAtMs: nowMs + 86_400_000 }],
      },
    };
    expect(repository.previewBudget({ userId: 'user-1', profile: refreshed, automatic: false, nowMs: nowMs + 101 })).toMatchObject({
      providerCreditsRemaining: 998,
      productCreditsRemaining: 798,
    });
    create(repository, refreshed, 2, { atMs: nowMs + 101 });
    expect(database.get('SELECT consumed_credits, reserved_credits FROM se_external_search_pool_usage')).toEqual({
      consumed_credits: 0,
      reserved_credits: 2,
    });
    expect(database.get('SELECT total_month_consumed, total_month_reserved FROM se_external_search_budget_buckets')).toEqual({
      total_month_consumed: 2,
      total_month_reserved: 2,
    });
  });

  it('invalidates queued work and reconciles an in-flight durable intent before a restored profile can serve', () => {
    const { database, repository } = fixture();
    const searchProfile = profile();
    const queued = create(repository, searchProfile, 1);
    const running = create(repository, searchProfile, 2);
    const ownerClaim = repository.claimDue(nowMs, 1, 60_000)[0]!;
    const claim = { operationId: ownerClaim.workId, claimToken: ownerClaim.claimToken, leaseUntilMs: ownerClaim.leaseUntilMs };
    const activeId = claim.operationId;
    const inactiveId = activeId === queued.operationId ? running.operationId : queued.operationId;
    const attempt = repository.reserveAttempt({
      claim,
      kind: 'SEARCH',
      roundOrdinal: 1,
      resultId: null,
      requestDigest: digest('f'),
      destination: { provider: 'TAVILY_SEARCH_V1' },
      reservedBytes: 0,
      nowMs,
    });
    repository.markSendIntentDurable({ claim, attemptId: attempt.attemptId, inputSnapshot: searchSnapshot(attempt), nowMs });
    database.run('UPDATE sl_schema_metadata SET restore_epoch = 1 WHERE metadata_id = 1');
    expect(repository.recoverExpiredClaims(nowMs + 1)).toBe(2);
    expect(repository.read(inactiveId)).toMatchObject({ status: 'INVALIDATED', terminalReason: 'RESTORE_REVALIDATION_REQUIRED' });
    expect(repository.read(activeId)).toMatchObject({ status: 'RECONCILING', terminalReason: 'RESTORE_REVALIDATION_REQUIRED' });
    expect(repository.listAttempts(activeId)).toMatchObject([{ state: 'SENT_UNKNOWN', errorCode: 'RESTORED_AFTER_DURABLE_INTENT' }]);
    expect(repository.claimDue(nowMs + 2, 2, 60_000)).toEqual([]);
  });

  it('cancels a reserved but unsent attempt across restore without making it sent-unknown', () => {
    const { database, repository } = fixture();
    const operation = create(repository, profile(), 1);
    const ownerClaim = repository.claimDue(nowMs, 1, 60_000)[0]!;
    const claim = { operationId: ownerClaim.workId, claimToken: ownerClaim.claimToken, leaseUntilMs: ownerClaim.leaseUntilMs };
    repository.reserveAttempt({
      claim,
      kind: 'SEARCH',
      roundOrdinal: 1,
      resultId: null,
      requestDigest: digest('a'),
      destination: { provider: 'TAVILY_SEARCH_V1' },
      reservedBytes: 0,
      nowMs,
    });
    database.run('UPDATE sl_schema_metadata SET restore_epoch = 1 WHERE metadata_id = 1');
    expect(repository.recoverExpiredClaims(nowMs + 1)).toBe(1);
    expect(repository.read(operation.operationId)).toMatchObject({ status: 'RECONCILING', sendIntentCount: 0 });
    expect(repository.listAttempts(operation.operationId)).toMatchObject([{ state: 'CANCELLED_BEFORE_SEND' }]);
  });

  it('enforces the two durable search-intent denominator in the canonical owner', () => {
    const { repository } = fixture();
    const operation = create(repository, profile(), 1);
    const ownerClaim = repository.claimDue(nowMs, 1, 10_000)[0]!;
    const claim = { operationId: ownerClaim.workId, claimToken: ownerClaim.claimToken, leaseUntilMs: ownerClaim.leaseUntilMs };
    for (const ordinal of [1, 2] as const) {
      const attempt = repository.reserveAttempt({
        claim,
        kind: 'SEARCH',
        roundOrdinal: ordinal,
        resultId: null,
        requestDigest: digest(String(ordinal)),
        destination: { provider: 'TAVILY_SEARCH_V1' },
        reservedBytes: 0,
        nowMs: nowMs + ordinal,
      });
      repository.markSendIntentDurable({ claim, attemptId: attempt.attemptId, inputSnapshot: searchSnapshot(attempt), nowMs: nowMs + ordinal });
      repository.markSent({ attemptId: attempt.attemptId, acceptedInputCut: { ordinal }, sentAtMs: nowMs + ordinal });
      repository.settleAttempt({
        attemptId: attempt.attemptId,
        state: 'FAILED_RETRYABLE',
        actualCredits: 1,
        actualBytes: 0,
        knownCostMicrousd: 0,
        responseStatus: 500,
        responseDigest: digest('a'),
        errorCode: 'HTTP_500',
        settledAtMs: nowMs + ordinal,
      });
    }
    expect(repository.read(operation.operationId)).toMatchObject({ sendIntentCount: 2 });
    expect(() =>
      repository.reserveAttempt({
        claim,
        kind: 'SEARCH',
        roundOrdinal: 2,
        resultId: null,
        requestDigest: digest('9'),
        destination: { provider: 'TAVILY_SEARCH_V1' },
        reservedBytes: 0,
        nowMs: nowMs + 3,
      }),
    ).toThrowError(expect.objectContaining<Partial<ExternalEvidenceSearchConflict>>({ code: 'EXTERNAL_SEARCH_SEND_LIMIT' }));
  });

  it('orders explicit requests, material challenges and periodic checks', () => {
    const { database, repository } = fixture();
    const searchProfile = profile();
    const periodic = create(repository, searchProfile, 1, { automatic: true });
    const challenge = create(repository, searchProfile, 2, { automatic: true, role: 'CHALLENGE' });
    const explicit = create(repository, searchProfile, 3);
    expect(database.all<{ priority_rank: number }>('SELECT priority_rank FROM se_external_search_operations ORDER BY operation_seq')).toEqual([
      { priority_rank: 2 },
      { priority_rank: 1 },
      { priority_rank: 0 },
    ]);
    expect(repository.claimDue(nowMs, 3, 120_000).map((claim) => claim.workId)).toEqual([explicit.operationId, challenge.operationId, periodic.operationId]);
  });

  it('ages the oldest eligible lower-priority operation after five higher-priority claims', () => {
    const { repository } = fixture();
    const searchProfile = profile();
    const older = create(repository, searchProfile, 1, { automatic: true });
    for (let index = 0; index < 5; index += 1) {
      const high = create(repository, searchProfile, index + 2, { atMs: nowMs + index + 1 });
      const ownerClaim = repository.claimDue(nowMs + index + 1, 1, 120_000)[0]!;
      expect(ownerClaim.workId).toBe(high.operationId);
      repository.failClaim(
        { operationId: ownerClaim.workId, claimToken: ownerClaim.claimToken, leaseUntilMs: ownerClaim.leaseUntilMs },
        'SYNTHETIC_TERMINAL_FAILURE',
        nowMs + index + 1,
      );
    }
    create(repository, searchProfile, 7, { atMs: nowMs + 6 });
    expect(repository.claimDue(nowMs + 6, 1, 120_000)[0]?.workId).toBe(older.operationId);
  });

  it('cancels a pre-send reservation on claim expiry and on terminal worker failure', () => {
    const { repository } = fixture();
    const searchProfile = profile();
    const expired = create(repository, searchProfile, 1);
    const first = repository.claimDue(nowMs, 1, 10_000)[0]!;
    const firstClaim = { operationId: first.workId, claimToken: first.claimToken, leaseUntilMs: first.leaseUntilMs };
    repository.reserveAttempt({
      claim: firstClaim,
      kind: 'SEARCH',
      roundOrdinal: 1,
      resultId: null,
      requestDigest: digest('a'),
      destination: { provider: 'TAVILY_SEARCH_V1' },
      reservedBytes: 0,
      nowMs,
    });
    expect(repository.recoverExpiredClaims(first.leaseUntilMs + 1)).toBe(1);
    expect(repository.read(expired.operationId)).toMatchObject({ status: 'QUEUED', sendIntentCount: 0 });
    expect(repository.listAttempts(expired.operationId)).toMatchObject([{ state: 'CANCELLED_BEFORE_SEND' }]);

    const second = repository.claimDue(first.leaseUntilMs + 2, 1, 10_000)[0]!;
    const secondClaim = { operationId: second.workId, claimToken: second.claimToken, leaseUntilMs: second.leaseUntilMs };
    repository.reserveAttempt({
      claim: secondClaim,
      kind: 'SEARCH',
      roundOrdinal: 1,
      resultId: null,
      requestDigest: digest('b'),
      destination: { provider: 'TAVILY_SEARCH_V1' },
      reservedBytes: 0,
      nowMs: first.leaseUntilMs + 2,
    });
    repository.failClaim(secondClaim, 'SYNTHETIC_PRE_SEND_FAILURE', first.leaseUntilMs + 3);
    expect(repository.read(expired.operationId)).toMatchObject({ status: 'FAILED', sendIntentCount: 0 });
    expect(repository.listAttempts(expired.operationId)).toMatchObject([{ state: 'CANCELLED_BEFORE_SEND' }, { state: 'CANCELLED_BEFORE_SEND' }]);
  });

  it('blocks new sends for auth failures and honors only trusted rate-limit time recovery', () => {
    const { database, repository } = fixture();
    const searchProfile = profile();
    const operation = create(repository, searchProfile, 1);
    const ownerClaim = repository.claimDue(nowMs + 1, 1, 10_000)[0]!;
    const claim = { operationId: ownerClaim.workId, claimToken: ownerClaim.claimToken, leaseUntilMs: ownerClaim.leaseUntilMs };
    const attempt = repository.reserveAttempt({
      claim,
      kind: 'SEARCH',
      roundOrdinal: 1,
      resultId: null,
      requestDigest: digest('f'),
      destination: { provider: 'TAVILY_SEARCH_V1' },
      reservedBytes: 0,
      nowMs: nowMs + 1,
    });
    repository.markSendIntentDurable({ claim, attemptId: attempt.attemptId, inputSnapshot: searchSnapshot(attempt), nowMs: nowMs + 1 });
    repository.settleAttempt({
      attemptId: attempt.attemptId,
      state: 'FAILED_TERMINAL',
      actualCredits: 1,
      actualBytes: 0,
      knownCostMicrousd: null,
      responseStatus: 429,
      responseDigest: digest('a'),
      errorCode: 'RATE_LIMITED',
      settledAtMs: nowMs + 1,
    });
    repository.recordSearchOutcome({
      operationId: operation.operationId,
      attemptId: attempt.attemptId,
      code: 'RATE_LIMITED',
      retryAfterMs: 5_000,
      nowMs: nowMs + 1,
    });
    const slot = searchProfile.credentialSlots[0]!;
    expect(repository.circuitBlocked(slot.credentialRef, slot.quotaPoolRef, searchProfile.destinationFingerprint, nowMs + 2)).toBe(true);
    expect(repository.circuitBlocked(slot.credentialRef, slot.quotaPoolRef, searchProfile.destinationFingerprint, nowMs + 5_001)).toBe(false);
    repository.finishOperation({ claim, status: 'FAILED', reason: 'RATE_LIMITED', resultSetDigest: null, nowMs: nowMs + 5_001 });
    const next = create(repository, searchProfile, 2, { atMs: nowMs + 5_002 });
    const nextOwnerClaim = repository.claimDue(nowMs + 5_002, 1, 10_000)[0]!;
    const nextClaim = { operationId: nextOwnerClaim.workId, claimToken: nextOwnerClaim.claimToken, leaseUntilMs: nextOwnerClaim.leaseUntilMs };
    const authAttempt = repository.reserveAttempt({
      claim: nextClaim,
      kind: 'SEARCH',
      roundOrdinal: 1,
      resultId: null,
      requestDigest: digest('e'),
      destination: { provider: 'TAVILY_SEARCH_V1' },
      reservedBytes: 0,
      nowMs: nowMs + 5_002,
    });
    repository.markSendIntentDurable({ claim: nextClaim, attemptId: authAttempt.attemptId, inputSnapshot: searchSnapshot(authAttempt), nowMs: nowMs + 5_002 });
    repository.settleAttempt({
      attemptId: authAttempt.attemptId,
      state: 'FAILED_TERMINAL',
      actualCredits: 1,
      actualBytes: 0,
      knownCostMicrousd: null,
      responseStatus: 401,
      responseDigest: digest('b'),
      errorCode: 'AUTH_REQUIRED',
      settledAtMs: nowMs + 5_002,
    });
    repository.recordSearchOutcome({
      operationId: next.operationId,
      attemptId: authAttempt.attemptId,
      code: 'AUTH_REQUIRED',
      retryAfterMs: null,
      nowMs: nowMs + 5_002,
    });
    expect(repository.circuitBlocked(slot.credentialRef, slot.quotaPoolRef, searchProfile.destinationFingerprint, nowMs + 1_000_000)).toBe(true);
    expect(database.get('SELECT state, reason_code FROM se_external_search_circuits')).toEqual({
      state: 'OPEN_USER_ACTION_REQUIRED',
      reason_code: 'AUTH_REQUIRED',
    });
    repository.recordSearchOutcome({
      operationId: next.operationId,
      attemptId: authAttempt.attemptId,
      code: 'SUCCEEDED',
      retryAfterMs: null,
      nowMs: nowMs + 5_003,
    });
    expect(repository.circuitBlocked(slot.credentialRef, slot.quotaPoolRef, searchProfile.destinationFingerprint, nowMs + 1_000_000)).toBe(true);
  });
});
