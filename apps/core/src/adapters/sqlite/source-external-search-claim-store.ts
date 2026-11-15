import { randomUUID } from 'node:crypto';
import type { ExternalEvidenceBudgetLimits, ExternalEvidenceSearchClaim } from '../../modules/source-evidence/external-evidence-search.js';
import type { ExternalSearchProfile } from '../../modules/user-control/external-search-profile-contract.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import { ExternalEvidenceSearchConflict, SqliteExternalSearchBudgetStore, utcDay, utcMonth } from './source-external-search-budget-store.js';
import type { OperationRow } from './source-external-search-row-codec.js';

const SEARCH_CLAIM_DEADLINE_MS = 120_000;

export function externalSearchBudgetLimits(profile: ExternalSearchProfile): ExternalEvidenceBudgetLimits {
  return {
    automaticDailyRequests: profile.automaticSearchDailyLimit,
    automaticMonthlyCredits: profile.automaticSearchMonthlyCreditLimit,
    totalDailyRequests: profile.totalSearchDailyLimit,
    totalMonthlyCredits: profile.totalSearchMonthlyCreditLimit,
    monthlyReserveCredits: profile.monthlyReserveCreditFloor,
    fetchDailyRequests: profile.fetchRequestDailyLimit,
    fetchDailyBytes: profile.byteDailyLimit,
    knownCostDailyMicrousd: Math.round(profile.knownCostDailyLimitUsd * 1_000_000),
  };
}

/** SourceEvidence claim, rollover and crash recovery on the shared budget ledger. */
export class SqliteExternalSearchClaimStore extends SqliteExternalSearchBudgetStore {
  resumeQuotaWait(userId: string, profile: ExternalSearchProfile, nowMs: number): number {
    const waiting = this.db.all<OperationRow>(
      `SELECT * FROM se_external_search_operations
       WHERE user_id = ? AND profile_id = ? AND profile_generation = ? AND restore_epoch = ?
         AND status = 'QUEUED' AND wait_reason IN ('ALL_QUOTA_POOLS_EXHAUSTED', 'PRODUCT_BUDGET_EXHAUSTED')
       ORDER BY priority_rank, operation_seq`,
      userId,
      profile.profileId,
      profile.generation,
      profile.restoreEpoch,
    );
    let resumed = 0;
    for (const row of waiting) {
      if (row.send_intent_count >= 2 || row.reserved_search_requests !== 0 || row.maximum_fetch_bytes % 5 !== 0)
        throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_WAIT_CORRUPT');
      const searchRemaining = 2 - this.causalRootSendIntents(userId, row.causal_root_ref);
      if (searchRemaining < 1) {
        this.db.run(
          `UPDATE se_external_search_operations SET status = 'FAILED', terminal_reason = 'EXTERNAL_SEARCH_SEND_LIMIT',
             wait_reason = NULL, updated_at_ms = ? WHERE operation_id = ?`,
          nowMs,
          row.operation_id,
        );
        continue;
      }
      const fetchRemaining = 5 - row.fetch_count;
      const fetchBytes = (row.maximum_fetch_bytes / 5) * fetchRemaining;
      const slots = profile.credentialSlots.filter(
        (slot) =>
          slot.status === 'READY' &&
          (slot.ordinal === row.credential_slot_ordinal || (slot.ordinal > row.credential_slot_ordinal && slot.quotaPoolRef !== row.quota_pool_ref)),
      );
      for (const slot of slots) {
        if (this.circuitBlocked(slot.credentialRef, slot.quotaPoolRef, row.destination_fingerprint, nowMs)) continue;
        try {
          this.db.transaction(() => {
            this.reserveBudget({
              userId,
              automatic: row.trigger_kind === 'AUTOMATIC_CHECKPOINT',
              profile,
              quotaPoolRef: slot.quotaPoolRef,
              limits: externalSearchBudgetLimits(profile),
              searchRequests: searchRemaining,
              searchCredits: searchRemaining,
              fetchRequests: fetchRemaining,
              fetchBytes,
              nowMs,
            });
            const changed = this.db.run(
              `UPDATE se_external_search_operations
             SET reserved_search_requests = ?, reserved_search_credits = ?, reserved_fetch_requests = ?, reserved_fetch_bytes = ?,
                 budget_day_key = ?, budget_month_key = ?, not_before_ms = ?, wait_reason = NULL,
                 credential_ref = ?, credential_slot_ordinal = ?, quota_pool_ref = ?,
                 generation = generation + 1, updated_at_ms = ?
             WHERE operation_id = ? AND status = 'QUEUED' AND generation = ?`,
              searchRemaining,
              searchRemaining,
              fetchRemaining,
              fetchBytes,
              utcDay(nowMs),
              utcMonth(nowMs),
              nowMs,
              slot.credentialRef,
              slot.ordinal,
              slot.quotaPoolRef,
              nowMs,
              row.operation_id,
              row.generation,
            ).changes;
            if (changed !== 1) throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_WAIT_STALE');
          });
          resumed++;
          break;
        } catch (error) {
          if (!(error instanceof ExternalEvidenceSearchConflict)) throw error;
          if (error.code === 'PROVIDER_POOL_ALLOWANCE_EXHAUSTED') continue;
          if (error.code !== 'PRODUCT_BUDGET_EXHAUSTED') throw error;
          this.db.run(
            `UPDATE se_external_search_operations SET wait_reason = 'PRODUCT_BUDGET_EXHAUSTED', updated_at_ms = ?
           WHERE operation_id = ? AND status = 'QUEUED'`,
            nowMs,
            row.operation_id,
          );
          break;
        }
      }
    }
    return resumed;
  }

