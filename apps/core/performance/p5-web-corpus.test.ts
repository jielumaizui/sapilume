import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterAll, expect, it, vi } from 'vitest';
import { SqliteCognitionExternalEvidencePlanStore } from '../src/adapters/sqlite/cognition-external-evidence-plan-store.js';
import { SqliteSourceExternalSearchRepository } from '../src/adapters/sqlite/source-external-search-repository.js';
import { openControlCenter } from '../src/composition/control-center-launcher.js';
import type { RunningCore } from '../src/composition/root.js';
import type { EvidenceGapRecord } from '../src/modules/cognition/evidence-gap-contract.js';
import type { ExternalEvidenceQueryPlan } from '../src/modules/cognition/external-evidence-query-plan.js';
import type { ExternalSearchAuthorization } from '../src/modules/data-lifecycle/external-search-authorization.js';
import type { ExternalEvidenceSearchClaim, ExternalEvidenceSearchResult } from '../src/modules/source-evidence/external-evidence-search.js';
import { FakePlatformAdapter } from '../src/platform/platform-adapter.js';
import { canonicalJsonScj1 } from '../src/support/canonical-json.js';
import { SqliteCognitionLexicalStore } from '../src/support/lexical-index/cognition-lexical-store.js';
import { freePort, loopbackHttp } from '../src/test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../src/test-support/isolated-agent-probes.mjs';
import { createJudgmentStandardCorpus } from './p5-judgment-corpus.js';

const DAY_MS = 86_400_000;
const METADATA_OPERATIONS = 400;
const READABLE_OPERATIONS = 600;
const TOTAL_OPERATIONS = METADATA_OPERATIONS + READABLE_OPERATIONS;
const EXCERPT_BYTE_LIMIT = 8 * 1024;
const WARMUPS = 3;
const SAMPLES = 30;
const roots: string[] = [];
const cores: RunningCore[] = [];
let executed = false;

afterAll(async () => {
  vi.restoreAllMocks();
  const errors: unknown[] = [];
  for (const core of cores.reverse()) {
    try {
      await core.close();
    } catch (error) {
      errors.push(error);
    }
  }
  for (const root of roots.reverse()) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      errors.push(error);
    }
  }
  if (!executed) errors.push(new Error('P5 Web performance denominator did not execute'));
  if (errors.length > 0) throw new AggregateError(errors, 'P5 Web performance cleanup failed');
});

function digest(value: unknown): string {
  return createHash('sha256').update(canonicalJsonScj1(value), 'utf8').digest('hex');
}

function percentile(samples: readonly number[], fraction: number): number {
  const sorted = [...samples].sort((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * fraction) - 1]!;
}

function resultSetDigest(repository: SqliteSourceExternalSearchRepository, operationId: string, throughRound: 1 | 2): string {
  return digest(
    repository
      .listResults(operationId)
      .filter((result) => result.roundOrdinal <= throughRound)
      .map(({ resultId, metadataDigest, fetchState, rejectionReason }) => ({ resultId, metadataDigest, fetchState, rejectionReason })),
  );
}

function resultMetadata(operationId: string, operationIndex: number, round: 1 | 2, nowMs: number): ExternalEvidenceSearchResult[] {
  return Array.from({ length: 5 }, (_, index) => {
    const url = `https://example.org/p5-performance/${operationIndex}/${round}/${index + 1}/${'maintenance-history-and-exit-cost/'.repeat(5)}`;
    return {
      resultId: randomUUID(),
      operationId,
      roundOrdinal: round,
      resultOrdinal: index + 1,
      title: `Synthetic public dependency report ${operationIndex}-${round}-${index + 1}`,
      canonicalUrl: url,
      publishedAtMs: nowMs - DAY_MS,
      providerScore: 0.8,
      metadataDigest: digest({ url, operationIndex, round, index }),
      provenanceGroupKey: digest({ operationIndex, upstream: round === 1 ? 'mirror' : index }),
      fetchState: 'NOT_ATTEMPTED',
      rejectionReason: null,
      createdAtMs: nowMs,
    };
  });
}

