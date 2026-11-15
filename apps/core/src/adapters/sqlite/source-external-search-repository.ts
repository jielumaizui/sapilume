import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { ExternalEvidenceQueryPlan } from '../../modules/cognition/external-evidence-query-plan.js';
import type { EvidenceGapRecord } from '../../modules/cognition/evidence-gap-contract.js';
import type { ExternalSearchAuthorization } from '../../modules/data-lifecycle/external-search-authorization.js';
import {
  SearchSendSnapshot,
  FetchSendSnapshot,
  ExternalEvidenceSearchResultSchema,
  ExternalEvidenceSearchAttemptSchema,
  ExternalEvidenceSearchLiveCutSchema,
  EXTERNAL_SEARCH_CUT_UNKNOWN,
  type ExternalEvidenceSearchLiveCut,
  type ExternalEvidenceAttemptState,
  type ExternalEvidenceSearchAttempt,
  type ExternalEvidenceSearchClaim,
  type ExternalEvidenceSearchOperation,
  type ExternalEvidenceSearchOperationState,
  type ExternalEvidenceSearchResult,
} from '../../modules/source-evidence/external-evidence-search.js';
import type { ExternalSearchProfile } from '../../modules/user-control/external-search-profile-contract.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { SqliteDatabase } from './database.js';
import { ExternalEvidenceSearchConflict, utcDay, utcMonth } from './source-external-search-budget-store.js';
import { externalSearchBudgetLimits, SqliteExternalSearchClaimStore } from './source-external-search-claim-store.js';
import { decodeAttempt, decodeOperation, type AttemptRow, type OperationRow, type ResultRow } from './source-external-search-row-codec.js';

export { ExternalEvidenceSearchConflict, type ExternalSearchBudgetAvailability } from './source-external-search-budget-store.js';

export interface ExternalSearchExecutionSnapshot {
  readonly operation: ExternalEvidenceSearchOperation;
  readonly userId: string;
  readonly credentialRef: string;
  readonly claimToken: string | null;
  readonly leaseUntilMs: number | null;
  readonly reservedSearchRequests: number;
  readonly reservedSearchCredits: number;
  readonly reservedFetchRequests: number;
  readonly reservedFetchBytes: number;
}