  claimDue(nowMs: number, limit: number, leaseMs: number): readonly OwnerWorkClaim[] {
    const claims: OwnerWorkClaim[] = [];
    this.db.transaction(() => {
      while (claims.length < limit) {
        const next = this.db.get<{ operation_id: string; operation_seq: number; priority_rank: number }>(
          `SELECT operation_id, operation_seq, priority_rank
           FROM se_external_search_operations
           WHERE status = 'QUEUED' AND not_before_ms <= ?
           ORDER BY CASE WHEN bypass_count >= 5 THEN -1 ELSE priority_rank END,
                    operation_seq LIMIT 1`,
          nowMs,
        );
        if (next === undefined) break;
        this.db.run(
          `UPDATE se_external_search_operations
           SET bypass_count = min(5, bypass_count + 1)
           WHERE status = 'QUEUED' AND priority_rank > ? AND operation_seq < ? AND not_before_ms <= ?`,
          next.priority_rank,
          next.operation_seq,
          nowMs,
        );
        const claimToken = randomUUID();
        const leaseUntilMs = nowMs + leaseMs;
        const changed = this.db.run(
          `UPDATE se_external_search_operations
           SET status = 'SEARCHING', wait_reason = NULL, claim_token = ?, claimed_at_ms = ?, lease_until_ms = ?,
               generation = generation + 1, updated_at_ms = ?
           WHERE operation_id = ? AND status = 'QUEUED' AND claim_token IS NULL`,
          claimToken,
          nowMs,
          leaseUntilMs,
          nowMs,
          next.operation_id,
        ).changes;
        if (changed !== 1) continue;
        claims.push({
          ownerId: 'source-external-evidence-search',
          workId: next.operation_id,
          claimToken,
          leaseUntilMs,
          deadlineMs: nowMs + SEARCH_CLAIM_DEADLINE_MS,
        });
      }
    });
    return claims;
  }

  renewClaim(claim: ExternalEvidenceSearchClaim, leaseUntilMs: number): boolean {
    return (
      this.db.run(
        `UPDATE se_external_search_operations SET lease_until_ms = ?, updated_at_ms = ?
         WHERE operation_id = ? AND claim_token = ? AND status IN ('SEARCHING', 'FETCHING')`,
        leaseUntilMs,
        Date.now(),
        claim.operationId,
        claim.claimToken,
      ).changes === 1
    );
  }