function searchRound(
  repository: SqliteSourceExternalSearchRepository,
  claim: ExternalEvidenceSearchClaim,
  plan: ExternalEvidenceQueryPlan,
  round: 1 | 2,
  operationIndex: number,
  nowMs: number,
): void {
  const query = plan.rounds[round - 1];
  if (query === undefined) throw new Error(`P5 query round ${round} missing`);
  const attempt = repository.reserveAttempt({
    claim,
    kind: 'SEARCH',
    roundOrdinal: round,
    resultId: null,
    requestDigest: query.queryDigest,
    destination: { adapter: 'TAVILY_SEARCH_V1', destinationFingerprint: repository.read(claim.operationId)!.destinationFingerprint },
    reservedBytes: 0,
    nowMs,
  });
  repository.markSendIntentDurable({
    claim,
    attemptId: attempt.attemptId,
    inputSnapshot: { planId: plan.planId, roundOrdinal: round, queryDigest: query.queryDigest, maxResults: 5 },
    nowMs,
  });
  repository.markSent({
    attemptId: attempt.attemptId,
    acceptedInputCut: { planId: plan.planId, roundOrdinal: round, queryDigest: query.queryDigest },
    sentAtMs: nowMs,
  });
  repository.settleAttempt({
    attemptId: attempt.attemptId,
    state: 'SUCCEEDED',
    actualCredits: 1,
    actualBytes: 0,
    knownCostMicrousd: 0,
    responseStatus: 200,
    responseDigest: digest({ operationIndex, round, response: 'SYNTHETIC_PUBLIC_METADATA' }),
    errorCode: null,
    settledAtMs: nowMs,
  });
  repository.saveResults(claim, attempt.attemptId, round, resultMetadata(claim.operationId, operationIndex, round, nowMs));
}

function commitReadableResults(
  core: RunningCore,
  repository: SqliteSourceExternalSearchRepository,
  claim: ExternalEvidenceSearchClaim,
  authorization: ExternalSearchAuthorization,
  nowMs: number,
  expiresInDays: number,
): { maxBytes: number; totalBytes: number } {
  let maxBufferedRepresentationBytes = 0;
  let totalRepresentationBytes = 0;
  const paragraph = 'Independent source details on maintenance history, exit cost, and release provenance.\n';
  for (const result of repository.listResults(claim.operationId).filter(({ roundOrdinal }) => roundOrdinal === 2)) {
    const body = Buffer.from(`Readable public maintenance evidence for ${result.canonicalUrl}.\n\n${paragraph.repeat(24)}`, 'utf8');
    maxBufferedRepresentationBytes = Math.max(maxBufferedRepresentationBytes, body.byteLength);
    totalRepresentationBytes += body.byteLength;
    const attempt = repository.reserveAttempt({
      claim,
      kind: 'FETCH',
      roundOrdinal: 2,
      resultId: result.resultId,
      requestDigest: digest({ url: result.canonicalUrl, maximumBytes: EXCERPT_BYTE_LIMIT }),
      destination: { url: result.canonicalUrl, egressClass: authorization.scope.resultFetchEgressClass },
      reservedBytes: EXCERPT_BYTE_LIMIT,
      nowMs,
    });
    repository.markSendIntentDurable({
      claim,
      attemptId: attempt.attemptId,
      inputSnapshot: { resultId: result.resultId, url: result.canonicalUrl, maximumBytes: EXCERPT_BYTE_LIMIT },
      nowMs,
    });
    repository.markSent({ attemptId: attempt.attemptId, acceptedInputCut: { resultId: result.resultId, url: result.canonicalUrl }, sentAtMs: nowMs });
    repository.settleAttempt({
      attemptId: attempt.attemptId,
      state: 'SUCCEEDED',
      actualCredits: 0,
      actualBytes: body.byteLength,
      knownCostMicrousd: 0,
      responseStatus: 200,
      responseDigest: digest(body.toString('utf8')),
      errorCode: null,
      settledAtMs: nowMs,
    });
    core.stack.sourceEvidence.web.commit({
      operationId: claim.operationId,
      resultId: result.resultId,
      userId: core.stack.userControl.getState().userId,
      displayName: result.title,
      resultUrl: result.canonicalUrl,
      canonicalUrl: result.canonicalUrl,
      originalBytes: body,
      canonicalBytes: body,
      parserId: 'text',
      parserVersion: 1,
      licensingClass: 'DECLARED_CC0',
      warnings: [],
      permissionGeneration: authorization.dataPermissionGeneration,
      deletionGeneration: authorization.deletionGeneration,
      retrievedAtMs: nowMs,
      publishedAtMs: result.publishedAtMs,
      author: 'Synthetic researcher',
      publisher: 'Synthetic institute',
      expiresAtMs: nowMs + expiresInDays * DAY_MS,
      provenanceGroupKey: result.provenanceGroupKey,
    });
    repository.settleResult(result.resultId, 'FETCHED', null);
  }
  repository.markQualifyingSource(claim.operationId, nowMs);
  return { maxBytes: maxBufferedRepresentationBytes, totalBytes: totalRepresentationBytes };
}