/** SourceEvidence's single SQLite owner for operation, attempt, usage and circuit facts. */
export class SqliteSourceExternalSearchRepository extends SqliteExternalSearchClaimStore {
  constructor(db: SqliteDatabase) {
    super(db);
  }

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }

  createOperation(input: {
    readonly userId: string;
    readonly gap: EvidenceGapRecord;
    readonly plan: ExternalEvidenceQueryPlan;
    readonly profile: ExternalSearchProfile;
    readonly authorization: ExternalSearchAuthorization;
    readonly credentialSlotOrdinal: number;
    readonly maximumFetchBytes: number;
    readonly automatic: boolean;
    readonly nowMs: number;
  }): ExternalEvidenceSearchOperation {
    return this.db.transaction(() => {
      const existing = this.db.get<OperationRow>(
        'SELECT * FROM se_external_search_operations WHERE gap_id = ? AND gap_generation = ?',
        input.gap.gapId,
        input.gap.generation,
      );
      if (existing !== undefined) {
        const operation = decodeOperation(existing);
        if (operation.initialPlanId !== input.plan.planId || operation.initialPlanDigest !== input.plan.canonicalDigest)
          throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_OPERATION_CONFLICT');
        return operation;
      }
      const remainingSendIntents = input.plan.maxProviderSendIntents - this.causalRootSendIntents(input.userId, input.plan.causalRootRef);
      if (remainingSendIntents < 1) throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_SEND_LIMIT');
      const slot = input.profile.credentialSlots.find((candidate) => candidate.ordinal === input.credentialSlotOrdinal && candidate.status === 'READY');
      const allowance = input.profile.confirmedCreditAllowance;
      const pool = allowance?.pools.find((candidate) => candidate.quotaPoolRef === slot?.quotaPoolRef);
      if (
        slot === undefined ||
        allowance === null ||
        pool === undefined ||
        allowance.observedAtMs > input.nowMs ||
        input.nowMs - allowance.observedAtMs > 86_400_000 ||
        (pool.resetAtMs !== null && pool.resetAtMs <= input.nowMs)
      )
        throw new ExternalEvidenceSearchConflict('PROVIDER_ALLOWANCE_UNVERIFIED');
      if (this.circuitBlocked(slot.credentialRef, slot.quotaPoolRef, input.profile.destinationFingerprint, input.nowMs))
        throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_CIRCUIT_OPEN');
      this.reserveBudget({
        userId: input.userId,
        automatic: input.automatic,
        profile: input.profile,
        quotaPoolRef: slot.quotaPoolRef,
        limits: externalSearchBudgetLimits(input.profile),
        searchRequests: remainingSendIntents,
        searchCredits: remainingSendIntents,
        fetchRequests: input.plan.maxFetches,
        fetchBytes: input.maximumFetchBytes,
        nowMs: input.nowMs,
      });
      const operationId = randomUUID();
      this.db.run(
        `INSERT INTO se_external_search_operations (
           operation_id, user_id, trigger_kind, priority_rank, status,
           gap_id, gap_generation, judgment_revision_id, checkpoint_id,
           initial_plan_id, initial_plan_digest, current_plan_id, current_plan_digest,
           current_plan_generation, round_cursor, causal_root_ref, auto_search_depth,
           profile_id, profile_generation, destination_fingerprint, credential_ref,
           credential_slot_ordinal, quota_pool_ref, authorization_id, authorization_generation,
           search_permission_id, fetch_permission_id, data_permission_generation,
           deletion_generation, restore_epoch, reserved_search_requests,
           reserved_search_credits, reserved_fetch_requests, reserved_fetch_bytes,
           reserved_cost_microusd, maximum_fetch_bytes, budget_day_key, budget_month_key,
           not_before_ms, generation, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, 'QUEUED', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 1, ?, ?)`,
        operationId,
        input.userId,
        input.automatic ? 'AUTOMATIC_CHECKPOINT' : 'USER_REQUEST',
        input.automatic ? (input.gap.requirement.role === 'CHALLENGE' ? 1 : 2) : 0,
        input.gap.gapId,
        input.gap.generation,
        input.gap.target.judgmentRevisionId,
        input.plan.checkpointId,
        input.plan.planId,
        input.plan.canonicalDigest,
        input.plan.planId,
        input.plan.canonicalDigest,
        input.plan.planGeneration,
        input.gap.causalRootRef,
        input.gap.autoSearchDepth,
        input.profile.profileId,
        input.profile.generation,
        input.profile.destinationFingerprint,
        slot.credentialRef,
        slot.ordinal,
        slot.quotaPoolRef,
        input.authorization.authorizationId,
        input.authorization.generation,
        input.authorization.searchPermissionId,
        input.authorization.fetchPermissionId,
        input.authorization.dataPermissionGeneration,
        input.authorization.deletionGeneration,
        input.authorization.restoreEpoch,
        remainingSendIntents,
        remainingSendIntents,
        input.plan.maxFetches,
        input.maximumFetchBytes,
        input.maximumFetchBytes,
        utcDay(input.nowMs),
        utcMonth(input.nowMs),
        input.nowMs,
        input.nowMs,
        input.nowMs,
      );
      return this.require(operationId);
    });
  }

  readForGap(gapId: string, gapGeneration: number): ExternalEvidenceSearchOperation | null {
    const row = this.db.get<OperationRow>('SELECT * FROM se_external_search_operations WHERE gap_id = ? AND gap_generation = ?', gapId, gapGeneration);
    return row === undefined ? null : decodeOperation(row);
  }

  read(operationId: string): ExternalEvidenceSearchOperation | null {
    const row = this.db.get<OperationRow>('SELECT * FROM se_external_search_operations WHERE operation_id = ?', operationId);
    return row === undefined ? null : decodeOperation(row);
  }

  executionSnapshot(operationId: string): ExternalSearchExecutionSnapshot | null {
    const row = this.db.get<OperationRow>('SELECT * FROM se_external_search_operations WHERE operation_id = ?', operationId);
    return row === undefined
      ? null
      : {
          operation: decodeOperation(row),
          userId: row.user_id,
          credentialRef: row.credential_ref,
          claimToken: row.claim_token,
          leaseUntilMs: row.lease_until_ms,
          reservedSearchRequests: row.reserved_search_requests,
          reservedSearchCredits: row.reserved_search_credits,
          reservedFetchRequests: row.reserved_fetch_requests,
          reservedFetchBytes: row.reserved_fetch_bytes,
        };
  }

  reserveAttempt(input: {
    readonly claim: ExternalEvidenceSearchClaim;
    readonly kind: 'SEARCH' | 'FETCH';
    readonly roundOrdinal: 1 | 2;
    readonly resultId: string | null;
    readonly requestDigest: string;
    readonly destination: Readonly<Record<string, unknown>>;
    readonly reservedBytes: number;
    readonly nowMs: number;
  }): ExternalEvidenceSearchAttempt {
    return this.db.transaction(() => {
      const operation = this.claimed(input.claim);
      if (input.kind === 'SEARCH' && this.causalRootSendIntents(operation.userId, operation.operation.causalRootRef) >= 2)
        throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_SEND_LIMIT');
      if (input.kind === 'FETCH' && (input.resultId === null || operation.operation.fetchCount >= 5))
        throw new ExternalEvidenceSearchConflict('EXTERNAL_FETCH_LIMIT');
      const attemptId = randomUUID();
      const requestIdentity = randomUUID();
      this.db.run(
        `INSERT INTO se_external_search_attempts (
           attempt_id, operation_id, attempt_kind, round_ordinal, result_id,
           request_identity, state, request_digest, destination_json,
           credential_ref, credential_slot_ordinal, quota_pool_ref,
           reserved_credits, reserved_requests, reserved_bytes, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, 'RESERVED', ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        attemptId,
        input.claim.operationId,
        input.kind,
        input.roundOrdinal,
        input.resultId,
        requestIdentity,
        input.requestDigest,
        canonicalJsonScj1(input.destination),
        input.kind === 'SEARCH' ? operation.credentialRef : null,
        input.kind === 'SEARCH' ? operation.operation.credentialSlotOrdinal : null,
        input.kind === 'SEARCH' ? operation.operation.quotaPoolRef : null,
        input.kind === 'SEARCH' ? 1 : 0,
        input.reservedBytes,
        input.nowMs,
      );
      return this.requireAttempt(attemptId);
    });
  }

  markSendIntentDurable(input: {
    readonly claim: ExternalEvidenceSearchClaim;
    readonly attemptId: string;
    readonly inputSnapshot: z.infer<typeof SearchSendSnapshot> | z.infer<typeof FetchSendSnapshot>;
    readonly nowMs: number;
    readonly validate?: ((operation: ExternalSearchExecutionSnapshot, attempt: ExternalEvidenceSearchAttempt) => void) | undefined;
  }): ExternalEvidenceSearchAttempt {
    return this.db.transaction(() => {
      const operation = this.claimed(input.claim);
      const attempt = this.requireAttempt(input.attemptId);
      if (attempt.operationId !== input.claim.operationId || attempt.state !== 'RESERVED')
        throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_ATTEMPT_STALE');
      let snapshotJson: string;
      if (attempt.attemptKind === 'SEARCH') {
        if (this.causalRootSendIntents(operation.userId, operation.operation.causalRootRef) >= 2)
          throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_SEND_LIMIT');
        const snapshot = SearchSendSnapshot.parse(input.inputSnapshot);
        if (snapshot.roundOrdinal !== attempt.roundOrdinal || snapshot.queryDigest !== attempt.requestDigest)
          throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_ATTEMPT_STALE');
        snapshotJson = canonicalJsonScj1(snapshot);
      } else {
        const snapshot = FetchSendSnapshot.parse(input.inputSnapshot);
        if (snapshot.resultId !== attempt.resultId || snapshot.maximumBytes !== attempt.reservedBytes)
          throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_ATTEMPT_STALE');
        snapshotJson = canonicalJsonScj1(snapshot);
      }
      input.validate?.(operation, attempt);
      const reservation = this.db.get<{ budget_day_key: string; budget_month_key: string }>(
        'SELECT budget_day_key, budget_month_key FROM se_external_search_operations WHERE operation_id = ?',
        input.claim.operationId,
      );
      const budget = this.db.get<{
        day_key: string;
        month_key: string;
        last_observed_at_ms: number;
        total_day_reserved: number;
        total_month_reserved: number;
        fetch_day_reserved: number;
        fetch_bytes_reserved: number;
        known_cost_microusd_consumed: number;
        known_cost_microusd_reserved: number;
      }>(
        `SELECT day_key, month_key, last_observed_at_ms, total_day_reserved,
                total_month_reserved, fetch_day_reserved, fetch_bytes_reserved,
                known_cost_microusd_consumed, known_cost_microusd_reserved
         FROM se_external_search_budget_buckets WHERE user_id = ?`,
        operation.userId,
      );
      if (
        reservation?.budget_day_key !== utcDay(input.nowMs) ||
        reservation.budget_month_key !== utcMonth(input.nowMs) ||
        budget?.day_key !== utcDay(input.nowMs) ||
        budget.month_key !== utcMonth(input.nowMs) ||
        budget.last_observed_at_ms > input.nowMs ||
        budget.total_day_reserved < operation.reservedSearchRequests ||
        budget.total_month_reserved < operation.reservedSearchCredits ||
        budget.fetch_day_reserved < operation.reservedFetchRequests ||
        budget.fetch_bytes_reserved < operation.reservedFetchBytes
      )
        throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_BUDGET_STALE');
      // The current profile contract fixes the monetary daily limit at zero.
      if (budget.known_cost_microusd_consumed + budget.known_cost_microusd_reserved > 0) throw new ExternalEvidenceSearchConflict('PRODUCT_BUDGET_EXHAUSTED');
      if (attempt.attemptKind === 'SEARCH') {
        const sentSearches =
          this.db.get<{ count: number }>(
            `SELECT count(*) AS count FROM se_external_search_attempts
             WHERE operation_id = ? AND attempt_kind = 'SEARCH' AND intent_at_ms IS NOT NULL`,
            input.claim.operationId,
          )?.count ?? 0;
        const pool = this.db.get<{
          profile_generation: number;
          allowance_observed_at_ms: number;
          reset_at_ms: number | null;
          reserved_credits: number;
        }>(
          `SELECT profile_generation, allowance_observed_at_ms, reset_at_ms, reserved_credits
           FROM se_external_search_pool_usage WHERE user_id = ? AND quota_pool_ref = ?`,
          operation.userId,
          operation.operation.quotaPoolRef,
        );
        if (
          pool?.profile_generation !== operation.operation.profileGeneration ||
          pool.allowance_observed_at_ms > input.nowMs ||
          input.nowMs - pool.allowance_observed_at_ms > 86_400_000 ||
          (pool.reset_at_ms !== null && pool.reset_at_ms <= input.nowMs) ||
          pool.reserved_credits < operation.reservedSearchCredits - sentSearches ||
          this.circuitBlocked(operation.credentialRef, operation.operation.quotaPoolRef, operation.operation.destinationFingerprint, input.nowMs)
        )
          throw new ExternalEvidenceSearchConflict('PROVIDER_ALLOWANCE_STALE');
      }
      const changed = this.db.run(
        `UPDATE se_external_search_attempts
         SET state = 'SEND_INTENT_DURABLE', input_snapshot_json = ?, intent_at_ms = ?
         WHERE attempt_id = ? AND state = 'RESERVED'`,
        snapshotJson,
        input.nowMs,
        input.attemptId,
      ).changes;
      if (changed !== 1) throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_ATTEMPT_STALE');
      this.db.run(
        `UPDATE se_external_search_operations
         SET send_intent_count = send_intent_count + ?, fetch_count = fetch_count + ?,
             status = ?, generation = generation + 1, updated_at_ms = ?
         WHERE operation_id = ? AND claim_token = ?`,
        attempt.attemptKind === 'SEARCH' ? 1 : 0,
        attempt.attemptKind === 'FETCH' ? 1 : 0,
        attempt.attemptKind === 'FETCH' ? 'FETCHING' : operation.operation.status,
        input.nowMs,
        input.claim.operationId,
        input.claim.claimToken,
      );
      return this.requireAttempt(input.attemptId);
    });
  }

  adoptSuccessor(input: {
    readonly claim: ExternalEvidenceSearchClaim;
    readonly expectedCurrentPlanGeneration: 1;
    readonly plan: ExternalEvidenceQueryPlan;
    readonly roundOneResultSetDigest: string;
    readonly nowMs: number;
  }): ExternalEvidenceSearchOperation {
    return this.db.transaction(() => {
      const current = this.claimed(input.claim).operation;
      if (
        current.currentPlanGeneration !== input.expectedCurrentPlanGeneration ||
        input.plan.planGeneration !== 2 ||
        input.plan.parentPlanRef !== current.currentPlanId ||
        input.plan.gapId !== current.gapId ||
        input.plan.gapGeneration !== current.gapGeneration ||
        input.plan.rounds[1].prerequisiteRoundRef !== input.roundOneResultSetDigest
      )
        throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_PLAN_STALE');
      const changed = this.db.run(
        `UPDATE se_external_search_operations
         SET current_plan_id = ?, current_plan_digest = ?, current_plan_generation = 2,
             round_cursor = 2, result_set_digest = ?, status = 'SEARCHING', wait_reason = NULL,
             generation = generation + 1, updated_at_ms = ?
         WHERE operation_id = ? AND claim_token = ? AND current_plan_generation = 1`,
        input.plan.planId,
        input.plan.canonicalDigest,
        input.roundOneResultSetDigest,
        input.nowMs,
        input.claim.operationId,
        input.claim.claimToken,
      ).changes;
      if (changed !== 1) throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_PLAN_STALE');
      return this.require(input.claim.operationId);
    });
  }

  markSent(input: {
    readonly attemptId: string;
    readonly acceptedInputCut: ExternalEvidenceSearchLiveCut;
    readonly sentAtMs: number;
  }): ExternalEvidenceSearchAttempt {
    return this.db.transaction(() => {
      const attempt = this.requireAttempt(input.attemptId);
      const cut = ExternalEvidenceSearchLiveCutSchema.parse(input.acceptedInputCut);
      const operation = this.require(attempt.operationId);
      if (
        attempt.state === 'RESERVED' ||
        attempt.state === 'CANCELLED_BEFORE_SEND' ||
        ('planId' in cut
          ? attempt.attemptKind !== 'SEARCH' ||
            cut.roundOrdinal !== attempt.roundOrdinal ||
            cut.queryDigest !== attempt.requestDigest ||
            cut.planId !== (attempt.roundOrdinal === 1 ? operation.initialPlanId : operation.currentPlanId)
          : attempt.attemptKind !== 'FETCH' || cut.resultId !== attempt.resultId)
      )
        throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_ATTEMPT_STALE');
      const priorCut = attempt.acceptedInputCut;
      if (priorCut !== null && !('schema' in priorCut) && canonicalJsonScj1(priorCut) !== canonicalJsonScj1(cut))
        throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_RECEIPT_CONFLICT');
      const next = ExternalEvidenceSearchAttemptSchema.parse({
        ...attempt,
        state: attempt.state === 'SEND_INTENT_DURABLE' ? 'SENT' : attempt.state,
        acceptedInputCut: priorCut !== null && 'schema' in priorCut ? priorCut : cut,
        // sentAt records the first confirmed observation, including a late response after recovery.
        sentAtMs: attempt.sentAtMs ?? input.sentAtMs,
      });
      this.db.run(
        `UPDATE se_external_search_attempts SET state = ?, accepted_input_cut_json = ?, sent_at_ms = ? WHERE attempt_id = ?`,
        next.state,
        canonicalJsonScj1(next.acceptedInputCut),
        next.sentAtMs,
        input.attemptId,
      );
      return this.requireAttempt(input.attemptId);
    });
  }

  settleAttempt(input: {
    readonly attemptId: string;
    readonly state: Extract<ExternalEvidenceAttemptState, 'SUCCEEDED' | 'FAILED_RETRYABLE' | 'FAILED_TERMINAL' | 'SENT_UNKNOWN'>;
    readonly actualCredits: number | null;
    readonly actualBytes: number | null;
    readonly knownCostMicrousd: number | null;
    readonly responseStatus: number | null;
    readonly responseDigest: string | null;
    readonly errorCode: string | null;
    readonly settledAtMs: number;
  }): { readonly attempt: ExternalEvidenceSearchAttempt; readonly firstSettlement: boolean } {
    return this.db.transaction(() => {
      const attempt = this.requireAttempt(input.attemptId);
      const firstSettlement = attempt.state === 'SEND_INTENT_DURABLE' || attempt.state === 'SENT';
      if (
        attempt.state === 'RESERVED' ||
        attempt.state === 'CANCELLED_BEFORE_SEND' ||
        (!firstSettlement && attempt.state !== 'SENT_UNKNOWN' && attempt.state !== input.state)
      )
        throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_ATTEMPT_STALE');
      const facts = {
        actualCredits: input.actualCredits,
        actualBytes: input.actualBytes,
        knownCostMicrousd: input.knownCostMicrousd,
        responseStatus: input.responseStatus,
        responseDigest: input.responseDigest,
      };
      for (const key of Object.keys(facts) as (keyof typeof facts)[]) {
        if (attempt[key] !== null && facts[key] !== null && attempt[key] !== facts[key])
          throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_RECEIPT_CONFLICT');
      }
      const next = ExternalEvidenceSearchAttemptSchema.parse({
        ...attempt,
        state: firstSettlement ? input.state : attempt.state,
        acceptedInputCut: attempt.acceptedInputCut ?? (input.state === 'SENT_UNKNOWN' ? EXTERNAL_SEARCH_CUT_UNKNOWN : null),
        actualCredits: attempt.actualCredits ?? input.actualCredits,
        actualBytes: attempt.actualBytes ?? input.actualBytes,
        knownCostMicrousd: attempt.knownCostMicrousd ?? input.knownCostMicrousd,
        responseStatus: attempt.responseStatus ?? input.responseStatus,
        responseDigest: attempt.responseDigest ?? input.responseDigest,
        errorCode: firstSettlement ? input.errorCode : attempt.errorCode,
        settledAtMs: firstSettlement ? input.settledAtMs : attempt.settledAtMs,
      });
      this.db.run(
        `UPDATE se_external_search_attempts
         SET state = ?, accepted_input_cut_json = ?, actual_credits = ?, actual_bytes = ?,
             known_cost_microusd = ?, response_status = ?, response_digest = ?, error_code = ?, settled_at_ms = ?
         WHERE attempt_id = ?`,
        next.state,
        canonicalJsonScj1(next.acceptedInputCut),
        next.actualCredits,
        next.actualBytes,
        next.knownCostMicrousd,
        next.responseStatus,
        next.responseDigest,
        next.errorCode,
        next.settledAtMs,
        input.attemptId,
      );
      if (attempt.knownCostMicrousd === null && next.knownCostMicrousd !== null)
        this.addSettledKnownCost(input.attemptId, next.knownCostMicrousd, input.settledAtMs);
      return { attempt: this.requireAttempt(input.attemptId), firstSettlement };
    });
  }

  cancelBeforeSend(attemptId: string, nowMs: number): ExternalEvidenceSearchAttempt {
    return this.db.transaction(() => {
      const attempt = this.requireAttempt(attemptId);
      // Recovery already charged an upper bound. A late NOT_SENT observation cannot refund or reopen it.
      if (attempt.state === 'SENT_UNKNOWN' || attempt.state === 'CANCELLED_BEFORE_SEND') return attempt;
      if (!['RESERVED', 'SEND_INTENT_DURABLE'].includes(attempt.state) || attempt.sentAtMs !== null)
        throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_ATTEMPT_STALE');
      this.db.run(`UPDATE se_external_search_attempts SET state = 'CANCELLED_BEFORE_SEND', settled_at_ms = ? WHERE attempt_id = ?`, nowMs, attemptId);
      return this.requireAttempt(attemptId);
    });
  }

  isCurrentClaim(claim: ExternalEvidenceSearchClaim): boolean {
    const current = this.executionSnapshot(claim.operationId);
    return (
      current !== null &&
      current.claimToken === claim.claimToken &&
      current.leaseUntilMs === claim.leaseUntilMs &&
      ['SEARCHING', 'FETCHING'].includes(current.operation.status)
    );
  }

  assertAcceptedClaim(claim: ExternalEvidenceSearchClaim, attemptId: string): ExternalEvidenceSearchOperation {
    const operation = this.claimed(claim).operation;
    const attempt = this.requireAttempt(attemptId);
    if (
      attempt.operationId !== operation.operationId ||
      attempt.roundOrdinal !== operation.roundCursor ||
      !['SUCCEEDED', 'FAILED_RETRYABLE', 'FAILED_TERMINAL'].includes(attempt.state) ||
      attempt.acceptedInputCut === null ||
      'schema' in attempt.acceptedInputCut
    )
      throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_ACCEPTED_CUT_INVALIDATED');
    return operation;
  }

  saveResults(claim: ExternalEvidenceSearchClaim, attemptId: string, roundOrdinal: 1 | 2, results: readonly ExternalEvidenceSearchResult[]): void {
    this.db.transaction(() => {
      const operationId = this.assertAcceptedClaim(claim, attemptId).operationId;
      for (const result of results) {
        ExternalEvidenceSearchResultSchema.parse(result);
        if (result.operationId !== operationId || result.roundOrdinal !== roundOrdinal)
          throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_RESULT_CONFLICT');
        this.db.run(
          `INSERT INTO se_external_search_results (
             result_id, operation_id, round_ordinal, result_ordinal, title, canonical_url,
             published_at_ms, provider_score, metadata_digest,
             provenance_group_key, fetch_state, rejection_reason, created_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          result.resultId,
          result.operationId,
          result.roundOrdinal,
          result.resultOrdinal,
          result.title,
          result.canonicalUrl,
          result.publishedAtMs,
          result.providerScore,
          result.metadataDigest,
          result.provenanceGroupKey,
          result.fetchState,
          result.rejectionReason,
          result.createdAtMs,
        );
      }
      this.db.run(
        `UPDATE se_external_search_operations
         SET metadata_result_count = metadata_result_count + ?, generation = generation + 1, updated_at_ms = ?
         WHERE operation_id = ?`,
        results.length,
        Date.now(),
        operationId,
      );
    });
  }

  listResults(operationId: string): readonly ExternalEvidenceSearchResult[] {
    return this.db
      .all<ResultRow>('SELECT * FROM se_external_search_results WHERE operation_id = ? ORDER BY round_ordinal, result_ordinal', operationId)
      .map((row) =>
        ExternalEvidenceSearchResultSchema.parse({
          resultId: row.result_id,
          operationId: row.operation_id,
          roundOrdinal: row.round_ordinal,
          resultOrdinal: row.result_ordinal,
          title: row.title,
          canonicalUrl: row.canonical_url,
          publishedAtMs: row.published_at_ms,
          providerScore: row.provider_score,
          metadataDigest: row.metadata_digest,
          provenanceGroupKey: row.provenance_group_key,
          fetchState: row.fetch_state,
          rejectionReason: row.rejection_reason,
          createdAtMs: row.created_at_ms,
        }),
      );
  }

  settleResult(resultId: string, fetchState: 'FETCHED' | 'REJECTED' | 'FAILED', reason: string | null): void {
    const changed = this.db.run(
      `UPDATE se_external_search_results SET fetch_state = ?, rejection_reason = ?
       WHERE result_id = ? AND fetch_state = 'NOT_ATTEMPTED'`,
      fetchState,
      reason,
      resultId,
    ).changes;
    if (changed !== 1) throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_RESULT_STALE');
  }

  markQualifyingSource(operationId: string, nowMs: number): void {
    this.db.run(
      `UPDATE se_external_search_operations
       SET readable_source_count = min(5, (SELECT count(*) FROM se_web_source_receipts WHERE operation_id = ?)),
           generation = generation + 1, updated_at_ms = ?
       WHERE operation_id = ?`,
      operationId,
      nowMs,
      operationId,
    );
  }

  finishOperation(input: {
    readonly claim: ExternalEvidenceSearchClaim;
    readonly status: Extract<ExternalEvidenceSearchOperationState, 'COMPLETED' | 'PARTIAL' | 'FAILED' | 'RECONCILING'>;
    readonly reason: string;
    readonly resultSetDigest: string | null;
    readonly nowMs: number;
  }): ExternalEvidenceSearchOperation {
    return this.db.transaction(() => {
      this.claimed(input.claim);
      const changed = this.db.run(
        `UPDATE se_external_search_operations
         SET status = ?, wait_reason = NULL, terminal_reason = ?, result_set_digest = ?, claim_token = NULL,
             claimed_at_ms = NULL, lease_until_ms = NULL, generation = generation + 1,
             updated_at_ms = ? WHERE operation_id = ? AND claim_token = ?`,
        input.status,
        input.reason,
        input.resultSetDigest,
        input.nowMs,
        input.claim.operationId,
        input.claim.claimToken,
      ).changes;
      if (changed !== 1) throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_CLAIM_STALE');
      this.reconcileBudget(input.claim.operationId, input.nowMs);
      return this.require(input.claim.operationId);
    });
  }

  deferClaim(input: {
    readonly claim: ExternalEvidenceSearchClaim;
    readonly notBeforeMs: number | null;
    readonly waitReason: 'PROVIDER_RATE_LIMITED' | 'ALL_QUOTA_POOLS_EXHAUSTED';
    readonly nowMs: number;
  }): void {
    this.db.transaction(() => {
      this.claimed(input.claim);
      if (input.notBeforeMs !== null && input.notBeforeMs <= input.nowMs) throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_RETRY_TIME_INVALID');
      if (input.notBeforeMs === null && input.waitReason !== 'ALL_QUOTA_POOLS_EXHAUSTED')
        throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_RETRY_TIME_INVALID');
      const changed = this.db.run(
        `UPDATE se_external_search_operations
         SET status = 'QUEUED', terminal_reason = NULL, wait_reason = ?, not_before_ms = ?, claim_token = NULL,
             claimed_at_ms = NULL, lease_until_ms = NULL, generation = generation + 1, updated_at_ms = ?
         WHERE operation_id = ? AND claim_token = ?`,
        input.waitReason,
        input.notBeforeMs,
        input.nowMs,
        input.claim.operationId,
        input.claim.claimToken,
      ).changes;
      if (changed !== 1) throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_CLAIM_STALE');
      if (input.waitReason === 'ALL_QUOTA_POOLS_EXHAUSTED') this.reconcileBudget(input.claim.operationId, input.nowMs);
    });
  }

  switchAfterQuotaExhaustion(input: { readonly claim: ExternalEvidenceSearchClaim; readonly profile: ExternalSearchProfile; readonly nowMs: number }): boolean {
    return this.db.transaction(() => {
      const current = this.claimed(input.claim);
      const operation = current.operation;
      if (
        this.causalRootSendIntents(current.userId, operation.causalRootRef) >= 2 ||
        operation.profileId !== input.profile.profileId ||
        operation.profileGeneration !== input.profile.generation
      )
        return false;
      const allowance = input.profile.confirmedCreditAllowance;
      if (allowance === null || input.nowMs - allowance.observedAtMs > 86_400_000) return false;
      const sent =
        this.db.get<{ count: number }>(
          `SELECT count(*) AS count FROM se_external_search_attempts
         WHERE operation_id = ? AND attempt_kind = 'SEARCH' AND intent_at_ms IS NOT NULL`,
          input.claim.operationId,
        )?.count ?? 0;
      const remaining = current.reservedSearchCredits - sent;
      if (
        remaining < 1 ||
        remaining > 2 ||
        this.db.get("SELECT 1 FROM se_external_search_attempts WHERE operation_id = ? AND state = 'RESERVED' LIMIT 1", input.claim.operationId) !== undefined
      )
        throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_POOL_RESERVATION_CORRUPT');
      for (const slot of input.profile.credentialSlots) {
        if (slot.ordinal <= operation.credentialSlotOrdinal || slot.status !== 'READY' || slot.quotaPoolRef === operation.quotaPoolRef) continue;
        if (!allowance.pools.some((pool) => pool.quotaPoolRef === slot.quotaPoolRef)) continue;
        if (this.circuitBlocked(slot.credentialRef, slot.quotaPoolRef, operation.destinationFingerprint, input.nowMs)) continue;
        if (this.providerPoolRemaining(current.userId, allowance, slot.quotaPoolRef, input.nowMs) < remaining) continue;
        this.ensurePoolUsage(current.userId, input.profile, slot.quotaPoolRef, input.nowMs);
        const released = this.db.run(
          `UPDATE se_external_search_pool_usage SET reserved_credits = reserved_credits - ?,
             generation = generation + 1, updated_at_ms = ?
           WHERE user_id = ? AND quota_pool_ref = ? AND reserved_credits >= ?`,
          remaining,
          input.nowMs,
          current.userId,
          operation.quotaPoolRef,
          remaining,
        ).changes;
        if (released !== 1) throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_POOL_RESERVATION_CORRUPT');
        this.db.run(
          `UPDATE se_external_search_pool_usage SET reserved_credits = reserved_credits + ?,
             generation = generation + 1, updated_at_ms = ? WHERE user_id = ? AND quota_pool_ref = ?`,
          remaining,
          input.nowMs,
          current.userId,
          slot.quotaPoolRef,
        );
        const changed = this.db.run(
          `UPDATE se_external_search_operations SET credential_ref = ?, credential_slot_ordinal = ?, quota_pool_ref = ?,
             generation = generation + 1, updated_at_ms = ? WHERE operation_id = ? AND claim_token = ?`,
          slot.credentialRef,
          slot.ordinal,
          slot.quotaPoolRef,
          input.nowMs,
          input.claim.operationId,
          input.claim.claimToken,
        ).changes;
        if (changed !== 1) throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_CLAIM_STALE');
        return true;
      }
      return false;
    });
  }

  failClaim(claim: ExternalEvidenceSearchClaim, errorCode: string, nowMs: number): void {
    this.db.transaction(() => {
      const current = this.executionSnapshot(claim.operationId);
      if (current?.claimToken !== claim.claimToken) return;
      this.cancelReservedAttempts(claim.operationId, nowMs);
      const uncertain = this.db.get(
        `SELECT 1 FROM se_external_search_attempts
         WHERE operation_id = ? AND state IN ('SEND_INTENT_DURABLE', 'SENT') LIMIT 1`,
        claim.operationId,
      );
      const status = uncertain === undefined ? 'FAILED' : 'RECONCILING';
      this.db.run(
        `UPDATE se_external_search_attempts
         SET state = 'SENT_UNKNOWN', accepted_input_cut_json = coalesce(accepted_input_cut_json, '{"schema":"EXTERNAL_SEARCH_CUT_UNKNOWN_V1"}'),
             error_code = ?, settled_at_ms = ?
         WHERE operation_id = ? AND state IN ('SEND_INTENT_DURABLE', 'SENT')`,
        errorCode,
        nowMs,
        claim.operationId,
      );
      this.db.run(
        `UPDATE se_external_search_operations
         SET status = ?, wait_reason = NULL, terminal_reason = ?, claim_token = NULL, claimed_at_ms = NULL,
             lease_until_ms = NULL, generation = generation + 1, updated_at_ms = ?
         WHERE operation_id = ? AND claim_token = ?`,
        status,
        errorCode,
        nowMs,
        claim.operationId,
        claim.claimToken,
      );
      this.reconcileBudget(claim.operationId, nowMs);
    });
  }

  listAttempts(operationId: string): readonly ExternalEvidenceSearchAttempt[] {
    return this.db.all<AttemptRow>('SELECT * FROM se_external_search_attempts WHERE operation_id = ? ORDER BY attempt_seq', operationId).map(decodeAttempt);
  }

  private claimed(claim: ExternalEvidenceSearchClaim): ExternalSearchExecutionSnapshot {
    const operation = this.executionSnapshot(claim.operationId);
    if (
      operation === null ||
      operation.claimToken !== claim.claimToken ||
      operation.leaseUntilMs !== claim.leaseUntilMs ||
      !['SEARCHING', 'FETCHING'].includes(operation.operation.status)
    )
      throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_CLAIM_STALE');
    return operation;
  }

  private require(operationId: string): ExternalEvidenceSearchOperation {
    const operation = this.read(operationId);
    if (operation === null) throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_OPERATION_MISSING');
    return operation;
  }

  private requireAttempt(attemptId: string): ExternalEvidenceSearchAttempt {
    const row = this.db.get<AttemptRow>('SELECT * FROM se_external_search_attempts WHERE attempt_id = ?', attemptId);
    if (row === undefined) throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_ATTEMPT_MISSING');
    return decodeAttempt(row);
  }
}
