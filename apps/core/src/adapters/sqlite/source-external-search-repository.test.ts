import { randomUUID } from 'node:crypto';
import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExternalSearchProfile } from '../../modules/user-control/external-search-profile-contract.js';
import { createExternalSearchOperation as create, externalSearchProfileFixture as profile } from '../../test-support/external-search-operation-fixture.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';
import { SqliteCognitionExternalEvidenceRelationStore } from './cognition-external-evidence-relation-store.js';
import { ExternalEvidenceSearchConflict, SqliteSourceExternalSearchRepository } from './source-external-search-repository.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

const nowMs = Date.UTC(2026, 8, 23, 3, 0, 0);
const digest = (character: string) => character.repeat(64);
const searchCut = (repository: SqliteSourceExternalSearchRepository, attempt: { operationId: string; roundOrdinal: number; requestDigest: string }) => ({
  planId: attempt.roundOrdinal === 1 ? repository.read(attempt.operationId)!.initialPlanId : repository.read(attempt.operationId)!.currentPlanId,
  roundOrdinal: attempt.roundOrdinal,
  queryDigest: attempt.requestDigest,
});
const searchSnapshot = (repository: SqliteSourceExternalSearchRepository, attempt: Parameters<typeof searchCut>[1]) => ({
  ...searchCut(repository, attempt),
  maxResults: 5 as const,
});

function fixture(migrationsDir = defaultMigrationsDir) {
  const database = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  runMigrations(database, migrationsDir);
  database.run("INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)");
  return { database, repository: new SqliteSourceExternalSearchRepository(database) };
}

function independentPoolProfile(secondPoolCredits = 202): ExternalSearchProfile {
  const initial = profile({ slotCount: 2 });
  return {
    ...initial,
    credentialSlots: [initial.credentialSlots[0]!, { ...initial.credentialSlots[1]!, quotaPoolRef: 'pool-2' }],
    confirmedCreditAllowance: {
      observedAtMs: nowMs - 1_000,
      contractDigest: digest('8'),
      pools: [
        { quotaPoolRef: 'default', remainingCredits: 202, resetAtMs: null },
        { quotaPoolRef: 'pool-2', remainingCredits: secondPoolCredits, resetAtMs: null },
      ],
    },
  };
}