it('ingests 10k public result metadata and 3k readable Web excerpts through the existing owners and bounded budgets', async () => {
  executed = true;
  const root = mkdtempSync(join(tmpdir(), 'sapilume-p5-web-performance-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const uiDir = join(root, 'ui');
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
  const wallNowMs = Date.now();
  let nowMs = wallNowMs - 155 * DAY_MS;
  vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
  const { startCore } = await import('../dist/composition/root.js');
  const { coreRuntimePlatformPolicyFor } = await import('../dist/composition/core-runtime-platform-policy.js');
  const platform = new FakePlatformAdapter(dataDir);
  const core = (await startCore({
    runtimePlatformPolicy: coreRuntimePlatformPolicyFor(process.platform === 'win32' ? 'windows' : process.platform),
    dataDir,
    uiDir,
    platform,
    port: await freePort(),
    autoOpen: false,
    ...ISOLATED_AGENT_PROBES,
  })) as unknown as RunningCore;
  cores.push(core);
  if (process.platform === 'darwin' || process.platform === 'win32') {
    expect(core.stack.db.pragmaValue('journal_mode')).toBe('wal');
    expect(core.stack.db.pragmaValue('synchronous')).toBe(2);
    expect(core.stack.db.pragmaValue('wal_autocheckpoint')).toBe(0);
  }
  const baselinePages = core.stack.db.get<{ page_count: number }>('PRAGMA page_count')?.page_count ?? 0;
  const pageSize = core.stack.db.get<{ page_size: number }>('PRAGMA page_size')?.page_size ?? 0;
  core.stack.userControl.acknowledgeBookmark();
  core.stack.userControl.completeOnboarding('en');
  core.stack.p5Settings.configure({
    p5Enabled: true,
    judgmentStandardFormationEnabled: true,
    automaticSearchEnabled: true,
    expectedP5Revision: 0,
    expectedJudgmentStandardFormationRevision: 0,
    expectedAutomaticSearchRevision: 0,
  });
  const { cognitions } = createJudgmentStandardCorpus(core, TOTAL_OPERATIONS, 3, false);
  const profile = await core.stack.externalSearchProfile.save({
    expectedGeneration: 0,
    enabled: true,
    fetchEgressClass: 'PUBLIC_HTTPS_SSRF_GUARDED',
    resultHostAllowlist: [],
    credentialSlots: [1, 2, 3].map((ordinal) => ({
      ordinal,
      quotaPoolRef: ordinal === 3 ? 'pool-3' : 'default',
      credential: { action: 'set' as const, secret: `tvly-synthetic-performance-only-credential-${ordinal}` },
    })),
  });
  const preconditions = core.stack.externalSearchAuthorization.preconditions();
  const authorization = core.stack.externalSearchAuthorization.approve({
    commandId: randomUUID(),
    approvalText: 'Allow synthetic public evidence search and readable excerpts for performance testing.',
    scope: {
      allowedGapTargetKinds: ['USER_REQUEST'],
      queryPayloadClass: 'PUBLIC_ABSTRACTED_GAP_V1',
      allowRawUserTerms: false,
      providerApiDestinationFingerprint: profile.destinationFingerprint,
      resultFetchEgressClass: 'PUBLIC_HTTPS_SSRF_GUARDED',
      hostAllowlist: [],
      allowedMediaTypes: ['text/plain'],
      maxRepresentationBytes: EXCERPT_BYTE_LIMIT,
      retentionPolicy: { kind: 'EXCERPT', maxDurationDays: 365 },
      validUntilMs: null,
    },
    expectedAuthorizationGeneration: preconditions.authorizationGeneration,
    expectedP5Revision: preconditions.p5Revision,
    expectedAutomaticSearchRevision: preconditions.automaticSearchRevision,
    expectedProfileGeneration: profile.generation,
    expectedDataPermissionGeneration: preconditions.dataPermissionGeneration,
    expectedDeletionGeneration: preconditions.deletionGeneration,
    expectedRestoreEpoch: preconditions.restoreEpoch,
  });
  const repository = new SqliteSourceExternalSearchRepository(core.stack.db);
  const plans = new SqliteCognitionExternalEvidencePlanStore(core.stack.db);
  const started = performance.now();
  let previousDay = '';
  let sampledWalPeakBytes = 0;
  let maxBufferedRepresentationBytes = 0;
  let totalRepresentationBytes = 0;
  for (let index = 0; index < TOTAL_OPERATIONS; index += 1) {
    const dayIndex = index < METADATA_OPERATIONS ? Math.floor(index / 12) : 34 + Math.floor((index - METADATA_OPERATIONS) / 5);
    const daySlot = index < METADATA_OPERATIONS ? index % 12 : (index - METADATA_OPERATIONS) % 5;
    nowMs = wallNowMs - 155 * DAY_MS + dayIndex * DAY_MS + daySlot * 1_000;
    const day = new Date(nowMs).toISOString().slice(0, 10);
    if (day !== previousDay) {
      const bucket = core.stack.db.get<{ month_key: string; total_month_consumed: number }>(
        'SELECT month_key, total_month_consumed FROM se_external_search_budget_buckets WHERE user_id = ?',
        core.stack.userControl.getState().userId,
      );
      const monthUsed = bucket?.month_key === day.slice(0, 7) ? bucket.total_month_consumed : 0;
      const poolUsage = core.stack.db.all<{ quota_pool_ref: string; used: number }>(
        `SELECT attempt.quota_pool_ref, coalesce(sum(coalesce(attempt.actual_credits, attempt.reserved_credits)), 0) AS used
         FROM se_external_search_attempts AS attempt
         WHERE attempt.attempt_kind = 'SEARCH' AND attempt.intent_at_ms IS NOT NULL
           AND strftime('%Y-%m', attempt.intent_at_ms / 1000, 'unixepoch') = ?
         GROUP BY attempt.quota_pool_ref`,
        day.slice(0, 7),
      );
      const usedByPool = new Map(poolUsage.map(({ quota_pool_ref: poolRef, used }) => [poolRef, used]));
      repository.recordAllowance(core.stack.userControl.getState().userId, profile, {
        observedAtMs: nowMs,
        contractDigest: digest({ day, remainingCredits: 1_000 - monthUsed, usedByPool: [...usedByPool] }),
        pools: ['default', 'pool-3'].map((quotaPoolRef) => ({ quotaPoolRef, remainingCredits: 1_000 - (usedByPool.get(quotaPoolRef) ?? 0), resetAtMs: null })),
      });
      previousDay = day;
    }
    const standard = core.stack.judgmentStandards.read(cognitions[index]!);
    if (standard === null) throw new Error(`P5 Web corpus standard ${index} missing`);
    const generations = core.stack.dataLifecycle.ownerGenerations();
    const { gap, plan } = core.stack.externalEvidenceRequest.create({
      commandId: randomUUID(),
      cognitionId: standard.cognitionId,
      expectedRevisionId: standard.revisionId,
      requirementOrdinal: 0,
      requestText: `Please search external evidence for dependency ${index} maintenance.`,
      publicQuestion: `Public maintenance evidence for dependency ${index}`,
      publicQuestionPubliclyApproved: true,
      expectedP5Revision: 1,
      expectedDataPermissionGeneration: generations.permissionGeneration,
      expectedDeletionGeneration: generations.deletionGeneration,
      expectedRestoreEpoch: 0,
    });
    const activeProfile = core.stack.externalSearchProfile.read();
    if (activeProfile === null) throw new Error('P5 Web corpus profile missing');
    const operation = repository.createOperation({
      userId: core.stack.userControl.getState().userId,
      gap,
      plan,
      profile: activeProfile,
      authorization,
      credentialSlotOrdinal: (index % 3) + 1,
      maximumFetchBytes: 5 * EXCERPT_BYTE_LIMIT,
      automatic: false,
      nowMs,
    });
    const ownerClaim = repository.claimDue(nowMs, 1, 60_000)[0];
    if (ownerClaim?.workId !== operation.operationId) throw new Error(`P5 Web corpus operation ${index} was not claimed`);
    const claim = { operationId: operation.operationId, claimToken: ownerClaim.claimToken, leaseUntilMs: ownerClaim.leaseUntilMs };
    searchRound(repository, claim, plan, 1, index, nowMs);
    const roundOneDigest = resultSetDigest(repository, operation.operationId, 1);
    const successor = plans.ensureSuccessor({
      gap: gap as EvidenceGapRecord,
      expectedCurrentPlanId: plan.planId,
      expectedCurrentPlanGeneration: 1,
      roundOneResultSetDigest: roundOneDigest,
      reformulationReason: 'SINGLE_PROVENANCE_GROUP',
      nowMs,
    });
    repository.adoptSuccessor({ claim, expectedCurrentPlanGeneration: 1, plan: successor, roundOneResultSetDigest: roundOneDigest, nowMs });
    searchRound(repository, claim, successor, 2, index, nowMs);
    if (index >= METADATA_OPERATIONS) {
      const excerptBytes = commitReadableResults(core, repository, claim, authorization, nowMs, index < METADATA_OPERATIONS + 20 ? 60 : 365);
      maxBufferedRepresentationBytes = Math.max(maxBufferedRepresentationBytes, excerptBytes.maxBytes);
      totalRepresentationBytes += excerptBytes.totalBytes;
    }
    repository.finishOperation({
      claim,
      status: index >= METADATA_OPERATIONS ? 'PARTIAL' : 'FAILED',
      reason: index >= METADATA_OPERATIONS ? 'RELATION_ASSESSMENT_PENDING' : 'NO_READABLE_WEB_SOURCE',
      resultSetDigest: resultSetDigest(repository, operation.operationId, 2),
      nowMs,
    });
    if (index < METADATA_OPERATIONS) {
      plans.settleAssessedEvidence({
        operationId: operation.operationId,
        state: 'CLOSED_UNRESOLVED',
        sourceCutDigest: gap.sourceCutDigest,
        nowMs,
      });
    }
    sampledWalPeakBytes = Math.max(sampledWalPeakBytes, statSync(join(dataDir, 'sapilume.db-wal'), { throwIfNoEntry: false })?.size ?? 0);
  }
  const buildMs = performance.now() - started;
  const lexical = new SqliteCognitionLexicalStore(core.stack.db);
  const rebuildStarted = performance.now();
  const rebuildCount = lexical.rebuild(
    cognitions.map((cognitionId) => {
      const standard = core.stack.judgmentStandards.read(cognitionId);
      if (standard === null) throw new Error('P5 rebuild canonical standard missing');
      return { cognitionId, revisionId: standard.revisionId };
    }),
    nowMs,
  );
  expect(rebuildCount).toBe(TOTAL_OPERATIONS);
  expect(core.stack.judgmentStandards.read(cognitions[0]!)).not.toBeNull();
  expect(core.stack.db.get('SELECT count(*) AS count FROM se_external_search_results')).toEqual({ count: 10_000 });
  await core.stack.cognitionLexicalIndex.drainRebuild(nowMs, new AbortController().signal);
  const rebuildMs = performance.now() - rebuildStarted;
  expect(core.stack.cognitionLexicalIndex.projectionStatus().readiness).toBe('CURRENT');
  expect(rebuildMs).toBeLessThanOrEqual(30_000);
  vi.restoreAllMocks();
  expect(core.stack.db.get('SELECT count(*) AS count FROM se_external_search_results')).toEqual({ count: 10_000 });
  expect(core.stack.db.get('SELECT count(*) AS count FROM se_web_source_receipts')).toEqual({ count: 3_000 });
  expect(maxBufferedRepresentationBytes).toBeGreaterThanOrEqual(2_000);
  const longestUrlBytes = core.stack.db.get<{ bytes: number }>(
    'SELECT max(length(CAST(canonical_url AS BLOB))) AS bytes FROM se_external_search_results',
  )?.bytes;
  expect(longestUrlBytes).toBeGreaterThanOrEqual(200);
  expect(core.stack.db.get("SELECT count(*) AS count FROM se_sources WHERE source_kind = 'WEB'")).toEqual({ count: 3_000 });
  expect(core.stack.db.get("SELECT count(*) AS count FROM se_external_search_attempts WHERE attempt_kind = 'SEARCH' AND state = 'SUCCEEDED'")).toEqual({
    count: 2_000,
  });
  expect(core.stack.db.get("SELECT count(*) AS count FROM se_external_search_attempts WHERE attempt_kind = 'FETCH' AND state = 'SUCCEEDED'")).toEqual({
    count: 3_000,
  });
  expect(core.stack.db.get('SELECT count(*) AS count FROM se_external_search_budget_buckets')).toEqual({ count: 1 });
  expect(core.stack.db.all('SELECT quota_pool_ref FROM se_external_search_pool_usage ORDER BY quota_pool_ref')).toEqual([
    { quota_pool_ref: 'default' },
    { quota_pool_ref: 'pool-3' },
  ]);
  const webSources = core.stack.db.all<{ source_id: string; expires_at_ms: number }>('SELECT source_id, expires_at_ms FROM se_web_source_receipts');
  let expired = 0;
  for (const source of webSources) {
    const detail = core.stack.sourceEvidence.inspectSource(source.source_id);
    if (source.expires_at_ms <= wallNowMs) {
      expired += 1;
      expect(detail).toBeNull();
    } else {
      expect(detail?.spans.some(({ quote }) => quote.includes('Readable public maintenance evidence'))).toBe(true);
    }
  }
  expect(expired).toBe(100);
  const readable = webSources.filter(({ expires_at_ms: expiresAtMs }) => expiresAtMs > wallNowMs);
  const canonicalReadSamples: number[] = [];
  for (let index = 0; index < WARMUPS + SAMPLES; index += 1) {
    const startedAt = performance.now();
    const source = core.stack.sourceEvidence.inspectSource(readable[index]!.source_id);
    const elapsedMs = performance.now() - startedAt;
    expect(source?.spans.length).toBeGreaterThan(0);
    if (index >= WARMUPS) canonicalReadSamples.push(elapsedMs);
  }
  const canonicalReadP95 = percentile(canonicalReadSamples, 0.95);
  expect(canonicalReadP95).toBeLessThanOrEqual(2_000);
  await vi.waitFor(
    async () => {
      await core.stack.durableWorkRunner.runDueNow({ lanes: ['MAINTENANCE'] });
      expect(core.stack.readModelStatus.status('sources').readiness).toBe('CURRENT');
    },
    { timeout: 30_000 },
  );
  const opened = await openControlCenter({ runtimeRoot: dataDir }, platform);
  const ticket = new URLSearchParams(new URL(opened.openUrl).hash.slice(1)).get('sapilume-bootstrap');
  if (ticket === null) throw new Error('P5 Sources browser ticket missing');
  const canonical = new URL(core.url);
  const bootstrap = await loopbackHttp({
    port: core.port,
    path: '/api/v1/session/bootstrap',
    method: 'POST',
    headers: { host: canonical.host, origin: canonical.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ ticket }),
  });
  if (bootstrap.status !== 200) throw new Error(`P5 Sources session bootstrap failed: ${bootstrap.status}`);
  const { sessionToken } = JSON.parse(bootstrap.body) as { sessionToken: string };
  const sourceListSamples: number[] = [];
  for (let index = 0; index < WARMUPS + SAMPLES; index += 1) {
    const startedAt = performance.now();
    const response = await loopbackHttp({
      port: core.port,
      path: '/api/v1/sources?limit=50',
      headers: { host: canonical.host, origin: canonical.origin, 'x-sapilume-web-session': sessionToken },
      maximumResponseBytes: 128 * 1024,
    });
    const elapsedMs = performance.now() - startedAt;
    expect(response.status, response.body).toBe(200);
    expect((JSON.parse(response.body) as { readModel?: { readiness: string } }).readModel?.readiness).toBe('CURRENT');
    if (index >= WARMUPS) sourceListSamples.push(elapsedMs);
  }
  const sourceListP95 = percentile(sourceListSamples, 0.95);
  expect(sourceListP95).toBeLessThanOrEqual(750);
  const pageCount = core.stack.db.get<{ page_count: number }>('PRAGMA page_count')?.page_count ?? 0;
  const payloadBytes = core.stack.db.get<{
    source: number;
    standards: number;
    searchResults: number;
    checkpoints: number;
    summaries: number;
    queryPlans: number;
    sendIntents: number;
  }>(
    `SELECT
      (SELECT coalesce(sum(length(CAST(payload AS BLOB))), 0) FROM se_content_objects) AS source,
      (SELECT coalesce(sum(length(CAST(payload_json AS BLOB))), 0) FROM cg_judgment_standard_payloads) AS standards,
      (SELECT coalesce(sum(length(CAST(title AS BLOB)) + length(CAST(canonical_url AS BLOB))), 0) FROM se_external_search_results) AS searchResults,
      (SELECT coalesce(sum(length(CAST(owner_fact_refs_json AS BLOB))), 0) FROM cg_judgment_evidence_checkpoints) AS checkpoints,
      (SELECT coalesce(sum(length(CAST(summary_json AS BLOB))), 0) FROM cg_judgment_evidence_summaries) AS summaries,
      (SELECT coalesce(sum(length(CAST(snapshot_json AS BLOB))), 0) FROM cg_external_evidence_query_plans) AS queryPlans,
      (SELECT coalesce(sum(length(CAST(destination_json AS BLOB)) +
        coalesce(length(CAST(input_snapshot_json AS BLOB)), 0) +
        coalesce(length(CAST(accepted_input_cut_json AS BLOB)), 0)), 0)
        FROM se_external_search_attempts) AS sendIntents`,
  );
  if (payloadBytes === undefined || pageSize === 0) throw new Error('P5 Web corpus capacity denominator missing');
  const payload = Object.values(payloadBytes).reduce((total, bytes) => total + bytes, 0);
  const incrementBytes = (pageCount - baselinePages) * pageSize;
  const capacityLimitBytes = 2.5 * payload + 64 * 1024 * 1024;
  const fixtureDigest = digest({
    standards: core.stack.db.all('SELECT canonical_digest FROM cg_judgment_standard_payloads ORDER BY canonical_digest'),
    results: core.stack.db.all('SELECT canonical_url, metadata_digest, fetch_state FROM se_external_search_results ORDER BY canonical_url'),
    webSources: core.stack.db
      .all<{ canonical_url: string; content_sha256: string; expires_at_ms: number }>(
        'SELECT canonical_url, content_sha256, expires_at_ms FROM se_web_source_receipts ORDER BY canonical_url',
      )
      .map(({ canonical_url, content_sha256, expires_at_ms }) => ({
        canonical_url,
        content_sha256,
        expiresAfterStartMs: String(expires_at_ms - wallNowMs),
      })),
  });
  const metrics = {
    fixtureDigest,
    operations: TOTAL_OPERATIONS,
    metadata: 10_000,
    readableExcerpts: 3_000,
    buildMs,
    rebuildMs,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    warmups: WARMUPS,
    samples: SAMPLES,
    canonicalReadSamplesMs: canonicalReadSamples,
    sourceListSamplesMs: sourceListSamples,
    canonicalReadP95,
    sourceListP95,
    payloadBytes,
    payload,
    incrementBytes,
    capacityLimitBytes,
    sampledWalPeakBytes,
    averageExcerptBytes: totalRepresentationBytes / 3_000,
    maxBufferedRepresentationBytes,
    longestUrlBytes,
  };
  console.info(`P5 Web corpus: ${JSON.stringify(metrics)}`);
  expect(incrementBytes).toBeLessThanOrEqual(capacityLimitBytes);
}, 1_800_000);
