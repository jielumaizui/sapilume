import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunningCore } from '../composition/root.js';
import { SqliteSourceExternalSearchRepository } from '../adapters/sqlite/source-external-search-repository.js';
import { EXTERNAL_SEARCH_CUT_REDACTED } from '../modules/source-evidence/external-evidence-search.js';
import { externalSearchAuthorizationFixture, externalSearchProfileFixture } from '../test-support/external-search-operation-fixture.js';
import { judgmentHttpPayload, startJudgmentHttpFixture } from '../test-support/judgment-http-fixture.js';
import { loopbackHttp } from '../test-support/core-start-fixture.js';
import { JudgmentStandardPayloadV1Schema } from '../modules/cognition/judgment-standard-contract.js';
import { ExternalEvidenceSearchWork } from '../modules/source-evidence/external-evidence-work.js';
import { TAVILY_CREDENTIAL_SERVICE } from './external-search-profile-command.js';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';

const roots: string[] = [];
const cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});
const privateQuestion = 'What public maintenance evidence exists for MG_PRIVATE_QUERY?';
const privateUrl = 'https://evidence.example/private/MG_PRIVATE_URL?query=secret';
const privateTitle = 'MG_PRIVATE_RESULT_TITLE';

// The original counterexample's Core, USER standard, query and deletion owners are real.
// Provider acceptance/receipts are synthetic repository inputs; this suite opens no remote transport.
async function fixture() {
  const f = await startJudgmentHttpFixture(roots, cores);
  const { core } = f;
  await core.stack.stopBackgroundWork();
  core.stack.userControl.acknowledgeBookmark();
  core.stack.userControl.completeOnboarding('en');
  core.stack.p5Settings.configure({
    p5Enabled: true,
    judgmentStandardFormationEnabled: true,
    expectedP5Revision: 0,
    expectedJudgmentStandardFormationRevision: 0,
  });
  const standard = core.stack.judgmentStandards.create({
    commandId: randomUUID(),
    normativeText: 'I check maintenance history before choosing a dependency.',
    payload: JudgmentStandardPayloadV1Schema.parse(judgmentHttpPayload),
    temporalValidity: { kind: 'STANDING' },
    materialApplicabilityCovered: true,
    expectedP5Revision: 1,
    expectedJudgmentStandardFormationRevision: 1,
    expectedRestoreEpoch: 0,
  }).standard;
  const generations = core.stack.dataLifecycle.ownerGenerations();
  const requestId = randomUUID();
  const request = core.stack.externalEvidenceRequest.create({
    commandId: requestId,
    cognitionId: standard.cognitionId,
    expectedRevisionId: standard.revisionId,
    requirementOrdinal: 0,
    requestText: 'Find public evidence for maintenance history.',
    publicQuestion: privateQuestion,
    publicQuestionPubliclyApproved: true,
    expectedP5Revision: 1,
    expectedDataPermissionGeneration: generations.permissionGeneration,
    expectedDeletionGeneration: generations.deletionGeneration,
    expectedRestoreEpoch: 0,
  });
  const userId = core.stack.userControl.getState().userId;
  const source = core.stack.sourceEvidence.runFeedback.findCommand(userId, requestId)!.record;
  const nowMs = Date.now();
  const profile = externalSearchProfileFixture();
  const currentProfile = {
    ...profile,
    confirmedCreditAllowance: {
      ...profile.confirmedCreditAllowance!,
      observedAtMs: nowMs,
      pools: [{ quotaPoolRef: 'default', remainingCredits: 1000, resetAtMs: nowMs + 86_400_000 }],
    },
  };
  const authorization = { ...externalSearchAuthorizationFixture(currentProfile), userId };
  const repository = new SqliteSourceExternalSearchRepository(core.stack.db);
  const operation = repository.createOperation({
    userId,
    gap: request.gap,
    plan: request.plan,
    profile: currentProfile,
    authorization,
    credentialSlotOrdinal: 1,
    maximumFetchBytes: 5120,
    automatic: false,
    nowMs,
  });
  const owner = repository.claimDue(nowMs, 1, 300_000)[0]!;
  const claim = { operationId: owner.workId, claimToken: owner.claimToken, leaseUntilMs: owner.leaseUntilMs };
  const cut = { planId: request.plan.planId, roundOrdinal: 1 as const, queryDigest: request.plan.rounds[0]!.queryDigest };
  const attempt = repository.reserveAttempt({
    claim,
    kind: 'SEARCH',
    roundOrdinal: 1,
    resultId: null,
    requestDigest: cut.queryDigest,
    destination: { adapter: 'TAVILY_SEARCH_V1', destinationFingerprint: operation.destinationFingerprint },
    reservedBytes: 0,
    nowMs,
  });
  const intent = () => repository.markSendIntentDurable({ claim, attemptId: attempt.attemptId, inputSnapshot: { ...cut, maxResults: 5 }, nowMs });
  const sent = () => repository.markSent({ attemptId: attempt.attemptId, acceptedInputCut: cut, sentAtMs: nowMs });
  const settle = (state: 'SUCCEEDED' | 'FAILED_RETRYABLE' | 'FAILED_TERMINAL') =>
    repository.settleAttempt({
      attemptId: attempt.attemptId,
      state,
      actualCredits: 1,
      actualBytes: 0,
      knownCostMicrousd: null,
      responseStatus: state === 'SUCCEEDED' ? 200 : 429,
      responseDigest: 'a'.repeat(64),
      errorCode: state === 'SUCCEEDED' ? null : 'RATE_LIMITED',
      settledAtMs: nowMs,
    });
  const target = core.stack.sourceEvidence.findSourceDeletionTarget(source.sourceId)!;
  const preview = await core.stack.sourceDeletionCommands.previewCascade({
    requestId: randomUUID(),
    userId,
    sourceId: source.sourceId,
    expectedSourceGeneration: target.sourceGeneration,
  });
  const remove = () => core.stack.sourceDeletionCommands.confirmCascade({ previewId: preview.previewId, userId, sourceId: source.sourceId });
  return { ...f, repository, operation, owner, claim, cut, attempt, intent, sent, settle, remove, source, request, nowMs, currentProfile, authorization };
}