  recoverExpiredClaims(nowMs: number): number {
    return this.db.transaction(() => {
      const invalidated = this.settleInvalidated(nowMs);
      const restoreEpoch = this.db.get<{ restore_epoch: number }>('SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1')?.restore_epoch;
      if (restoreEpoch === undefined) throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_RESTORE_EPOCH_MISSING');
      const staleQueued = this.db.all<{ operation_id: string }>(
        `SELECT operation_id FROM se_external_search_operations
         WHERE restore_epoch = ? AND status = 'QUEUED' AND wait_reason IS NULL AND created_at_ms < ?`,
        restoreEpoch,
        Math.floor(nowMs / 86_400_000) * 86_400_000,
      );
      for (const { operation_id: operationId } of staleQueued) {
        this.cancelReservedAttempts(operationId, nowMs);
        this.db.run(
          `UPDATE se_external_search_operations
           SET status = 'INVALIDATED', wait_reason = NULL, terminal_reason = 'PRODUCT_DAY_ROLLOVER',
               generation = generation + 1, updated_at_ms = ? WHERE operation_id = ?`,
          nowMs,
          operationId,
        );
        this.reconcileBudget(operationId, nowMs);
      }
      const restored = this.db.all<{ operation_id: string; status: string }>(
        `SELECT operation_id, status FROM se_external_search_operations
         WHERE restore_epoch <> ? AND status IN ('QUEUED', 'SEARCHING', 'FETCHING')`,
        restoreEpoch,
      );
      for (const row of restored) {
        this.cancelReservedAttempts(row.operation_id, nowMs);
        this.db.run(
          `UPDATE se_external_search_attempts
           SET state = 'SENT_UNKNOWN', accepted_input_cut_json = coalesce(accepted_input_cut_json, '{"schema":"EXTERNAL_SEARCH_CUT_UNKNOWN_V1"}'),
               error_code = 'RESTORED_AFTER_DURABLE_INTENT', settled_at_ms = ?
           WHERE operation_id = ? AND state IN ('SEND_INTENT_DURABLE', 'SENT')`,
          nowMs,
          row.operation_id,
        );
        this.db.run(
          `UPDATE se_external_search_operations
           SET status = ?, wait_reason = NULL, terminal_reason = 'RESTORE_REVALIDATION_REQUIRED',
               claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL,
               generation = generation + 1, updated_at_ms = ? WHERE operation_id = ?`,
          row.status === 'QUEUED' ? 'INVALIDATED' : 'RECONCILING',
          nowMs,
          row.operation_id,
        );
        this.reconcileBudget(row.operation_id, nowMs);
      }
      const expired = this.db.all<{ operation_id: string }>(
        `SELECT operation_id FROM se_external_search_operations
         WHERE restore_epoch = ? AND status IN ('SEARCHING', 'FETCHING') AND lease_until_ms <= ?`,
        restoreEpoch,
        nowMs,
      );
      for (const { operation_id: operationId } of expired) {
        this.cancelReservedAttempts(operationId, nowMs);
        const uncertain = this.db.all<{ attempt_id: string }>(
          `SELECT attempt_id FROM se_external_search_attempts
           WHERE operation_id = ? AND state IN ('SEND_INTENT_DURABLE', 'SENT')`,
          operationId,
        );
        if (uncertain.length === 0) {
          this.db.run(
            `UPDATE se_external_search_operations
             SET status = 'QUEUED', claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL,
                 generation = generation + 1, updated_at_ms = ? WHERE operation_id = ?`,
            nowMs,
            operationId,
          );
          continue;
        }
        for (const attempt of uncertain) {
          this.db.run(
            `UPDATE se_external_search_attempts
             SET state = 'SENT_UNKNOWN', accepted_input_cut_json = coalesce(accepted_input_cut_json, '{"schema":"EXTERNAL_SEARCH_CUT_UNKNOWN_V1"}'),
                 error_code = 'RECOVERED_AFTER_DURABLE_INTENT', settled_at_ms = ?
             WHERE attempt_id = ? AND state IN ('SEND_INTENT_DURABLE', 'SENT')`,
            nowMs,
            attempt.attempt_id,
          );
        }
        this.db.run(
          `UPDATE se_external_search_operations
           SET status = 'RECONCILING', wait_reason = NULL, terminal_reason = 'SENT_UNKNOWN',
               claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL,
               generation = generation + 1, updated_at_ms = ? WHERE operation_id = ?`,
          nowMs,
          operationId,
        );
        this.reconcileBudget(operationId, nowMs);
      }
      return invalidated + staleQueued.length + restored.length + expired.length;
    });
  }

