import { createHash, randomUUID } from 'node:crypto';
import type { PublicWebSendFact } from '../../adapters/external-search/public-web-transport.js';
import type { TavilySearchAdapter, TavilySearchOutcome, TavilySearchResultMetadata } from '../../adapters/external-search/tavily-search-adapter.js';
import type { GuardedPublicWebFetchAdapter, GuardedFetchOutcome } from '../../adapters/external-search/guarded-public-web-fetch-adapter.js';
import type { ExternalSearchExecutionSnapshot, SqliteSourceExternalSearchRepository } from '../../adapters/sqlite/source-external-search-repository.js';
import type { SecureCredentialStore } from '../../platform/platform-adapter.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { OwnerWorkClaim, OwnerWorkFailure, OwnerWorkParticipant } from '../../support/durable-work/owner-work-contract.js';
import type { ExternalEvidenceQueryPlan, ExternalEvidenceReformulationReason } from '../cognition/external-evidence-query-plan.js';
import type { EvidenceGapRecord } from '../cognition/evidence-gap-contract.js';
import type { ExternalSearchAuthorization } from '../data-lifecycle/external-search-authorization.js';
import type { ExternalSearchProfile } from '../user-control/external-search-profile-contract.js';
import { TAVILY_CREDENTIAL_SERVICE } from '../../application/external-search-profile-command.js';
import type {
  ExternalEvidenceSearchClaim,
  ExternalEvidenceSearchLiveCut,
  ExternalEvidenceSearchOperation,
  ExternalEvidenceSearchResult,
} from './external-evidence-search.js';
import type { SourceEvidence } from './source-evidence.js';

const SEARCH_LEASE_MS = 120_000;

export interface ExternalEvidenceExecutionCut {
  readonly gap: EvidenceGapRecord;
  readonly plan: ExternalEvidenceQueryPlan;
  readonly profile: ExternalSearchProfile;
  readonly authorization: ExternalSearchAuthorization;
}

export interface ExternalEvidenceExecutionAccess {
  /** Throws unless every current owner still matches the frozen operation cut. */
  assertCurrent(operation: ExternalEvidenceSearchOperation, purpose: 'SEARCH' | 'FETCH', nowMs: number): ExternalEvidenceExecutionCut;
  /** Allows an accepted fetch cut to drain, while delete/restore/gap barriers still block content commit. */
  assertAcceptedCutCurrent(operation: ExternalEvidenceSearchOperation): void;
  ensureSuccessor(input: {
    gap: EvidenceGapRecord;
    currentPlan: ExternalEvidenceQueryPlan;
    roundOneResultSetDigest: string;
    reformulationReason: ExternalEvidenceReformulationReason;
    nowMs: number;
  }): ExternalEvidenceQueryPlan;
  assessRound(input: { operationId: string; roundOrdinal: 1 | 2; signal: AbortSignal }): Promise<{
    state: 'ADDRESSED' | 'PARTIALLY_ADDRESSED' | 'CLOSED_UNRESOLVED' | 'PENDING';
    reformulationReason: ExternalEvidenceReformulationReason | null;
  }>;
  settleTerminalGap(input: { operationId: string; nowMs: number }): void;
}

function digestValue(value: unknown): unknown {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : value.toString();
  if (Array.isArray(value)) return value.map(digestValue);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, digestValue(item)]));
  return value;
}

function digest(value: unknown): string {
  return createHash('sha256')
    .update(canonicalJsonScj1(digestValue(value)), 'utf8')
    .digest('hex');
}

function canonicalMetadata(result: TavilySearchResultMetadata) {
  let url = result.url;
  try {
    url = new URL(result.url).href;
  } catch {
    // Preserve invalid provider metadata for an auditable fetch rejection.
  }
  return { ...result, url };
}

/** SourceEvidence-owned guarded search/fetch work. The runner sees only opaque claims. */
export class ExternalEvidenceSearchWork implements OwnerWorkParticipant {
  readonly participantId = 'source-external-evidence-search';
  readonly lane = 'MAINTENANCE' as const;