it.each(['COMPLETED', 'FAILED'] as const)(
  'upgrades an existing relevance attempt without inventing usage and retains %s transport settlement once',
  (state) => {
    const v50 = harness.temporaryDirectory();
    for (const file of readdirSync(defaultMigrationsDir).filter((name) => /^\d{4}_.+\.sql$/u.test(name) && Number(name.slice(0, 4)) <= 50)) {
      copyFileSync(join(defaultMigrationsDir, file), join(v50, file));
    }
    const { database, repository } = fixture(v50);
    const operation = create(repository, profile(), 1);
    database.run(
      `INSERT INTO cg_external_evidence_relation_attempts (
         operation_id, round_ordinal, state, input_digest, source_cut_digest, permission_id, permission_generation,
         profile_id, profile_generation, destination_fingerprint, created_at_ms
       ) VALUES (?,1,'SEND_INTENT_DURABLE',?,?,?,?,?,?,?,?)`,
      operation.operationId,
      digest('1'),
      digest('2'),
      'permission',
      1,
      'profile',
      1,
      digest('3'),
      nowMs,
    );
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
    ]);
    expect(database.get('SELECT state, model_settlement_json, model_settled_at_ms FROM cg_external_evidence_relation_attempts')).toEqual({
      state: 'SEND_INTENT_DURABLE',
      model_settlement_json: null,
      model_settled_at_ms: null,
    });
    const settlement = {
      state,
      inputTokens: state === 'COMPLETED' ? 180 : null,
      outputTokens: state === 'COMPLETED' ? 40 : null,
      latencyMs: 12.75,
      errorCode: state === 'FAILED' ? 'MODEL_REQUEST_TIMEOUT' : null,
    };
    const relations = new SqliteCognitionExternalEvidenceRelationStore(database);
    relations.settleModelAttempt(operation.operationId, 1, settlement, nowMs + 20);
    relations.settleModelAttempt(operation.operationId, 1, { ...settlement, inputTokens: 999 }, nowMs + 21);
    const saved = database.get<{ model_settlement_json: string; model_settled_at_ms: number }>(
      'SELECT model_settlement_json, model_settled_at_ms FROM cg_external_evidence_relation_attempts',
    )!;
    expect(JSON.parse(saved.model_settlement_json)).toEqual({ ...settlement, latencyMs: 12, responseModelId: null });
    expect(saved.model_settled_at_ms).toBe(nowMs + 20);
    database.run('DELETE FROM se_external_search_operations WHERE operation_id = ?', operation.operationId);
    relations.settleModelAttempt(operation.operationId, 1, settlement, nowMs + 30);
    expect(database.all('SELECT * FROM cg_external_evidence_relation_attempts')).toEqual([]);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  },
);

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
    repository.markSendIntentDurable({ claim, attemptId: attempt.attemptId, inputSnapshot: searchSnapshot(repository, attempt), nowMs: nowMs + index });
    repository.markSent({ attemptId: attempt.attemptId, acceptedInputCut: searchCut(repository, attempt), sentAtMs: nowMs + index });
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
  it('shares two durable send intents across racing operations, gaps and credential slots in one causal root', () => {
    const { database, repository } = fixture();
    const searchProfile = profile({ slotCount: 2 });
    for (const index of [1, 2, 3]) create(repository, searchProfile, index, { causalRootRef: 'episode:same-native-result', slot: index === 2 ? 2 : 1 });
    const reserved = [];
    for (const _index of [1, 2, 3]) {
      const owner = repository.claimDue(nowMs, 1, 10000)[0]!;
      const claim = { operationId: owner.workId, claimToken: owner.claimToken, leaseUntilMs: owner.leaseUntilMs };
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
      reserved.push({ claim, attempt });
    }
    for (const { claim, attempt } of reserved.slice(0, 2))
      repository.markSendIntentDurable({ claim, attemptId: attempt.attemptId, inputSnapshot: searchSnapshot(repository, attempt), nowMs });
    const third = reserved[2]!;
    expect(() =>
      repository.markSendIntentDurable({
        claim: third.claim,
        attemptId: third.attempt.attemptId,
        inputSnapshot: searchSnapshot(repository, third.attempt),
        nowMs,
      }),
    ).toThrow('EXTERNAL_SEARCH_SEND_LIMIT');
    expect(database.get('SELECT SUM(send_intent_count) AS count FROM se_external_search_operations')).toEqual({ count: 2 });
    expect(database.get('SELECT state FROM se_external_search_attempts WHERE attempt_id = ?', third.attempt.attemptId)).toEqual({ state: 'RESERVED' });
    expect(() => create(repository, { ...searchProfile, profileId: randomUUID() }, 4, { causalRootRef: 'episode:same-native-result' })).toThrow(
      'EXTERNAL_SEARCH_SEND_LIMIT',
    );
    repository.finishOperation({ claim: third.claim, status: 'FAILED', reason: 'EXTERNAL_SEARCH_SEND_LIMIT', resultSetDigest: null, nowMs });
    expect(database.get('SELECT COUNT(*) AS count FROM se_external_search_attempts WHERE intent_at_ms IS NOT NULL')).toEqual({ count: 2 });
  });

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
    const leaked = { ...searchSnapshot(repository, attempt), publicQuestion: 'Private query text' };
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
        repository.markSendIntentDurable({ claim, attemptId: attempt.attemptId, inputSnapshot: searchSnapshot(repository, attempt), nowMs: expiredAtMs }),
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

  it('rejects an allowance for a pool with no credential slot before it can inflate the safety floor', () => {
    const { database, repository } = fixture();
    const searchProfile = profile({ remainingCredits: 201 });
    const allowance = {
      ...searchProfile.confirmedCreditAllowance!,
      pools: [...searchProfile.confirmedCreditAllowance!.pools, { quotaPoolRef: 'pool-2', remainingCredits: 1_000, resetAtMs: null }],
    };
    expect(() => repository.recordAllowance('user-1', searchProfile, allowance)).toThrowError(
      expect.objectContaining<Partial<ExternalEvidenceSearchConflict>>({ code: 'PROVIDER_ALLOWANCE_UNVERIFIED' }),
    );
    expect(database.get('SELECT count(*) AS count FROM se_external_search_pool_usage')).toEqual({ count: 0 });
  });

  it('does not clone the global daily credit limit when a request changes to an independent pool', () => {
    const { database, repository } = fixture();
    const searchProfile = independentPoolProfile(1_000);
    repository.recordAllowance('user-1', searchProfile, searchProfile.confirmedCreditAllowance!);
    for (let index = 0; index < 10; index += 1) consumeSearchBudget(repository, searchProfile, index);
    create(repository, searchProfile, 1_001, { slot: 1, atMs: nowMs + 100 });
    create(repository, searchProfile, 1_002, { slot: 2, atMs: nowMs + 101 });
    expect(() => create(repository, searchProfile, 1_003, { slot: 2, atMs: nowMs + 102 })).toThrowError(
      expect.objectContaining<Partial<ExternalEvidenceSearchConflict>>({ code: 'PRODUCT_BUDGET_EXHAUSTED' }),
    );
    expect(database.get('SELECT total_day_consumed, total_day_reserved FROM se_external_search_budget_buckets')).toEqual({
      total_day_consumed: 20,
      total_day_reserved: 4,
    });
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
    repository.markSendIntentDurable({ claim, attemptId: attempt.attemptId, inputSnapshot: searchSnapshot(repository, attempt), nowMs });
    repository.markSent({ attemptId: attempt.attemptId, acceptedInputCut: searchCut(repository, attempt), sentAtMs: nowMs });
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
    expect(repository.previewBudget({ userId: 'user-1', profile: refreshed, automatic: false, nowMs: nextMonth }).productCreditsRemaining).toBe(0);
    expect(() => create(repository, refreshed, 102, { atMs: nextMonth })).toThrowError(
      expect.objectContaining<Partial<ExternalEvidenceSearchConflict>>({ code: 'PRODUCT_BUDGET_EXHAUSTED' }),
    );
    expect(database.get('SELECT total_month_consumed, total_month_reserved FROM se_external_search_budget_buckets')).toEqual({
      total_month_consumed: 799,
      total_month_reserved: 0,
    });
    repository.recordAllowance('user-1', refreshed, refreshed.confirmedCreditAllowance!);
    expect(create(repository, refreshed, 102, { atMs: nextMonth }).status).toBe('QUEUED');
    expect(database.get('SELECT month_key, total_month_consumed, total_month_reserved FROM se_external_search_budget_buckets')).toEqual({
      month_key: '2026-10',
      total_month_consumed: 0,
      total_month_reserved: 2,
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

  it('defers a verified monthly rollover until yesterday’s outstanding reservation is reconciled', () => {
    const { database, repository } = fixture();
    const initial = profile();
    create(repository, initial, 201);
    const nextMonth = Date.UTC(2026, 9, 1, 3);
    const refreshed: ExternalSearchProfile = {
      ...initial,
      generation: 2,
      confirmedCreditAllowance: {
        observedAtMs: nextMonth,
        contractDigest: digest('c'),
        pools: [{ quotaPoolRef: 'default', remainingCredits: 1_000, resetAtMs: null }],
      },
    };
    repository.recordAllowance('user-1', refreshed, refreshed.confirmedCreditAllowance!);
    expect(database.get('SELECT month_key, total_month_reserved FROM se_external_search_budget_buckets')).toEqual({
      month_key: '2026-09',
      total_month_reserved: 2,
    });
    expect(repository.recoverExpiredClaims(nextMonth)).toBe(1);
    expect(database.get('SELECT month_key, total_month_consumed, total_month_reserved FROM se_external_search_budget_buckets')).toEqual({
      month_key: '2026-10',
      total_month_consumed: 0,
      total_month_reserved: 0,
    });
    expect(create(repository, refreshed, 202, { atMs: nextMonth }).status).toBe('QUEUED');
  });

  it('does not spend even an unused new-month product budget before the provider allowance is confirmed', () => {
    const { repository } = fixture();
    const initial = profile();
    create(repository, initial, 203);
    repository.cancelQueuedAndReserved('TEST_CANCELLED', nowMs);
    const nextMonth = Date.UTC(2026, 9, 1, 3);
    const refreshed: ExternalSearchProfile = {
      ...initial,
      generation: 2,
      confirmedCreditAllowance: {
        observedAtMs: nextMonth,
        contractDigest: digest('d'),
        pools: [{ quotaPoolRef: 'default', remainingCredits: 1_000, resetAtMs: null }],
      },
    };
    expect(repository.previewBudget({ userId: 'user-1', profile: refreshed, automatic: false, nowMs: nextMonth }).available).toBe(false);
    expect(() => create(repository, refreshed, 204, { atMs: nextMonth })).toThrowError(
      expect.objectContaining<Partial<ExternalEvidenceSearchConflict>>({ code: 'PRODUCT_BUDGET_EXHAUSTED' }),
    );
    repository.recordAllowance('user-1', refreshed, refreshed.confirmedCreditAllowance!);
    expect(repository.previewBudget({ userId: 'user-1', profile: refreshed, automatic: false, nowMs: nextMonth }).available).toBe(true);
    expect(create(repository, refreshed, 204, { atMs: nextMonth }).status).toBe('QUEUED');
  });

  it('shares one product budget across three slots in two confirmed quota pools', () => {
    const { database, repository } = fixture();
    const initial = profile({ slotCount: 3 });
    const searchProfile: ExternalSearchProfile = {
      ...initial,
      credentialSlots: [initial.credentialSlots[0]!, initial.credentialSlots[1]!, { ...initial.credentialSlots[2]!, quotaPoolRef: 'pool-3' }],
      confirmedCreditAllowance: {
        observedAtMs: nowMs - 1_000,
        contractDigest: digest('9'),
        pools: [
          { quotaPoolRef: 'default', remainingCredits: 202, resetAtMs: null },
          { quotaPoolRef: 'pool-3', remainingCredits: 202, resetAtMs: null },
        ],
      },
    };
    repository.recordAllowance('user-1', searchProfile, searchProfile.confirmedCreditAllowance!);
    expect(repository.readAllowance('user-1', searchProfile)?.pools).toHaveLength(2);
    expect(repository.previewBudget({ userId: 'user-1', profile: searchProfile, automatic: false, nowMs }).credentialSlotOrdinal).toBe(1);
    consumeSearchBudget(repository, searchProfile, 300);
    expect(create(repository, searchProfile, 301, { slot: 3, atMs: nowMs + 301 }).quotaPoolRef).toBe('pool-3');
    expect(database.get('SELECT count(*) AS count FROM se_external_search_budget_buckets WHERE user_id = ?', 'user-1')).toEqual({ count: 1 });
    expect(database.get('SELECT total_day_consumed, total_day_reserved FROM se_external_search_budget_buckets')).toEqual({
      total_day_consumed: 2,
      total_day_reserved: 2,
    });
    expect(database.all('SELECT quota_pool_ref, consumed_credits, reserved_credits FROM se_external_search_pool_usage ORDER BY quota_pool_ref')).toEqual([
      { quota_pool_ref: 'default', consumed_credits: 2, reserved_credits: 0 },
      { quota_pool_ref: 'pool-3', consumed_credits: 0, reserved_credits: 2 },
    ]);
  });

  it('moves only the unused search reservation after verified pool exhaustion and settles both pools once', () => {
    const { database, repository } = fixture();
    const searchProfile = independentPoolProfile();
    repository.recordAllowance('user-1', searchProfile, searchProfile.confirmedCreditAllowance!);
    const operation = create(repository, searchProfile, 302);
    const ownerClaim = repository.claimDue(nowMs, 1, 10_000)[0]!;
    const claim = { operationId: ownerClaim.workId, claimToken: ownerClaim.claimToken, leaseUntilMs: ownerClaim.leaseUntilMs };
    const first = repository.reserveAttempt({
      claim,
      kind: 'SEARCH',
      roundOrdinal: 1,
      resultId: null,
      requestDigest: digest('f'),
      destination: { provider: 'TAVILY_SEARCH_V1' },
      reservedBytes: 0,
      nowMs,
    });
    repository.markSendIntentDurable({ claim, attemptId: first.attemptId, inputSnapshot: searchSnapshot(repository, first), nowMs });
    repository.markSent({ attemptId: first.attemptId, acceptedInputCut: searchCut(repository, first), sentAtMs: nowMs });
    repository.settleAttempt({
      attemptId: first.attemptId,
      state: 'FAILED_TERMINAL',
      actualCredits: null,
      actualBytes: 0,
      knownCostMicrousd: null,
      responseStatus: 432,
      responseDigest: digest('a'),
      errorCode: 'QUOTA_POOL_EXHAUSTED',
      settledAtMs: nowMs,
    });
    repository.recordSearchOutcome({ operationId: operation.operationId, attemptId: first.attemptId, code: 'QUOTA_POOL_EXHAUSTED', retryAfterMs: null, nowMs });
    expect(repository.switchAfterQuotaExhaustion({ claim, profile: searchProfile, nowMs: nowMs + 1 })).toBe(true);
    expect(repository.read(operation.operationId)).toMatchObject({ credentialSlotOrdinal: 2, quotaPoolRef: 'pool-2', sendIntentCount: 1 });
    const second = repository.reserveAttempt({
      claim,
      kind: 'SEARCH',
      roundOrdinal: 1,
      resultId: null,
      requestDigest: digest('f'),
      destination: { provider: 'TAVILY_SEARCH_V1' },
      reservedBytes: 0,
      nowMs: nowMs + 1,
    });
    repository.markSendIntentDurable({ claim, attemptId: second.attemptId, inputSnapshot: searchSnapshot(repository, second), nowMs: nowMs + 1 });
    repository.markSent({ attemptId: second.attemptId, acceptedInputCut: searchCut(repository, second), sentAtMs: nowMs + 1 });
    repository.settleAttempt({
      attemptId: second.attemptId,
      state: 'SUCCEEDED',
      actualCredits: 1,
      actualBytes: 0,
      knownCostMicrousd: 0,
      responseStatus: 200,
      responseDigest: digest('b'),
      errorCode: null,
      settledAtMs: nowMs + 1,
    });
    repository.finishOperation({ claim, status: 'COMPLETED', reason: 'RESULTS_COMMITTED', resultSetDigest: null, nowMs: nowMs + 1 });
    expect(database.all('SELECT quota_pool_ref, consumed_credits, reserved_credits FROM se_external_search_pool_usage ORDER BY quota_pool_ref')).toEqual([
      { quota_pool_ref: 'default', consumed_credits: 1, reserved_credits: 0 },
      { quota_pool_ref: 'pool-2', consumed_credits: 1, reserved_credits: 0 },
    ]);
    expect(database.get('SELECT total_day_consumed, total_month_consumed, total_month_reserved FROM se_external_search_budget_buckets')).toEqual({
      total_day_consumed: 2,
      total_month_consumed: 2,
      total_month_reserved: 0,
    });
  });

  it('resumes a quota-wait operation on the next verified independent pool without replaying the first send', () => {
    const { database, repository } = fixture();
    const initial = independentPoolProfile(0);
    repository.recordAllowance('user-1', initial, initial.confirmedCreditAllowance!);
    const operation = create(repository, initial, 303);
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
    repository.markSendIntentDurable({ claim, attemptId: attempt.attemptId, inputSnapshot: searchSnapshot(repository, attempt), nowMs });
    repository.markSent({ attemptId: attempt.attemptId, acceptedInputCut: searchCut(repository, attempt), sentAtMs: nowMs });
    repository.settleAttempt({
      attemptId: attempt.attemptId,
      state: 'FAILED_TERMINAL',
      actualCredits: null,
      actualBytes: 0,
      knownCostMicrousd: null,
      responseStatus: 432,
      responseDigest: digest('a'),
      errorCode: 'QUOTA_POOL_EXHAUSTED',
      settledAtMs: nowMs,
    });
    repository.recordSearchOutcome({
      operationId: operation.operationId,
      attemptId: attempt.attemptId,
      code: 'QUOTA_POOL_EXHAUSTED',
      retryAfterMs: null,
      nowMs,
    });
    expect(repository.switchAfterQuotaExhaustion({ claim, profile: initial, nowMs })).toBe(false);
    repository.deferClaim({ claim, notBeforeMs: null, waitReason: 'ALL_QUOTA_POOLS_EXHAUSTED', nowMs });
    expect(repository.read(operation.operationId)).toMatchObject({ status: 'QUEUED', waitReason: 'ALL_QUOTA_POOLS_EXHAUSTED', sendIntentCount: 1 });
    const observedAtMs = nowMs + 1_000;
    const refreshed: ExternalSearchProfile = {
      ...initial,
      confirmedCreditAllowance: {
        observedAtMs,
        contractDigest: digest('7'),
        pools: [
          { quotaPoolRef: 'default', remainingCredits: 0, resetAtMs: null },
          { quotaPoolRef: 'pool-2', remainingCredits: 202, resetAtMs: null },
        ],
      },
    };
    repository.recordAllowance('user-1', refreshed, refreshed.confirmedCreditAllowance!);
    expect(repository.resumeQuotaWait('user-1', refreshed, observedAtMs)).toBe(1);
    expect(repository.read(operation.operationId)).toMatchObject({ status: 'QUEUED', waitReason: null, sendIntentCount: 1, quotaPoolRef: 'pool-2' });
    expect(database.all('SELECT quota_pool_ref, consumed_credits, reserved_credits FROM se_external_search_pool_usage ORDER BY quota_pool_ref')).toEqual([
      { quota_pool_ref: 'default', consumed_credits: 0, reserved_credits: 0 },
      { quota_pool_ref: 'pool-2', consumed_credits: 0, reserved_credits: 1 },
    ]);
    expect(database.get('SELECT total_day_consumed, total_day_reserved FROM se_external_search_budget_buckets')).toEqual({
      total_day_consumed: 1,
      total_day_reserved: 1,
    });
  });

  it('holds one global product ledger over thirty consecutive days of three-slot mixed-pool usage', () => {
    const { database, repository } = fixture();
    const initial = profile({ slotCount: 3 });
    const slots = [initial.credentialSlots[0]!, initial.credentialSlots[1]!, { ...initial.credentialSlots[2]!, quotaPoolRef: 'pool-3' }];
    let searchProfile: ExternalSearchProfile = { ...initial, credentialSlots: slots };
    for (let day = 0; day < 30; day += 1) {
      const atMs = nowMs + day * 86_400_000;
      const month = new Date(atMs).toISOString().slice(0, 7);
      const bucket = database.get<{ month_key: string; total_month_consumed: number }>(
        'SELECT month_key, total_month_consumed FROM se_external_search_budget_buckets WHERE user_id = ?',
        'user-1',
      );
      const used = bucket?.month_key === month ? bucket.total_month_consumed : 0;
      const allowance = {
        observedAtMs: atMs,
        contractDigest: digest(String(day % 10)),
        pools: ['default', 'pool-3'].map((quotaPoolRef) => ({ quotaPoolRef, remainingCredits: 1_000 - used, resetAtMs: null })),
      };
      repository.recordAllowance('user-1', searchProfile, allowance);
      searchProfile = { ...searchProfile, confirmedCreditAllowance: allowance };
      const operation = create(repository, searchProfile, 500 + day, { slot: (day % 3) + 1, atMs });
      const ownerClaim = repository.claimDue(atMs, 1, 10_000)[0]!;
      const claim = { operationId: ownerClaim.workId, claimToken: ownerClaim.claimToken, leaseUntilMs: ownerClaim.leaseUntilMs };
      const attempt = repository.reserveAttempt({
        claim,
        kind: 'SEARCH',
        roundOrdinal: 1,
        resultId: null,
        requestDigest: digest('f'),
        destination: { provider: 'TAVILY_SEARCH_V1' },
        reservedBytes: 0,
        nowMs: atMs,
      });
      repository.markSendIntentDurable({ claim, attemptId: attempt.attemptId, inputSnapshot: searchSnapshot(repository, attempt), nowMs: atMs });
      repository.markSent({ attemptId: attempt.attemptId, acceptedInputCut: searchCut(repository, attempt), sentAtMs: atMs });
      repository.settleAttempt({
        attemptId: attempt.attemptId,
        state: day % 7 === 0 ? 'FAILED_TERMINAL' : 'SUCCEEDED',
        actualCredits: day % 7 === 0 ? null : 1,
        actualBytes: 0,
        knownCostMicrousd: day % 7 === 0 ? null : 0,
        responseStatus: day % 7 === 0 ? 503 : 200,
        responseDigest: digest('a'),
        errorCode: day % 7 === 0 ? 'PROVIDER_RESPONSE_INVALID' : null,
        settledAtMs: atMs,
      });
      repository.finishOperation({ claim, status: day % 7 === 0 ? 'FAILED' : 'COMPLETED', reason: 'SYNTHETIC_USAGE', resultSetDigest: null, nowMs: atMs });
      expect(repository.read(operation.operationId)?.sendIntentCount).toBe(1);
    }
    expect(database.get('SELECT count(*) AS count FROM se_external_search_budget_buckets')).toEqual({ count: 1 });
    expect(database.get('SELECT day_key, month_key, total_day_consumed, total_month_consumed FROM se_external_search_budget_buckets')).toEqual({
      day_key: '2026-10-22',
      month_key: '2026-10',
      total_day_consumed: 1,
      total_month_consumed: 22,
    });
    expect(database.all('SELECT quota_pool_ref, count(*) AS count FROM se_external_search_attempts GROUP BY quota_pool_ref ORDER BY quota_pool_ref')).toEqual([
      { quota_pool_ref: 'default', count: 20 },
      { quota_pool_ref: 'pool-3', count: 10 },
    ]);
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
    repository.markSendIntentDurable({ claim: first, attemptId: firstAttempt.attemptId, inputSnapshot: searchSnapshot(repository, firstAttempt), nowMs });
    repository.markSent({ attemptId: firstAttempt.attemptId, acceptedInputCut: searchCut(repository, firstAttempt), sentAtMs: nowMs });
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
    repository.markSendIntentDurable({
      claim: second,
      attemptId: secondAttempt.attemptId,
      inputSnapshot: searchSnapshot(repository, secondAttempt),
      nowMs: nextDay,
    });
    repository.markSent({ attemptId: secondAttempt.attemptId, acceptedInputCut: searchCut(repository, secondAttempt), sentAtMs: nextDay });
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
    repository.markSendIntentDurable({ claim, attemptId: attempt.attemptId, inputSnapshot: searchSnapshot(repository, attempt), nowMs: nowMs + 1 });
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
    repository.markSendIntentDurable({ claim, attemptId: attempt.attemptId, inputSnapshot: searchSnapshot(repository, attempt), nowMs });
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
    repository.markSendIntentDurable({ claim, attemptId: attempt.attemptId, inputSnapshot: searchSnapshot(repository, attempt), nowMs });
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
      repository.markSendIntentDurable({ claim, attemptId: attempt.attemptId, inputSnapshot: searchSnapshot(repository, attempt), nowMs: nowMs + ordinal });
      repository.markSent({ attemptId: attempt.attemptId, acceptedInputCut: searchCut(repository, attempt), sentAtMs: nowMs + ordinal });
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
    repository.markSendIntentDurable({ claim, attemptId: attempt.attemptId, inputSnapshot: searchSnapshot(repository, attempt), nowMs: nowMs + 1 });
    repository.markSent({ attemptId: attempt.attemptId, acceptedInputCut: searchCut(repository, attempt), sentAtMs: nowMs + 1 });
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
    repository.markSendIntentDurable({
      claim: nextClaim,
      attemptId: authAttempt.attemptId,
      inputSnapshot: searchSnapshot(repository, authAttempt),
      nowMs: nowMs + 5_002,
    });
    repository.markSent({ attemptId: authAttempt.attemptId, acceptedInputCut: searchCut(repository, authAttempt), sentAtMs: nowMs + 5_002 });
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

describe('external search monotonic late receipts', () => {
  function pending() {
    const { database, repository } = fixture();
    const searchProfile = profile();
    const operation = create(repository, searchProfile, 1);
    const owner = repository.claimDue(nowMs, 1, 10_000)[0]!;
    const claim = { operationId: owner.workId, claimToken: owner.claimToken, leaseUntilMs: owner.leaseUntilMs };
    const attempt = repository.reserveAttempt({
      claim,
      kind: 'SEARCH',
      roundOrdinal: 1,
      resultId: null,
      requestDigest: digest('f'),
      destination: { adapter: 'TAVILY_SEARCH_V1', destinationFingerprint: operation.destinationFingerprint },
      reservedBytes: 0,
      nowMs,
    });
    repository.markSendIntentDurable({ claim, attemptId: attempt.attemptId, inputSnapshot: searchSnapshot(repository, attempt), nowMs });
    return { database, repository, operation, claim, attempt, searchProfile };
  }

  it('supplements recovered UNKNOWN facts once, preserves its terminal cut, and does not refund its upper bound', () => {
    const f = pending();
    f.repository.recoverExpiredClaims(nowMs + 20_000);
    const recovered = f.repository.listAttempts(f.operation.operationId)[0]!;
    const beforeBudget = f.database.get<Record<string, number | string>>('SELECT * FROM se_external_search_budget_buckets')!;
    const cut = searchCut(f.repository, f.attempt);
    const receipt = {
      attemptId: f.attempt.attemptId,
      state: 'SUCCEEDED' as const,
      actualCredits: 0,
      actualBytes: 0,
      knownCostMicrousd: 23,
      responseStatus: 200,
      responseDigest: digest('b'),
      errorCode: null,
      settledAtMs: nowMs + 30_000,
    };
    f.repository.markSent({ attemptId: f.attempt.attemptId, acceptedInputCut: cut, sentAtMs: nowMs + 30_000 });
    expect(f.repository.settleAttempt(receipt).firstSettlement).toBe(false);
    const late = f.repository.listAttempts(f.operation.operationId)[0]!;
    expect(late).toMatchObject({
      state: 'SENT_UNKNOWN',
      acceptedInputCut: { schema: 'EXTERNAL_SEARCH_CUT_UNKNOWN_V1' },
      errorCode: recovered.errorCode,
      settledAtMs: recovered.settledAtMs,
      sentAtMs: nowMs + 30_000,
      actualCredits: 0,
      actualBytes: 0,
      knownCostMicrousd: 23,
    });
    const afterBudget = f.database.get<Record<string, number | string>>('SELECT * FROM se_external_search_budget_buckets')!;
    for (const key of ['total_day_consumed', 'total_month_consumed', 'fetch_day_consumed', 'fetch_bytes_consumed', 'total_day_reserved'])
      expect(afterBudget[key]).toBe(beforeBudget[key]);
    expect(afterBudget.known_cost_microusd_consumed).toBe(23);
    expect(f.repository.settleAttempt(receipt).firstSettlement).toBe(false);
    expect(f.database.get('SELECT * FROM se_external_search_budget_buckets')).toEqual(afterBudget);
    expect(() => f.repository.settleAttempt({ ...receipt, knownCostMicrousd: 24, responseStatus: 201 })).toThrow('EXTERNAL_SEARCH_RECEIPT_CONFLICT');
    expect(f.repository.listAttempts(f.operation.operationId)[0]).toEqual(late);
    expect(f.database.get('SELECT * FROM se_external_search_budget_buckets')).toEqual(afterBudget);
    expect(f.repository.cancelBeforeSend(f.attempt.attemptId, nowMs + 40_000)).toEqual(late);
    expect(f.repository.claimDue(nowMs + 40_000, 1, 10_000)).toEqual([]);
  });

  it('rechecks known cost at the final send intent even for an operation reserved before the late fee arrived', () => {
    const f = pending();
    f.repository.recoverExpiredClaims(nowMs + 20_000);
    const next = create(f.repository, f.searchProfile, 2, { atMs: nowMs + 20_001 });
    const owner = f.repository.claimDue(nowMs + 20_001, 1, 10_000)[0]!;
    const claim = { operationId: owner.workId, claimToken: owner.claimToken, leaseUntilMs: owner.leaseUntilMs };
    expect(claim.operationId).toBe(next.operationId);
    const attempt = f.repository.reserveAttempt({
      claim,
      kind: 'SEARCH',
      roundOrdinal: 1,
      resultId: null,
      requestDigest: digest('e'),
      destination: {},
      reservedBytes: 0,
      nowMs: nowMs + 20_001,
    });
    f.repository.settleAttempt({
      attemptId: f.attempt.attemptId,
      state: 'SENT_UNKNOWN',
      actualCredits: null,
      actualBytes: null,
      knownCostMicrousd: 1,
      responseStatus: null,
      responseDigest: null,
      errorCode: null,
      settledAtMs: nowMs + 20_002,
    });
    expect(() =>
      f.repository.markSendIntentDurable({ claim, attemptId: attempt.attemptId, inputSnapshot: searchSnapshot(f.repository, attempt), nowMs: nowMs + 20_003 }),
    ).toThrow('PRODUCT_BUDGET_EXHAUSTED');
    expect(f.repository.listAttempts(next.operationId)[0]).toMatchObject({ state: 'RESERVED', intentAtMs: null });
  });

  it('keeps an old-day late fee in attempt history without charging the new daily bucket', () => {
    const f = pending();
    f.repository.recoverExpiredClaims(nowMs + 20_000);
    const nextDay = nowMs + 86_400_000;
    const refreshed = {
      ...f.searchProfile,
      confirmedCreditAllowance: {
        ...f.searchProfile.confirmedCreditAllowance!,
        observedAtMs: nextDay - 1,
        pools: [{ quotaPoolRef: 'default', remainingCredits: 1000, resetAtMs: nextDay + 86_400_000 }],
      },
    };
    create(f.repository, refreshed, 2, { atMs: nextDay });
    const before = f.database.get('SELECT * FROM se_external_search_budget_buckets');
    f.repository.settleAttempt({
      attemptId: f.attempt.attemptId,
      state: 'SENT_UNKNOWN',
      actualCredits: null,
      actualBytes: null,
      knownCostMicrousd: 23,
      responseStatus: null,
      responseDigest: null,
      errorCode: null,
      settledAtMs: nextDay + 1,
    });
    expect(f.database.get('SELECT * FROM se_external_search_budget_buckets')).toEqual(before);
    expect(f.repository.listAttempts(f.operation.operationId)[0]).toMatchObject({ knownCostMicrousd: 23, state: 'SENT_UNKNOWN' });
  });
});