  settleInvalidated(nowMs: number, operationId?: string): number {
    return this.db.transaction(() => {
      const rows = this.db.all<{ operation_id: string }>(
        `SELECT operation_id FROM se_external_search_operations
         WHERE status = 'INVALIDATED' AND (? IS NULL OR operation_id = ?)
           AND (reserved_search_requests > 0 OR reserved_fetch_requests > 0 OR reserved_fetch_bytes > 0)`,
        operationId ?? null,
        operationId ?? null,
      );
      for (const row of rows) {
        this.db.run(
          `UPDATE se_external_search_attempts
           SET state = 'SENT_UNKNOWN', accepted_input_cut_json = coalesce(accepted_input_cut_json, '{"schema":"EXTERNAL_SEARCH_CUT_UNKNOWN_V1"}'),
               error_code = 'QUERY_PLAN_INVALIDATED', settled_at_ms = ?
           WHERE operation_id = ? AND state IN ('SEND_INTENT_DURABLE', 'SENT')`,
          nowMs,
          row.operation_id,
        );
        this.cancelReservedAttempts(row.operation_id, nowMs);
        this.reconcileBudget(row.operation_id, nowMs);
      }
      return rows.length;
    });
  }

  cancelQueuedAndReserved(reason: string, nowMs: number): number {
    return this.db.transaction(() => {
      const rows = this.db.all<{ operation_id: string }>(
        `SELECT operation_id FROM se_external_search_operations
         WHERE status = 'QUEUED' OR (status IN ('SEARCHING', 'FETCHING') AND send_intent_count = 0)`,
      );
      for (const { operation_id: operationId } of rows) {
        this.cancelReservedAttempts(operationId, nowMs);
        this.db.run(
          `UPDATE se_external_search_operations
           SET status = 'CANCELLED', wait_reason = NULL, terminal_reason = ?, claim_token = NULL,
               claimed_at_ms = NULL, lease_until_ms = NULL, generation = generation + 1,
               updated_at_ms = ? WHERE operation_id = ?`,
          reason,
          nowMs,
          operationId,
        );
        this.reconcileBudget(operationId, nowMs);
      }
      return rows.length;
    });
  }

  invalidateUnsentAuthorization(authorizationId: string, nowMs: number): number {
    return this.db.transaction(() => {
      const rows = this.db.all<{ operation_id: string }>(
        `SELECT operation_id FROM se_external_search_operations
         WHERE authorization_id = ? AND send_intent_count = 0
           AND status IN ('QUEUED', 'SEARCHING', 'FETCHING')`,
        authorizationId,
      );
      for (const { operation_id: operationId } of rows) {
        this.db.run(
          `UPDATE se_external_search_operations
           SET status = 'INVALIDATED', wait_reason = NULL, terminal_reason = 'AUTHORIZATION_REVOKED',
               claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL,
               generation = generation + 1, updated_at_ms = ? WHERE operation_id = ?`,
          nowMs,
          operationId,
        );
        this.reconcileBudget(operationId, nowMs);
      }
      return rows.length;
    });
  }

  protected cancelReservedAttempts(operationId: string, nowMs: number): void {
    this.db.run(
      `UPDATE se_external_search_attempts SET state = 'CANCELLED_BEFORE_SEND', settled_at_ms = ?
       WHERE operation_id = ? AND state = 'RESERVED'`,
      nowMs,
      operationId,
    );
  }
}