function assertDeleted(f: Awaited<ReturnType<typeof fixture>>) {
  const db = f.core.stack.db;
  expect(db.get('SELECT count(*) AS count FROM cg_external_evidence_query_plans WHERE plan_id=?', f.request.plan.planId)).toEqual({ count: 0 });
  expect(db.get('SELECT lifecycle_state FROM se_sources WHERE source_id=?', f.source.sourceId)).toEqual({ lifecycle_state: 'CONTENT_REMOVED' });
  for (const attempt of f.repository.listAttempts(f.operation.operationId)) {
    expect(attempt.acceptedInputCut).toEqual(EXTERNAL_SEARCH_CUT_REDACTED);
    expect(attempt.inputSnapshot).toBeNull();
  }
  const serialized = JSON.stringify({
    operation: f.repository.read(f.operation.operationId),
    attempts: f.repository.listAttempts(f.operation.operationId),
    results: f.repository.listResults(f.operation.operationId),
  });
  for (const canary of [privateQuestion, privateUrl, privateTitle]) expect(serialized).not.toContain(canary);
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
}

describe('MG01 real Source preview/confirm cascade', () => {
  it.each([false, true])('settles the original worker receipt without replaying an obsolete circuit after plan deletion (deleted: %s)', async (deleted) => {
    const f = await fixture();
    f.repository.cancelBeforeSend(f.attempt.attemptId, f.nowMs);
    const credentials = new InMemorySecureCredentialStore();
    await credentials.create(TAVILY_CREDENTIAL_SERVICE, 'credential-1', 'synthetic-secret');
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const outcome = { outcome: 'FAILED', code: 'QUOTA_POOL_EXHAUSTED', retryAfterMs: null } as const;
    let releaseResponse!: (value: typeof outcome) => void;
    const response = new Promise<typeof outcome>((resolve) => {
      releaseResponse = resolve;
    });
    const search = vi.fn(() => {
      expect(f.repository.listAttempts(f.operation.operationId).some((attempt) => attempt.state === 'SEND_INTENT_DURABLE')).toBe(true);
      markStarted();
      return response;
    });
    const fetch = vi.fn();
    const work = new ExternalEvidenceSearchWork({
      repository: f.repository,
      sourceEvidence: f.core.stack.sourceEvidence,
      credentials,
      search: { search },
      fetch: { fetch },
      access: {
        assertCurrent: () => ({ gap: f.request.gap, plan: f.request.plan, profile: f.currentProfile, authorization: f.authorization }),
        assertAcceptedCutCurrent: (operation) => f.core.stack.externalEvidenceSearch.assertAcceptedCutCurrent(operation),
        assessRound: vi.fn(),
        ensureSuccessor: vi.fn(),
        settleTerminalGap: vi.fn(),
      },
    });
    const executing = work.executeClaim(f.owner, new AbortController().signal);
    await Promise.race([started, executing]);
    if (deleted) f.core.stack.db.run('DELETE FROM cg_external_evidence_query_plans WHERE plan_id=?', f.request.plan.planId);
    f.repository.recordAllowance(f.authorization.userId, f.currentProfile, { ...f.currentProfile.confirmedCreditAllowance, observedAtMs: Date.now() + 1 });
    const circuits = f.core.stack.db.all('SELECT * FROM se_external_search_circuits');
    releaseResponse(outcome);
    await expect(executing).resolves.toBeUndefined();
    const receipt = f.repository.listAttempts(f.operation.operationId).find((attempt) => attempt.intentAtMs !== null)!;
    expect(receipt).toMatchObject({ state: 'FAILED_TERMINAL', responseStatus: 432, actualBytes: 0, actualCredits: null, knownCostMicrousd: null });
    if (deleted) {
      expect(receipt.acceptedInputCut).toEqual(EXTERNAL_SEARCH_CUT_REDACTED);
      expect(f.core.stack.db.all('SELECT * FROM se_external_search_circuits')).toEqual(circuits);
      expect(f.repository.read(f.operation.operationId)?.status).toBe('INVALIDATED');
    } else {
      expect(receipt.acceptedInputCut).toEqual(f.cut);
      expect(f.core.stack.db.all('SELECT state,reason_code FROM se_external_search_circuits')).toEqual([
        { state: 'OPEN_UNTIL', reason_code: 'QUOTA_POOL_EXHAUSTED' },
      ]);
    }
    expect(search).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(work.claimDue(Date.now() + 30_000, 1)).toEqual([]);
    expect(f.repository.listResults(f.operation.operationId)).toEqual([]);
  });

  it.each(['RESERVED', 'SEND_INTENT_DURABLE', 'SENT', 'SUCCEEDED', 'FAILED_RETRYABLE', 'FAILED_TERMINAL', 'SENT_UNKNOWN', 'CANCELLED_BEFORE_SEND'] as const)(
    'deletes a query Source with %s without losing existing intent, response or fee facts',
    async (state) => {
      const f = await fixture();
      if (state !== 'RESERVED') f.intent();
      if (['SENT', 'SUCCEEDED', 'FAILED_RETRYABLE', 'FAILED_TERMINAL'].includes(state)) f.sent();
      if (state === 'SUCCEEDED' || state === 'FAILED_RETRYABLE' || state === 'FAILED_TERMINAL') f.settle(state);
      if (state === 'SENT_UNKNOWN') f.repository.failClaim(f.claim, 'SYNTHETIC_UNKNOWN', f.nowMs);
      if (state === 'CANCELLED_BEFORE_SEND') f.repository.cancelBeforeSend(f.attempt.attemptId, f.nowMs);
      if (state === 'SUCCEEDED')
        f.repository.finishOperation({ claim: f.claim, status: 'COMPLETED', reason: 'SYNTHETIC_RECEIPT', resultSetDigest: null, nowMs: f.nowMs });
      const before = f.repository.listAttempts(f.operation.operationId)[0]!;
      const beforeOperation = f.repository.read(f.operation.operationId)!;
      await expect(f.remove()).resolves.toMatchObject({ completed: true });
      assertDeleted(f);
      const after = f.repository.listAttempts(f.operation.operationId)[0]!;
      for (const key of [
        'requestIdentity',
        'requestDigest',
        'intentAtMs',
        'sentAtMs',
        'actualCredits',
        'actualBytes',
        'knownCostMicrousd',
        'responseStatus',
        'responseDigest',
      ] as const)
        expect(after[key]).toEqual(before[key]);
      if (['SUCCEEDED', 'FAILED_RETRYABLE', 'FAILED_TERMINAL', 'SENT_UNKNOWN', 'CANCELLED_BEFORE_SEND'].includes(state)) expect(after.state).toBe(state);
      expect(f.repository.read(f.operation.operationId)!.sendIntentCount).toBe(beforeOperation.sendIntentCount);
      expect(f.repository.claimDue(f.nowMs + 360_000, 1, 10_000)).toEqual([]);
      if (state === 'SENT') {
        for (const suffix of ['', '/results']) {
          const response = await loopbackHttp({
            port: f.core.port,
            path: `/api/v1/p5/external-search/operations/${f.operation.operationId}${suffix}`,
            headers: f.readHeaders,
          });
          expect(response.status).toBe(200);
          for (const canary of [privateQuestion, privateUrl, privateTitle]) expect(response.body).not.toContain(canary);
        }
        const preview = await f.core.stack.supportBundle.preview();
        const destinationPath = join(roots[0]!, 'redacted-support.json');
        await f.core.stack.supportBundle.create({ previewId: preview.previewId, destinationPath });
        const outputs = readFileSync(destinationPath, 'utf8') + JSON.stringify(f.core.stack.db.all('SELECT * FROM app_activity_log'));
        for (const canary of [privateQuestion, privateUrl, privateTitle]) expect(outputs).not.toContain(canary);
      }
    },
    20_000,
  );

  it('redacts RATE_LIMITED queued work and permits no new claim after Source deletion', async () => {
    const f = await fixture();
    f.intent();
    f.sent();
    f.settle('FAILED_RETRYABLE');
    f.repository.deferClaim({ claim: f.claim, waitReason: 'PROVIDER_RATE_LIMITED', notBeforeMs: f.nowMs + 60_000, nowMs: f.nowMs });
    expect(f.repository.read(f.operation.operationId)?.status).toBe('QUEUED');
    await expect(f.remove()).resolves.toMatchObject({ completed: true });
    assertDeleted(f);
    expect(f.repository.claimDue(f.nowMs + 60_001, 1, 10_000)).toEqual([]);
  });

  it('retains late FETCH facts after deletion without republishing results, content, budget refunds or circuits', async () => {
    const f = await fixture();
    f.intent();
    f.sent();
    f.settle('SUCCEEDED');
    const resultId = randomUUID();
    f.repository.saveResults(f.claim, f.attempt.attemptId, 1, [
      {
        resultId,
        operationId: f.operation.operationId,
        roundOrdinal: 1,
        resultOrdinal: 1,
        title: privateTitle,
        canonicalUrl: privateUrl,
        publishedAtMs: null,
        providerScore: null,
        metadataDigest: 'b'.repeat(64),
        provenanceGroupKey: 'e'.repeat(64),
        fetchState: 'NOT_ATTEMPTED',
        rejectionReason: null,
        createdAtMs: f.nowMs,
      },
    ]);
    const fetch = f.repository.reserveAttempt({
      claim: f.claim,
      kind: 'FETCH',
      roundOrdinal: 1,
      resultId,
      requestDigest: 'c'.repeat(64),
      destination: { url: privateUrl, egressClass: 'PUBLIC_HTTPS_SSRF_GUARDED' },
      reservedBytes: 1024,
      nowMs: f.nowMs,
    });
    f.repository.markSendIntentDurable({
      claim: f.claim,
      attemptId: fetch.attemptId,
      inputSnapshot: { resultId, url: privateUrl, maximumBytes: 1024 },
      nowMs: f.nowMs,
    });
    expect(f.repository.read(f.operation.operationId)?.status).toBe('FETCHING');
    await expect(f.remove()).resolves.toMatchObject({ completed: true });
    assertDeleted(f);
    f.repository.settleInvalidated(f.nowMs + 1, f.operation.operationId);
    const budgets = f.core.stack.db.all('SELECT * FROM se_external_search_budget_buckets');
    const circuits = f.core.stack.db.all('SELECT * FROM se_external_search_circuits');
    f.repository.markSent({ attemptId: fetch.attemptId, acceptedInputCut: { resultId, url: privateUrl }, sentAtMs: f.nowMs + 2 });
    const receipt = {
      attemptId: fetch.attemptId,
      state: 'SUCCEEDED' as const,
      actualCredits: 0,
      actualBytes: 25,
      knownCostMicrousd: 0,
      responseStatus: 200,
      responseDigest: 'd'.repeat(64),
      errorCode: null,
      settledAtMs: f.nowMs + 2,
    };
    expect(f.repository.settleAttempt(receipt).firstSettlement).toBe(false);
    expect(f.repository.settleAttempt(receipt).firstSettlement).toBe(false);
    expect(f.repository.listAttempts(f.operation.operationId).find((attempt) => attempt.attemptId === fetch.attemptId)).toMatchObject({
      state: 'SENT_UNKNOWN',
      actualBytes: 25,
      knownCostMicrousd: 0,
      acceptedInputCut: EXTERNAL_SEARCH_CUT_REDACTED,
    });
    expect(() => f.repository.saveResults(f.claim, fetch.attemptId, 1, [])).toThrow();
    expect(() => f.core.stack.externalEvidenceSearch.assertAcceptedCutCurrent(f.repository.read(f.operation.operationId)!)).toThrow(
      'EXTERNAL_SEARCH_ACCEPTED_CUT_INVALIDATED',
    );
    expect(f.core.stack.db.all('SELECT * FROM se_external_search_budget_buckets')).toEqual(budgets);
    expect(f.core.stack.db.all('SELECT * FROM se_external_search_circuits')).toEqual(circuits);
    expect(f.core.stack.sourceEvidence.web.sourcesForOperation(f.operation.operationId)).toEqual([]);
    assertDeleted(f);
  });

  it('rolls back a failing plan cascade together with Source and attempt facts and can retry the same preview', async () => {
    const f = await fixture();
    f.intent();
    f.sent();
    const db = f.core.stack.db;
    const snapshot = () =>
      JSON.stringify([
        db.all('SELECT * FROM se_sources'),
        db.all('SELECT * FROM se_external_search_attempts'),
        db.all('SELECT * FROM cg_external_evidence_query_plans'),
        f.core.stack.dataLifecycle.ownerGenerations(),
      ]);
    const before = snapshot();
    db.exec(
      "CREATE TEMP TRIGGER fail_delete BEFORE DELETE ON cg_external_evidence_query_plans BEGIN SELECT RAISE(ABORT,'synthetic plan cascade failure'); END",
    );
    await expect(f.remove()).rejects.toThrow('synthetic plan cascade failure');
    expect(snapshot()).toBe(before);
    db.exec('DROP TRIGGER temp.fail_delete');
    await expect(f.remove()).resolves.toMatchObject({ completed: true });
    assertDeleted(f);
  });
});