  constructor(
    private readonly dependencies: {
      readonly repository: SqliteSourceExternalSearchRepository;
      readonly access: ExternalEvidenceExecutionAccess;
      readonly sourceEvidence: Pick<SourceEvidence, 'web'>;
      readonly credentials: SecureCredentialStore;
      readonly search: Pick<TavilySearchAdapter, 'search'>;
      readonly fetch: Pick<GuardedPublicWebFetchAdapter, 'fetch'>;
      readonly claimLeaseMs?: number;
    },
  ) {}

  recoverExpiredClaims(nowMs: number): number {
    return this.dependencies.repository.recoverExpiredClaims(nowMs);
  }

  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    return this.dependencies.repository.claimDue(nowMs, limit, this.dependencies.claimLeaseMs ?? SEARCH_LEASE_MS);
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return claim.ownerId === this.participantId && this.dependencies.repository.renewClaim(this.searchClaim(claim), leaseUntilMs);
  }

  async executeClaim(ownerClaim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    if (ownerClaim.ownerId !== this.participantId || signal.aborted) throw new Error('EXTERNAL_SEARCH_CLAIM_INVALID');
    const claim = this.searchClaim(ownerClaim);
    for (;;) {
      if (signal.aborted) throw new Error('EXTERNAL_SEARCH_ABORTED');
      const snapshot = this.requireSnapshot(claim.operationId);
      const cut = this.dependencies.access.assertCurrent(snapshot.operation, 'SEARCH', Date.now());
      const round = snapshot.operation.roundCursor as 1 | 2;
      const queryRound = cut.plan.rounds[round - 1];
      if (queryRound === undefined || cut.plan.planId !== snapshot.operation.currentPlanId || cut.plan.canonicalDigest !== snapshot.operation.currentPlanDigest)
        throw new Error('EXTERNAL_SEARCH_PLAN_STALE');

      const completedSearch = this.dependencies.repository
        .listAttempts(claim.operationId)
        .some((attempt) => attempt.attemptKind === 'SEARCH' && attempt.roundOrdinal === round && attempt.state === 'SUCCEEDED');
      if (!completedSearch) {
        const searchFailure = await this.searchRound(claim, queryRound.publicQuestion, queryRound.queryDigest, round, signal);
        if (searchFailure === 'STOPPED') return;
        if (searchFailure !== null) {
          this.dependencies.repository.finishOperation({
            claim,
            status: this.aggregateStatus(claim.operationId),
            reason: searchFailure,
            resultSetDigest: this.resultSetDigest(claim.operationId, round),
            nowMs: Date.now(),
          });
          return;
        }
      }

      if (!(await this.fetchRound(claim, round, signal))) return;
      const current = this.requireSnapshot(claim.operationId).operation;
      const results = this.dependencies.repository.listResults(claim.operationId);
      const retentionDenied =
        cut.authorization.scope.retentionPolicy.kind === 'METADATA_ONLY' || results.some((result) => result.rejectionReason === 'RETENTION_PROHIBITED');
      const readableSourceCount = this.dependencies.sourceEvidence.web.sourcesForOperation(claim.operationId).length;
      const assessment =
        cut.authorization.scope.retentionPolicy.kind === 'METADATA_ONLY'
          ? null
          : await this.dependencies.access.assessRound({ operationId: claim.operationId, roundOrdinal: round, signal });
      if (
        assessment?.state === 'ADDRESSED' ||
        assessment?.state === 'PENDING' ||
        round === 2 ||
        current.sendIntentCount >= 2 ||
        current.fetchCount >= cut.plan.maxFetches ||
        assessment === null
      ) {
        const status = this.aggregateStatus(claim.operationId);
        this.dependencies.repository.transact(() => {
          this.dependencies.repository.finishOperation({
            claim,
            status,
            reason:
              assessment === null
                ? 'RETENTION_NOT_ALLOWED'
                : assessment.state === 'PENDING'
                  ? 'RELATION_ASSESSMENT_PENDING'
                  : readableSourceCount === 0
                    ? retentionDenied
                      ? 'RETENTION_NOT_ALLOWED'
                      : 'NO_READABLE_WEB_SOURCE'
                    : assessment.state === 'ADDRESSED'
                      ? 'READABLE_WEB_SOURCE'
                      : 'REQUIREMENT_NOT_COVERED',
            resultSetDigest: this.resultSetDigest(claim.operationId, round),
            nowMs: Date.now(),
          });
          if (assessment !== null && assessment.state !== 'PENDING' && (readableSourceCount > 0 || !retentionDenied))
            this.dependencies.access.settleTerminalGap({ operationId: claim.operationId, nowMs: Date.now() });
        });
        return;
      }

      if (round === 1 && current.sendIntentCount < 2) {
        const roundOneResults = results.filter((result) => result.roundOrdinal === 1);
        const reason: ExternalEvidenceReformulationReason =
          assessment?.reformulationReason ?? (roundOneResults.length === 0 ? 'ZERO_QUALIFYING_READABLE_SOURCE' : 'METADATA_ONLY_OR_UNREADABLE');
        const resultSetDigest = this.resultSetDigest(claim.operationId, 1);
        const successor = this.dependencies.access.ensureSuccessor({
          gap: cut.gap,
          currentPlan: cut.plan,
          roundOneResultSetDigest: resultSetDigest,
          reformulationReason: reason,
          nowMs: Date.now(),
        });
        this.dependencies.repository.adoptSuccessor({
          claim,
          expectedCurrentPlanGeneration: 1,
          plan: successor,
          roundOneResultSetDigest: resultSetDigest,
          nowMs: Date.now(),
        });
        continue;
      }

      throw new Error('EXTERNAL_SEARCH_ROUND_EXHAUSTION_INVALID');
    }
  }

  failClaim(claim: OwnerWorkClaim, failure: OwnerWorkFailure): void {
    if (claim.ownerId === this.participantId) this.dependencies.repository.failClaim(this.searchClaim(claim), failure.errorCode, Date.now());
  }

  private async searchRound(
    claim: ExternalEvidenceSearchClaim,
    publicQuestion: string,
    queryDigest: string,
    round: 1 | 2,
    signal: AbortSignal,
  ): Promise<string | null> {
    for (;;) {
      const snapshot = this.requireSnapshot(claim.operationId);
      const current = this.dependencies.access.assertCurrent(snapshot.operation, 'SEARCH', Date.now());
      if (snapshot.operation.sendIntentCount >= 2) return 'SEARCH_SEND_LIMIT_EXHAUSTED';
      const credential = await this.dependencies.credentials.read(TAVILY_CREDENTIAL_SERVICE, snapshot.credentialRef);
      if (credential === null) throw new Error('EXTERNAL_SEARCH_CREDENTIAL_MISSING');
      const attempt = this.dependencies.repository.reserveAttempt({
        claim,
        kind: 'SEARCH',
        roundOrdinal: round,
        resultId: null,
        requestDigest: queryDigest,
        destination: { adapter: 'TAVILY_SEARCH_V1', destinationFingerprint: snapshot.operation.destinationFingerprint },
        reservedBytes: 0,
        nowMs: Date.now(),
      });
      this.dependencies.repository.markSendIntentDurable({
        claim,
        attemptId: attempt.attemptId,
        inputSnapshot: { planId: current.plan.planId, roundOrdinal: round, queryDigest, maxResults: 5 },
        nowMs: Date.now(),
        validate: (operation) => {
          this.dependencies.access.assertCurrent(operation.operation, 'SEARCH', Date.now());
        },
      });
      let outcome: TavilySearchOutcome;
      try {
        outcome = await this.dependencies.search.search({
          query: publicQuestion,
          maxResults: 5,
          credential,
          signal,
        });
      } catch (error) {
        this.failTransport(claim, attempt.attemptId, { planId: current.plan.planId, roundOrdinal: round, queryDigest }, 'UNKNOWN', error);
      }
      const acceptedInputCut = { planId: current.plan.planId, roundOrdinal: round, queryDigest };
      if (outcome.outcome === 'TRANSPORT_FAILED') this.failTransport(claim, attempt.attemptId, acceptedInputCut, outcome.sendFact, outcome.error);
      if (outcome.outcome === 'SUCCEEDED') {
        const results: ExternalEvidenceSearchResult[] = outcome.results.map((raw, index) => {
          const metadata = canonicalMetadata(raw);
          return {
            resultId: randomUUID(),
            operationId: claim.operationId,
            roundOrdinal: round,
            resultOrdinal: index + 1,
            title: metadata.title,
            canonicalUrl: metadata.url,
            publishedAtMs: metadata.publishedAtMs,
            providerScore: metadata.score,
            metadataDigest: digest(metadata),
            provenanceGroupKey: digest({ canonicalUrl: metadata.url }),
            fetchState: 'NOT_ATTEMPTED',
            rejectionReason: null,
            createdAtMs: Date.now(),
          };
        });
        const acceptsContent = this.dependencies.repository.transact(() => {
          this.dependencies.repository.markSent({ attemptId: attempt.attemptId, acceptedInputCut, sentAtMs: Date.now() });
          const { firstSettlement } = this.dependencies.repository.settleAttempt({
            attemptId: attempt.attemptId,
            state: 'SUCCEEDED',
            actualCredits: outcome.actualCredits,
            actualBytes: 0,
            knownCostMicrousd: null,
            responseStatus: 200,
            responseDigest: digest(outcome),
            errorCode: null,
            settledAtMs: Date.now(),
          });
          if (!firstSettlement || !this.dependencies.repository.isCurrentClaim(claim)) return false;
          this.dependencies.repository.recordSearchOutcome({
            operationId: claim.operationId,
            attemptId: attempt.attemptId,
            code: 'SUCCEEDED',
            retryAfterMs: null,
            nowMs: Date.now(),
          });
          return true;
        });
        if (!acceptsContent) return 'STOPPED';
        this.dependencies.repository.transact(() => {
          const operation = this.dependencies.repository.assertAcceptedClaim(claim, attempt.attemptId);
          this.dependencies.access.assertAcceptedCutCurrent(operation);
          this.dependencies.repository.saveResults(claim, attempt.attemptId, round, results);
        });
        return null;
      }
      const retryable = outcome.code === 'RETRYABLE_PROVIDER_FAILURE';
      const settledAtMs = Date.now();
      const quotaResetAtMs =
        current.profile.confirmedCreditAllowance?.pools.find((pool) => pool.quotaPoolRef === snapshot.operation.quotaPoolRef)?.resetAtMs ?? null;
      const acceptsOutcome = this.dependencies.repository.transact(() => {
        this.dependencies.repository.markSent({ attemptId: attempt.attemptId, acceptedInputCut, sentAtMs: Date.now() });
        const { firstSettlement } = this.dependencies.repository.settleAttempt({
          attemptId: attempt.attemptId,
          state: retryable ? 'FAILED_RETRYABLE' : 'FAILED_TERMINAL',
          actualCredits: null,
          actualBytes: 0,
          knownCostMicrousd: null,
          responseStatus:
            outcome.code === 'AUTH_REQUIRED'
              ? 401
              : outcome.code === 'RATE_LIMITED'
                ? 429
                : outcome.code === 'QUOTA_POOL_EXHAUSTED'
                  ? 432
                  : outcome.code === 'BILLING_LIMIT_REACHED'
                    ? 433
                    : null,
          responseDigest: digest(outcome),
          errorCode: outcome.code,
          settledAtMs,
        });
        if (!firstSettlement || !this.dependencies.repository.isCurrentClaim(claim)) return false;
        this.dependencies.repository.recordSearchOutcome({
          operationId: claim.operationId,
          attemptId: attempt.attemptId,
          code: outcome.code,
          retryAfterMs:
            outcome.code === 'QUOTA_POOL_EXHAUSTED' ? (quotaResetAtMs == null ? null : Math.max(0, quotaResetAtMs - settledAtMs)) : outcome.retryAfterMs,
          nowMs: settledAtMs,
        });
        return true;
      });
      if (!acceptsOutcome) return 'STOPPED';
      if (outcome.code === 'QUOTA_POOL_EXHAUSTED') {
        if (this.requireSnapshot(claim.operationId).operation.sendIntentCount >= 2) return outcome.code;
        const nowMs = Date.now();
        if (this.dependencies.repository.switchAfterQuotaExhaustion({ claim, profile: current.profile, nowMs })) continue;
        this.dependencies.repository.deferClaim({
          claim,
          notBeforeMs: null,
          waitReason: 'ALL_QUOTA_POOLS_EXHAUSTED',
          nowMs,
        });
        return 'STOPPED';
      }
      if (outcome.code === 'RATE_LIMITED' && outcome.retryAfterMs !== null && this.requireSnapshot(claim.operationId).operation.sendIntentCount < 2) {
        const nowMs = Date.now();
        this.dependencies.repository.deferClaim({
          claim,
          notBeforeMs: nowMs + Math.max(1_000, outcome.retryAfterMs),
          waitReason: 'PROVIDER_RATE_LIMITED',
          nowMs,
        });
        return 'STOPPED';
      }
      if (!retryable || this.requireSnapshot(claim.operationId).operation.sendIntentCount >= 2) {
        return outcome.code;
      }
    }
  }

  private async fetchRound(claim: ExternalEvidenceSearchClaim, round: 1 | 2, signal: AbortSignal): Promise<boolean> {
    const priorUrls = new Set<string>();
    for (const result of this.dependencies.repository.listResults(claim.operationId)) {
      if (result.roundOrdinal < round && result.fetchState === 'FETCHED') priorUrls.add(result.canonicalUrl);
    }
    for (const result of this.dependencies.repository.listResults(claim.operationId).filter((candidate) => candidate.roundOrdinal === round)) {
      if (result.fetchState !== 'NOT_ATTEMPTED') continue;
      if (priorUrls.has(result.canonicalUrl)) {
        this.dependencies.repository.settleResult(result.resultId, 'REJECTED', 'DUPLICATE_DOCUMENT');
        continue;
      }
      const existingReceipt = this.dependencies.sourceEvidence.web
        .sourcesForOperation(claim.operationId)
        .find((receipt) => receipt.resultId === result.resultId);
      if (existingReceipt !== undefined) {
        this.dependencies.repository.settleResult(result.resultId, 'FETCHED', null);
        this.dependencies.repository.markQualifyingSource(claim.operationId, Date.now());
        priorUrls.add(result.canonicalUrl);
        continue;
      }
      const previousAttempt = this.dependencies.repository
        .listAttempts(claim.operationId)
        .find((attempt) => attempt.attemptKind === 'FETCH' && attempt.resultId === result.resultId && attempt.state !== 'RESERVED');
      if (previousAttempt !== undefined) {
        this.dependencies.repository.settleResult(result.resultId, 'FAILED', 'FETCH_RESPONSE_NOT_COMMITTED');
        continue;
      }
      const snapshot = this.requireSnapshot(claim.operationId);
      const current = this.dependencies.access.assertCurrent(snapshot.operation, 'FETCH', Date.now());
      if (current.authorization.scope.retentionPolicy.kind !== 'EXCERPT') {
        this.dependencies.repository.settleResult(result.resultId, 'REJECTED', 'RETENTION_NOT_ALLOWED');
        continue;
      }
      if (snapshot.operation.fetchCount >= current.plan.maxFetches) {
        this.dependencies.repository.settleResult(result.resultId, 'REJECTED', 'FETCH_LIMIT_REACHED');
        continue;
      }
      const maximumBytes = current.authorization.scope.maxRepresentationBytes;
      const attempt = this.dependencies.repository.reserveAttempt({
        claim,
        kind: 'FETCH',
        roundOrdinal: round,
        resultId: result.resultId,
        requestDigest: digest({ url: result.canonicalUrl, maximumBytes }),
        destination: { url: result.canonicalUrl, egressClass: current.authorization.scope.resultFetchEgressClass },
        reservedBytes: maximumBytes,
        nowMs: Date.now(),
      });
      this.dependencies.repository.markSendIntentDurable({
        claim,
        attemptId: attempt.attemptId,
        inputSnapshot: { resultId: result.resultId, url: result.canonicalUrl, maximumBytes },
        nowMs: Date.now(),
        validate: (operation) => {
          this.dependencies.access.assertCurrent(operation.operation, 'FETCH', Date.now());
        },
      });
      const acceptedInputCut = { resultId: result.resultId, url: result.canonicalUrl };
      const outcome = await this.dependencies.fetch
        .fetch({
          url: result.canonicalUrl,
          policy: { allowedPorts: [443], hostAllowlist: current.authorization.scope.hostAllowlist },
          allowedMediaTypes: current.authorization.scope.allowedMediaTypes,
          maximumBytes,
          maximumRedirects: 3,
          signal,
        })
        .catch((error: unknown) => this.failTransport(claim, attempt.attemptId, acceptedInputCut, 'UNKNOWN', error));
      if (outcome.outcome !== 'READABLE' && outcome.transportFailure !== null)
        this.failTransport(claim, attempt.attemptId, acceptedInputCut, outcome.sendFact, outcome.transportFailure.error);
      if (outcome.sendFact !== 'RESPONSE_RECEIVED')
        this.failTransport(claim, attempt.attemptId, acceptedInputCut, outcome.sendFact, Object.assign(new Error(outcome.code), { code: outcome.code }));
      if (!this.settleFetch(claim, result, attempt.attemptId, current, outcome)) return false;
      if (outcome.outcome === 'READABLE') priorUrls.add(result.canonicalUrl);
    }
    return true;
  }

  private settleFetch(
    claim: ExternalEvidenceSearchClaim,
    result: ExternalEvidenceSearchResult,
    attemptId: string,
    cut: ExternalEvidenceExecutionCut,
    outcome: GuardedFetchOutcome,
  ): boolean {
    const operationId = claim.operationId;
    const retentionPolicy = cut.authorization.scope.retentionPolicy;
    if (retentionPolicy.kind !== 'EXCERPT') throw new Error('EXTERNAL_SEARCH_RETENTION_INVALID');
    const acceptsContent = this.dependencies.repository.transact(() => {
      this.dependencies.repository.markSent({
        attemptId,
        acceptedInputCut: { resultId: result.resultId, url: result.canonicalUrl },
        sentAtMs: Date.now(),
      });
      const { firstSettlement } = this.dependencies.repository.settleAttempt({
        attemptId,
        state: outcome.outcome === 'READABLE' ? 'SUCCEEDED' : 'FAILED_TERMINAL',
        actualCredits: 0,
        actualBytes: outcome.outcome === 'READABLE' ? outcome.originalBytes.byteLength : null,
        knownCostMicrousd: 0,
        responseStatus: null,
        responseDigest:
          outcome.outcome === 'READABLE'
            ? digest({
                outcome: outcome.outcome,
                finalUrl: outcome.finalUrl,
                mediaType: outcome.mediaType,
                parserId: outcome.parserId,
                parserVersion: outcome.parserVersion,
                licensingClass: outcome.licensingClass,
                originalSha256: createHash('sha256').update(outcome.originalBytes).digest('hex'),
                canonicalSha256: createHash('sha256').update(outcome.canonicalBytes).digest('hex'),
                warnings: outcome.warnings,
                redirectCount: outcome.redirectCount,
              })
            : digest({ outcome: outcome.outcome, code: outcome.code }),
        errorCode: outcome.outcome === 'READABLE' ? null : outcome.code,
        settledAtMs: Date.now(),
      });
      return firstSettlement && this.dependencies.repository.isCurrentClaim(claim);
    });
    if (!acceptsContent) return false;
    this.dependencies.repository.transact(() => {
      const operation = this.dependencies.repository.assertAcceptedClaim(claim, attemptId);
      this.dependencies.access.assertAcceptedCutCurrent(operation);
      if (outcome.outcome !== 'READABLE') {
        this.dependencies.repository.settleResult(result.resultId, outcome.outcome === 'REJECTED' ? 'REJECTED' : 'FAILED', outcome.code);
        return;
      }
      const retrievedAtMs = Date.now();
      this.dependencies.sourceEvidence.web.commit({
        operationId,
        resultId: result.resultId,
        userId: cut.authorization.userId,
        displayName: result.title || new URL(outcome.finalUrl).hostname,
        resultUrl: result.canonicalUrl,
        canonicalUrl: outcome.finalUrl,
        originalBytes: outcome.originalBytes,
        canonicalBytes: outcome.canonicalBytes,
        parserId: outcome.parserId,
        parserVersion: outcome.parserVersion,
        licensingClass: outcome.licensingClass,
        warnings: outcome.warnings,
        permissionGeneration: cut.authorization.dataPermissionGeneration,
        deletionGeneration: cut.authorization.deletionGeneration,
        retrievedAtMs,
        publishedAtMs: result.publishedAtMs,
        author: null,
        publisher: new URL(outcome.finalUrl).hostname,
        expiresAtMs: retrievedAtMs + retentionPolicy.maxDurationDays * 86_400_000,
        provenanceGroupKey: result.provenanceGroupKey,
      });
      this.dependencies.repository.settleResult(result.resultId, 'FETCHED', null);
      this.dependencies.repository.markQualifyingSource(operationId, Date.now());
    });
    return true;
  }

  private failTransport(
    claim: ExternalEvidenceSearchClaim,
    attemptId: string,
    acceptedInputCut: ExternalEvidenceSearchLiveCut,
    sendFact: PublicWebSendFact,
    error: unknown,
  ): never {
    this.dependencies.repository.transact(() => {
      if (sendFact === 'NOT_SENT') this.dependencies.repository.cancelBeforeSend(attemptId, Date.now());
      if (sendFact === 'RESPONSE_RECEIVED') this.dependencies.repository.markSent({ attemptId, acceptedInputCut, sentAtMs: Date.now() });
      // The runner still owns current-claim failure settlement. Deleted claims need their existing retirement owner.
      if (!this.dependencies.repository.isCurrentClaim(claim)) this.dependencies.repository.settleInvalidated(Date.now(), claim.operationId);
    });
    if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') throw error;
    throw Object.assign(new Error('EXTERNAL_SEARCH_OUTCOME_UNKNOWN', { cause: error }), { code: 'EXTERNAL_SEARCH_OUTCOME_UNKNOWN' });
  }

  private resultSetDigest(operationId: string, throughRound: 1 | 2): string {
    return digest(
      this.dependencies.repository
        .listResults(operationId)
        .filter((result) => result.roundOrdinal <= throughRound)
        .map((result) => ({
          resultId: result.resultId,
          metadataDigest: result.metadataDigest,
          fetchState: result.fetchState,
          rejectionReason: result.rejectionReason,
        })),
    );
  }

  private aggregateStatus(operationId: string): 'COMPLETED' | 'PARTIAL' | 'FAILED' {
    const attempts = this.dependencies.repository.listAttempts(operationId);
    const completed = attempts.filter((attempt) => attempt.state === 'SUCCEEDED').length;
    const results = new Map(this.dependencies.repository.listResults(operationId).map((result) => [result.resultId, result.fetchState]));
    const failed = attempts.some(
      (attempt) =>
        attempt.state === 'SENT_UNKNOWN' ||
        attempt.state === 'FAILED_RETRYABLE' ||
        (attempt.state === 'FAILED_TERMINAL' && (attempt.attemptKind !== 'FETCH' || results.get(attempt.resultId ?? '') !== 'REJECTED')),
    );
    if (completed === 0) return 'FAILED';
    return failed ? 'PARTIAL' : 'COMPLETED';
  }

  private requireSnapshot(operationId: string): ExternalSearchExecutionSnapshot {
    const snapshot = this.dependencies.repository.executionSnapshot(operationId);
    if (snapshot === null) throw new Error('EXTERNAL_SEARCH_OPERATION_MISSING');
    return snapshot;
  }

  private searchClaim(claim: OwnerWorkClaim): ExternalEvidenceSearchClaim {
    return { operationId: claim.workId, claimToken: claim.claimToken, leaseUntilMs: claim.leaseUntilMs };
  }
}
