import type { ExternalEvidenceBudgetLimits } from '../../modules/source-evidence/external-evidence-search.js';
import type { ExternalSearchProfile } from '../../modules/user-control/external-search-profile-contract.js';
import type { SqliteDatabase } from './database.js';
import type { OperationRow } from './source-external-search-row-codec.js';

export interface ExternalSearchBudgetAvailability {
  readonly available: boolean;
  readonly credentialSlotOrdinal: number | null;
  readonly providerCreditsRemaining: number | null;
  readonly productRequestsRemaining: number;
  readonly productCreditsRemaining: number;
  readonly nextTrustedResetAtMs: number | null;
  readonly circuitOpen: boolean;
}

export class ExternalEvidenceSearchConflict extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'ExternalEvidenceSearchConflict';
  }
}

export function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function utcMonth(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 7);
}

/** SourceEvidence's shared product and provider budget ledger. */
export class SqliteExternalSearchBudgetStore {
  constructor(protected readonly db: SqliteDatabase) {}

  causalRootSendIntents(userId: string, causalRootRef: string): number {
    return this.db.get<{ count: number }>(
      'SELECT COALESCE(SUM(send_intent_count), 0) AS count FROM se_external_search_operations WHERE user_id = ? AND causal_root_ref = ?',
      userId,
      causalRootRef,
    )!.count;
  }

  readAllowance(userId: string, profile: ExternalSearchProfile): ExternalSearchProfile['confirmedCreditAllowance'] {
    const rows = this.db.all<{
      quota_pool_ref: string;
      allowance_digest: string;
      allowance_observed_at_ms: number;
      confirmed_remaining_credits: number;
      reset_at_ms: number | null;
    }>(
      `SELECT quota_pool_ref, allowance_digest, allowance_observed_at_ms, confirmed_remaining_credits, reset_at_ms
       FROM se_external_search_pool_usage WHERE user_id = ? AND profile_id = ?
         AND profile_generation = ? ORDER BY quota_pool_ref`,
      userId,
      profile.profileId,
      profile.generation,
    );
    if (
      rows.length === 0 ||
      rows.some((row) => row.allowance_digest !== rows[0]!.allowance_digest || row.allowance_observed_at_ms !== rows[0]!.allowance_observed_at_ms)
    )
      return null;
    const pools = rows.map((row) => ({
      quotaPoolRef: row.quota_pool_ref,
      remainingCredits: row.confirmed_remaining_credits,
      resetAtMs: row.reset_at_ms,
    }));
    const slotPools = new Set(profile.credentialSlots.map((slot) => slot.quotaPoolRef));
    if (pools.length !== slotPools.size || pools.some((pool) => !slotPools.has(pool.quotaPoolRef))) return null;
    return { observedAtMs: rows[0]!.allowance_observed_at_ms, contractDigest: rows[0]!.allowance_digest, pools };
  }

  recordAllowance(userId: string, profile: ExternalSearchProfile, allowance: NonNullable<ExternalSearchProfile['confirmedCreditAllowance']>): void {
    this.db.transaction(() => {
      const slotPools = new Set(profile.credentialSlots.map((slot) => slot.quotaPoolRef));
      if (allowance.pools.length !== slotPools.size || allowance.pools.some((pool) => !slotPools.has(pool.quotaPoolRef)))
        throw new ExternalEvidenceSearchConflict('PROVIDER_ALLOWANCE_UNVERIFIED');
      for (const pool of allowance.pools) {
        const current = this.db.get<{ allowance_observed_at_ms: number }>(
          'SELECT allowance_observed_at_ms FROM se_external_search_pool_usage WHERE user_id = ? AND quota_pool_ref = ?',
          userId,
          pool.quotaPoolRef,
        );
        if (current !== undefined && current.allowance_observed_at_ms >= allowance.observedAtMs)
          throw new ExternalEvidenceSearchConflict('PROVIDER_ALLOWANCE_STALE');
        this.db.run(
          `INSERT INTO se_external_search_pool_usage (
             user_id, profile_id, profile_generation, quota_pool_ref, allowance_digest,
             allowance_observed_at_ms, confirmed_remaining_credits, reset_at_ms,
             consumed_credits, reserved_credits, generation, updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 1, ?)
           ON CONFLICT (user_id, quota_pool_ref) DO UPDATE SET
             profile_id = excluded.profile_id, profile_generation = excluded.profile_generation,
             allowance_digest = excluded.allowance_digest, allowance_observed_at_ms = excluded.allowance_observed_at_ms,
             confirmed_remaining_credits = excluded.confirmed_remaining_credits, reset_at_ms = excluded.reset_at_ms,
             consumed_credits = 0, generation = generation + 1, updated_at_ms = excluded.updated_at_ms`,
          userId,
          profile.profileId,
          profile.generation,
          pool.quotaPoolRef,
          allowance.contractDigest,
          allowance.observedAtMs,
          pool.remainingCredits,
          pool.resetAtMs,
          allowance.observedAtMs,
        );
        if (pool.remainingCredits > 0) {
          this.db.run(
            `UPDATE se_external_search_circuits
             SET state = 'CLOSED', reason_code = NULL, opened_at_ms = NULL, retry_after_ms = NULL,
                 reset_generation = reset_generation + 1, updated_at_ms = ?
             WHERE quota_pool_ref = ? AND destination_fingerprint = ? AND reason_code = 'QUOTA_POOL_EXHAUSTED'`,
            allowance.observedAtMs,
            pool.quotaPoolRef,
            profile.destinationFingerprint,
          );
        }
      }
      this.rolloverVerifiedMonth(userId, allowance.observedAtMs);
    });
  }

  protected rolloverVerifiedMonth(userId: string, nowMs: number): void {
    const bucket = this.db.get<{
      month_key: string;
      automatic_day_reserved: number;
      total_day_reserved: number;
      fetch_day_reserved: number;
      fetch_bytes_reserved: number;
    }>(
      `SELECT month_key, automatic_day_reserved, total_day_reserved,
              fetch_day_reserved, fetch_bytes_reserved
       FROM se_external_search_budget_buckets WHERE user_id = ?`,
      userId,
    );
    if (bucket === undefined || bucket.month_key >= utcMonth(nowMs)) return;
    const allowance = this.db.get<{ allowance_observed_at_ms: number }>(
      `SELECT allowance_observed_at_ms FROM se_external_search_pool_usage
       WHERE user_id = ? AND allowance_observed_at_ms <= ?
       ORDER BY allowance_observed_at_ms DESC LIMIT 1`,
      userId,
      nowMs,
    );
    if (
      allowance === undefined ||
      allowance.allowance_observed_at_ms > nowMs ||
      utcMonth(allowance.allowance_observed_at_ms) !== utcMonth(nowMs) ||
      bucket.automatic_day_reserved > 0 ||
      bucket.total_day_reserved > 0 ||
      bucket.fetch_day_reserved > 0 ||
      bucket.fetch_bytes_reserved > 0
    )
      return;
    this.db.run(
      `UPDATE se_external_search_budget_buckets SET
         month_key = ?, automatic_month_consumed = 0, automatic_month_reserved = 0,
         total_month_consumed = 0, total_month_reserved = 0,
         generation = generation + 1, updated_at_ms = ? WHERE user_id = ?`,
      utcMonth(nowMs),
      nowMs,
      userId,
    );
  }

  previewBudget(input: {
    readonly userId: string;
    readonly profile: ExternalSearchProfile;
    readonly automatic: boolean;
    readonly nowMs: number;
  }): ExternalSearchBudgetAvailability {
    const allowance = input.profile.confirmedCreditAllowance;
    if (allowance === null || allowance.observedAtMs > input.nowMs || input.nowMs - allowance.observedAtMs > 86_400_000)
      return {
        available: false,
        credentialSlotOrdinal: null,
        providerCreditsRemaining: null,
        productRequestsRemaining: 0,
        productCreditsRemaining: 0,
        nextTrustedResetAtMs: null,
        circuitOpen: false,
      };
    const bucket = this.db.get<Record<string, number | string>>('SELECT * FROM se_external_search_budget_buckets WHERE user_id = ?', input.userId);
    if (bucket !== undefined && input.nowMs < Number(bucket.last_observed_at_ms))
      return {
        available: false,
        credentialSlotOrdinal: null,
        providerCreditsRemaining: null,
        productRequestsRemaining: 0,
        productCreditsRemaining: 0,
        nextTrustedResetAtMs: null,
        circuitOpen: false,
      };
    const sameDay = bucket?.day_key === utcDay(input.nowMs);
    const verifiedProductMonth = bucket === undefined || bucket.month_key === utcMonth(input.nowMs);
    const used = (name: string, currentWindow: boolean): number => (bucket === undefined || !currentWindow ? 0 : Number(bucket[name]));
    const automaticRequestsRemaining =
      input.profile.automaticSearchDailyLimit - used('automatic_day_consumed', sameDay) - used('automatic_day_reserved', sameDay);
    const totalRequestsRemaining = input.profile.totalSearchDailyLimit - used('total_day_consumed', sameDay) - used('total_day_reserved', sameDay);
    const automaticCreditsRemaining =
      input.profile.automaticSearchMonthlyCreditLimit - Number(bucket?.automatic_month_consumed ?? 0) - Number(bucket?.automatic_month_reserved ?? 0);
    const totalCreditsRemaining =
      input.profile.totalSearchMonthlyCreditLimit - Number(bucket?.total_month_consumed ?? 0) - Number(bucket?.total_month_reserved ?? 0);
    const providerTotalRemaining =
      allowance.pools.reduce((sum, pool) => sum + this.providerPoolRemaining(input.userId, allowance, pool.quotaPoolRef, input.nowMs), 0) -
      input.profile.monthlyReserveCreditFloor;
    const staleDailyReservation =
      bucket !== undefined &&
      !sameDay &&
      (Number(bucket.total_day_reserved) > 0 || Number(bucket.fetch_day_reserved) > 0 || Number(bucket.fetch_bytes_reserved) > 0);
    const productRequestsRemaining = staleDailyReservation
      ? 0
      : Math.max(0, Math.min(totalRequestsRemaining, input.automatic ? automaticRequestsRemaining : totalRequestsRemaining));
    const productCreditsRemaining = verifiedProductMonth
      ? Math.max(0, Math.min(totalCreditsRemaining, providerTotalRemaining, input.automatic ? automaticCreditsRemaining : totalCreditsRemaining))
      : 0;
    let selected: { ordinal: number; remaining: number; resetAtMs: number | null } | null = null;
    let circuitOpen = false;
    for (const slot of input.profile.credentialSlots) {
      if (slot.status !== 'READY') continue;
      const pool = allowance.pools.find((candidate) => candidate.quotaPoolRef === slot.quotaPoolRef);
      if (pool === undefined) continue;
      if (pool.resetAtMs !== null && pool.resetAtMs <= input.nowMs) continue;
      const providerRemaining = this.providerPoolRemaining(input.userId, allowance, slot.quotaPoolRef, input.nowMs);
      if (providerRemaining >= input.profile.maxProviderSendIntents) {
        if (this.circuitBlocked(slot.credentialRef, slot.quotaPoolRef, input.profile.destinationFingerprint, input.nowMs)) {
          circuitOpen = true;
          continue;
        }
        selected = { ordinal: slot.ordinal, remaining: providerRemaining, resetAtMs: pool.resetAtMs };
        break;
      }
    }
    return {
      available:
        selected !== null &&
        productRequestsRemaining >= input.profile.maxProviderSendIntents &&
        productCreditsRemaining >= input.profile.maxProviderSendIntents,
      credentialSlotOrdinal: selected?.ordinal ?? null,
      providerCreditsRemaining: selected?.remaining ?? 0,
      productRequestsRemaining,
      productCreditsRemaining,
      nextTrustedResetAtMs: selected?.resetAtMs ?? null,
      circuitOpen: selected === null && circuitOpen,
    };
  }

  circuitBlocked(credentialRef: string, quotaPoolRef: string, destinationFingerprint: string, nowMs: number): boolean {
    const poolExhausted = this.db.get<{ state: string }>(
      `SELECT state FROM se_external_search_circuits
       WHERE quota_pool_ref = ? AND destination_fingerprint = ?
         AND reason_code = 'QUOTA_POOL_EXHAUSTED'
         AND (state = 'OPEN_USER_ACTION_REQUIRED' OR (state = 'OPEN_UNTIL' AND (retry_after_ms IS NULL OR retry_after_ms > ?)))
       LIMIT 1`,
      quotaPoolRef,
      destinationFingerprint,
      nowMs,
    );
    if (poolExhausted !== undefined) return true;
    const circuit = this.db.get<{ state: string; retry_after_ms: number | null }>(
      `SELECT state, retry_after_ms FROM se_external_search_circuits
       WHERE credential_ref = ? AND quota_pool_ref = ? AND destination_fingerprint = ?`,
      credentialRef,
      quotaPoolRef,
      destinationFingerprint,
    );
    return (
      circuit !== undefined &&
      (circuit.state === 'OPEN_USER_ACTION_REQUIRED' || (circuit.state === 'OPEN_UNTIL' && (circuit.retry_after_ms === null || nowMs < circuit.retry_after_ms)))
    );
  }

  recordSearchOutcome(input: {
    readonly operationId: string;
    readonly attemptId: string;
    readonly code:
      | 'SUCCEEDED'
      | 'AUTH_REQUIRED'
      | 'RATE_LIMITED'
      | 'QUOTA_POOL_EXHAUSTED'
      | 'BILLING_LIMIT_REACHED'
      | 'RETRYABLE_PROVIDER_FAILURE'
      | 'PROVIDER_RESPONSE_INVALID';
    readonly retryAfterMs: number | null;
    readonly nowMs: number;
  }): void {
    const row = this.db.get<{
      credential_ref: string;
      quota_pool_ref: string;
      destination_fingerprint: string;
    }>(
      `SELECT attempt.credential_ref, attempt.quota_pool_ref, operation.destination_fingerprint
       FROM se_external_search_attempts AS attempt
       JOIN se_external_search_operations AS operation USING (operation_id)
       WHERE attempt.attempt_id = ? AND attempt.operation_id = ? AND attempt.attempt_kind = 'SEARCH'`,
      input.attemptId,
      input.operationId,
    );
    if (row === undefined) throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_ATTEMPT_STALE');
    const existing = this.db.get<{ state: string; retry_after_ms: number | null }>(
      `SELECT state, retry_after_ms FROM se_external_search_circuits
       WHERE credential_ref = ? AND quota_pool_ref = ? AND destination_fingerprint = ?`,
      row.credential_ref,
      row.quota_pool_ref,
      row.destination_fingerprint,
    );
    if (existing?.state === 'OPEN_USER_ACTION_REQUIRED') return;
    if (
      existing?.state === 'OPEN_UNTIL' &&
      (existing.retry_after_ms === null || existing.retry_after_ms > input.nowMs) &&
      (input.code === 'SUCCEEDED' || input.code === 'RETRYABLE_PROVIDER_FAILURE')
    )
      return;
    const state =
      input.code === 'SUCCEEDED' || input.code === 'RETRYABLE_PROVIDER_FAILURE'
        ? 'CLOSED'
        : (input.code === 'RATE_LIMITED' || input.code === 'QUOTA_POOL_EXHAUSTED') && input.retryAfterMs !== null
          ? 'OPEN_UNTIL'
          : 'OPEN_USER_ACTION_REQUIRED';
    const retryAfterAtMs = state === 'OPEN_UNTIL' ? input.nowMs + input.retryAfterMs! : null;
    this.db.run(
      `INSERT INTO se_external_search_circuits
       (credential_ref, quota_pool_ref, destination_fingerprint, state, consecutive_failures,
        reason_code, opened_at_ms, retry_after_ms, reset_generation, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT (credential_ref, quota_pool_ref, destination_fingerprint) DO UPDATE SET
         state = excluded.state,
         consecutive_failures = CASE WHEN excluded.state = 'CLOSED' AND excluded.reason_code IS NULL THEN 0 ELSE consecutive_failures + 1 END,
         reason_code = excluded.reason_code,
         opened_at_ms = excluded.opened_at_ms,
         retry_after_ms = excluded.retry_after_ms,
         updated_at_ms = excluded.updated_at_ms`,
      row.credential_ref,
      row.quota_pool_ref,
      row.destination_fingerprint,
      state,
      input.code === 'SUCCEEDED' ? 0 : 1,
      input.code === 'SUCCEEDED' ? null : input.code,
      state === 'CLOSED' ? null : input.nowMs,
      retryAfterAtMs,
      input.nowMs,
    );
  }

  protected providerPoolRemaining(
    userId: string,
    allowance: NonNullable<ExternalSearchProfile['confirmedCreditAllowance']>,
    quotaPoolRef: string,
    nowMs: number,
  ): number {
    const pool = allowance.pools.find((candidate) => candidate.quotaPoolRef === quotaPoolRef);
    if (pool === undefined || (pool.resetAtMs !== null && pool.resetAtMs <= nowMs)) return 0;
    const exhausted = this.db.get(
      `SELECT 1 FROM se_external_search_circuits
       WHERE quota_pool_ref = ? AND reason_code = 'QUOTA_POOL_EXHAUSTED'
         AND (state = 'OPEN_USER_ACTION_REQUIRED' OR (state = 'OPEN_UNTIL' AND (retry_after_ms IS NULL OR retry_after_ms > ?))) LIMIT 1`,
      quotaPoolRef,
      nowMs,
    );
    if (exhausted !== undefined) return 0;
    const local = this.db.get<{
      allowance_digest: string;
      allowance_observed_at_ms: number;
      reset_at_ms: number | null;
      consumed_credits: number;
      reserved_credits: number;
    }>(
      `SELECT allowance_digest, allowance_observed_at_ms, reset_at_ms,
              consumed_credits, reserved_credits
       FROM se_external_search_pool_usage WHERE user_id = ? AND quota_pool_ref = ?`,
      userId,
      pool.quotaPoolRef,
    );
    const sameSnapshot =
      local?.allowance_digest === allowance.contractDigest && local.allowance_observed_at_ms === allowance.observedAtMs && local.reset_at_ms === pool.resetAtMs;
    return Math.max(0, pool.remainingCredits - (sameSnapshot ? local.consumed_credits : 0) - (local?.reserved_credits ?? 0));
  }

  protected ensurePoolUsage(userId: string, profile: ExternalSearchProfile, quotaPoolRef: string, nowMs: number): void {
    const allowance = profile.confirmedCreditAllowance;
    const pool = allowance?.pools.find((candidate) => candidate.quotaPoolRef === quotaPoolRef);
    if (allowance === null || pool === undefined) throw new ExternalEvidenceSearchConflict('PROVIDER_ALLOWANCE_UNVERIFIED');
    const existing = this.db.get<{ allowance_digest: string; allowance_observed_at_ms: number; reset_at_ms: number | null }>(
      'SELECT allowance_digest, allowance_observed_at_ms, reset_at_ms FROM se_external_search_pool_usage WHERE user_id = ? AND quota_pool_ref = ?',
      userId,
      quotaPoolRef,
    );
    if (existing === undefined) {
      this.db.run(
        `INSERT INTO se_external_search_pool_usage
         (user_id, profile_id, profile_generation, quota_pool_ref, allowance_digest,
          allowance_observed_at_ms, confirmed_remaining_credits, reset_at_ms, consumed_credits, reserved_credits, generation, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 1, ?)`,
        userId,
        profile.profileId,
        profile.generation,
        quotaPoolRef,
        allowance.contractDigest,
        allowance.observedAtMs,
        pool.remainingCredits,
        pool.resetAtMs,
        nowMs,
      );
    } else if (
      existing.allowance_digest !== allowance.contractDigest ||
      existing.allowance_observed_at_ms !== allowance.observedAtMs ||
      existing.reset_at_ms !== pool.resetAtMs
    ) {
      this.db.run(
        `UPDATE se_external_search_pool_usage
         SET profile_id = ?, profile_generation = ?, allowance_digest = ?, allowance_observed_at_ms = ?, confirmed_remaining_credits = ?, reset_at_ms = ?,
             consumed_credits = 0, generation = generation + 1, updated_at_ms = ?
         WHERE user_id = ? AND quota_pool_ref = ?`,
        profile.profileId,
        profile.generation,
        allowance.contractDigest,
        allowance.observedAtMs,
        pool.remainingCredits,
        pool.resetAtMs,
        nowMs,
        userId,
        quotaPoolRef,
      );
    }
  }

  protected reserveBudget(input: {
    readonly userId: string;
    readonly automatic: boolean;
    readonly profile: ExternalSearchProfile;
    readonly quotaPoolRef: string;
    readonly limits: ExternalEvidenceBudgetLimits;
    readonly searchRequests: number;
    readonly searchCredits: number;
    readonly fetchRequests: number;
    readonly fetchBytes: number;
    readonly nowMs: number;
  }): void {
    const allowance = input.profile.confirmedCreditAllowance;
    if (allowance === null) throw new ExternalEvidenceSearchConflict('PROVIDER_ALLOWANCE_UNVERIFIED');
    if (!allowance.pools.some((pool) => pool.quotaPoolRef === input.quotaPoolRef)) throw new ExternalEvidenceSearchConflict('PROVIDER_ALLOWANCE_UNVERIFIED');
    const providerRemaining = this.providerPoolRemaining(input.userId, allowance, input.quotaPoolRef, input.nowMs);
    if (providerRemaining < input.searchCredits) throw new ExternalEvidenceSearchConflict('PROVIDER_POOL_ALLOWANCE_EXHAUSTED');
    const allPoolsRemaining = allowance.pools.reduce(
      (sum, pool) => sum + this.providerPoolRemaining(input.userId, allowance, pool.quotaPoolRef, input.nowMs),
      0,
    );
    if (allPoolsRemaining - input.searchCredits < input.limits.monthlyReserveCredits) throw new ExternalEvidenceSearchConflict('PRODUCT_BUDGET_EXHAUSTED');
    const day = utcDay(input.nowMs);
    const month = utcMonth(input.nowMs);
    this.rolloverVerifiedMonth(input.userId, input.nowMs);
    let bucket = this.db.get<Record<string, number | string>>('SELECT * FROM se_external_search_budget_buckets WHERE user_id = ?', input.userId);
    if (bucket !== undefined && String(bucket.month_key) !== month) throw new ExternalEvidenceSearchConflict('PRODUCT_BUDGET_EXHAUSTED');
    if (bucket !== undefined && input.nowMs < Number(bucket.last_observed_at_ms)) throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_CLOCK_ROLLBACK');
    if (bucket === undefined) {
      this.db.run(
        `INSERT INTO se_external_search_budget_buckets
         (user_id, day_key, month_key, last_observed_at_ms, generation, updated_at_ms)
         VALUES (?, ?, ?, ?, 1, ?)`,
        input.userId,
        day,
        month,
        input.nowMs,
        input.nowMs,
      );
    } else {
      const resetDay = bucket.day_key !== day;
      if (String(bucket.month_key) > month || String(bucket.day_key) > day) throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_CLOCK_ROLLBACK');
      if (
        resetDay &&
        (Number(bucket.automatic_day_reserved) > 0 ||
          Number(bucket.total_day_reserved) > 0 ||
          Number(bucket.fetch_day_reserved) > 0 ||
          Number(bucket.fetch_bytes_reserved) > 0)
      )
        throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_BUDGET_STALE');
      this.db.run(
        `UPDATE se_external_search_budget_buckets SET
           day_key = ?, month_key = ?,
           automatic_day_consumed = CASE WHEN ? THEN 0 ELSE automatic_day_consumed END,
           automatic_day_reserved = CASE WHEN ? THEN 0 ELSE automatic_day_reserved END,
           total_day_consumed = CASE WHEN ? THEN 0 ELSE total_day_consumed END,
           total_day_reserved = CASE WHEN ? THEN 0 ELSE total_day_reserved END,
           fetch_day_consumed = CASE WHEN ? THEN 0 ELSE fetch_day_consumed END,
           fetch_day_reserved = CASE WHEN ? THEN 0 ELSE fetch_day_reserved END,
           fetch_bytes_consumed = CASE WHEN ? THEN 0 ELSE fetch_bytes_consumed END,
           fetch_bytes_reserved = CASE WHEN ? THEN 0 ELSE fetch_bytes_reserved END,
           known_cost_microusd_consumed = CASE WHEN ? THEN 0 ELSE known_cost_microusd_consumed END,
           known_cost_microusd_reserved = CASE WHEN ? THEN 0 ELSE known_cost_microusd_reserved END,
           last_observed_at_ms = ?, generation = generation + 1, updated_at_ms = ?
         WHERE user_id = ?`,
        day,
        month,
        resetDay ? 1 : 0,
        resetDay ? 1 : 0,
        resetDay ? 1 : 0,
        resetDay ? 1 : 0,
        resetDay ? 1 : 0,
        resetDay ? 1 : 0,
        resetDay ? 1 : 0,
        resetDay ? 1 : 0,
        resetDay ? 1 : 0,
        resetDay ? 1 : 0,
        input.nowMs,
        input.nowMs,
        input.userId,
      );
    }
    bucket = this.db.get<Record<string, number | string>>('SELECT * FROM se_external_search_budget_buckets WHERE user_id = ?', input.userId)!;
    const number = (name: string) => Number(bucket![name]);
    if (
      (input.automatic && number('automatic_day_consumed') + number('automatic_day_reserved') + input.searchRequests > input.limits.automaticDailyRequests) ||
      (input.automatic &&
        number('automatic_month_consumed') + number('automatic_month_reserved') + input.searchCredits > input.limits.automaticMonthlyCredits) ||
      number('total_day_consumed') + number('total_day_reserved') + input.searchRequests > input.limits.totalDailyRequests ||
      number('total_month_consumed') + number('total_month_reserved') + input.searchCredits > input.limits.totalMonthlyCredits ||
      number('fetch_day_consumed') + number('fetch_day_reserved') + input.fetchRequests > input.limits.fetchDailyRequests ||
      number('fetch_bytes_consumed') + number('fetch_bytes_reserved') + input.fetchBytes > input.limits.fetchDailyBytes ||
      number('known_cost_microusd_consumed') + number('known_cost_microusd_reserved') > input.limits.knownCostDailyMicrousd
    )
      throw new ExternalEvidenceSearchConflict('PRODUCT_BUDGET_EXHAUSTED');
    this.ensurePoolUsage(input.userId, input.profile, input.quotaPoolRef, input.nowMs);
    this.db.run(
      `UPDATE se_external_search_budget_buckets SET
         automatic_day_reserved = automatic_day_reserved + ?,
         automatic_month_reserved = automatic_month_reserved + ?,
         total_day_reserved = total_day_reserved + ?, total_month_reserved = total_month_reserved + ?,
         fetch_day_reserved = fetch_day_reserved + ?, fetch_bytes_reserved = fetch_bytes_reserved + ?,
         last_observed_at_ms = ?, generation = generation + 1, updated_at_ms = ? WHERE user_id = ?`,
      input.automatic ? input.searchRequests : 0,
      input.automatic ? input.searchCredits : 0,
      input.searchRequests,
      input.searchCredits,
      input.fetchRequests,
      input.fetchBytes,
      input.nowMs,
      input.nowMs,
      input.userId,
    );
    this.db.run(
      `UPDATE se_external_search_pool_usage
       SET reserved_credits = reserved_credits + ?, generation = generation + 1, updated_at_ms = ?
       WHERE user_id = ? AND quota_pool_ref = ?`,
      input.searchCredits,
      input.nowMs,
      input.userId,
      input.quotaPoolRef,
    );
  }

  protected addSettledKnownCost(attemptId: string, costMicrousd: number, nowMs: number): void {
    if (costMicrousd === 0) return;
    this.db.run(
      `UPDATE se_external_search_budget_buckets
       SET known_cost_microusd_consumed = known_cost_microusd_consumed + ?,
           last_observed_at_ms = max(last_observed_at_ms, ?), generation = generation + 1, updated_at_ms = ?
       WHERE EXISTS (
         SELECT 1 FROM se_external_search_attempts AS attempt
         JOIN se_external_search_operations AS operation USING (operation_id)
         WHERE attempt.attempt_id = ? AND attempt.attempt_seq <= operation.budget_settled_attempt_seq
           AND operation.user_id = se_external_search_budget_buckets.user_id
           AND strftime('%Y-%m-%d', attempt.intent_at_ms / 1000, 'unixepoch') = se_external_search_budget_buckets.day_key
       )`,
      costMicrousd,
      nowMs,
      nowMs,
      attemptId,
    );
  }

  protected reconcileBudget(operationId: string, nowMs: number): void {
    const operation = this.db.get<OperationRow>('SELECT * FROM se_external_search_operations WHERE operation_id = ?', operationId);
    if (
      operation === undefined ||
      (operation.reserved_search_requests === 0 && operation.reserved_fetch_requests === 0 && operation.reserved_fetch_bytes === 0)
    )
      return;
    const actual = this.db.get<{
      search_requests: number;
      search_credits: number;
      fetch_requests: number;
      fetch_bytes: number;
      known_cost: number;
    }>(
      `SELECT
         coalesce(sum(CASE WHEN attempt_kind = 'SEARCH' AND intent_at_ms IS NOT NULL THEN 1 ELSE 0 END), 0) AS search_requests,
         coalesce(sum(CASE WHEN attempt_kind = 'SEARCH' AND intent_at_ms IS NOT NULL
                           THEN coalesce(actual_credits, reserved_credits) ELSE 0 END), 0) AS search_credits,
         coalesce(sum(CASE WHEN attempt_kind = 'FETCH' AND intent_at_ms IS NOT NULL THEN 1 ELSE 0 END), 0) AS fetch_requests,
         coalesce(sum(CASE WHEN attempt_kind = 'FETCH' AND intent_at_ms IS NOT NULL THEN coalesce(actual_bytes, reserved_bytes) ELSE 0 END), 0) AS fetch_bytes,
         coalesce(sum(coalesce(known_cost_microusd, 0)), 0) AS known_cost
       FROM se_external_search_attempts WHERE operation_id = ? AND attempt_seq > ? AND state <> 'CANCELLED_BEFORE_SEND'`,
      operationId,
      operation.budget_settled_attempt_seq,
    )!;
    const automatic = operation.trigger_kind === 'AUTOMATIC_CHECKPOINT';
    this.db.run(
      `UPDATE se_external_search_budget_buckets SET
         automatic_day_reserved = automatic_day_reserved - ?,
         automatic_month_reserved = automatic_month_reserved - ?,
         automatic_day_consumed = automatic_day_consumed + ?,
         automatic_month_consumed = automatic_month_consumed + ?,
         total_day_reserved = total_day_reserved - ?, total_month_reserved = total_month_reserved - ?,
         total_day_consumed = total_day_consumed + ?, total_month_consumed = total_month_consumed + ?,
         fetch_day_reserved = fetch_day_reserved - ?, fetch_bytes_reserved = fetch_bytes_reserved - ?,
         fetch_day_consumed = fetch_day_consumed + ?, fetch_bytes_consumed = fetch_bytes_consumed + ?,
         known_cost_microusd_consumed = known_cost_microusd_consumed + ?,
         last_observed_at_ms = max(last_observed_at_ms, ?), generation = generation + 1, updated_at_ms = ?
       WHERE user_id = ?`,
      automatic ? operation.reserved_search_requests : 0,
      automatic ? operation.reserved_search_credits : 0,
      automatic ? actual.search_requests : 0,
      automatic ? actual.search_credits : 0,
      operation.reserved_search_requests,
      operation.reserved_search_credits,
      actual.search_requests,
      actual.search_credits,
      operation.reserved_fetch_requests,
      operation.reserved_fetch_bytes,
      actual.fetch_requests,
      actual.fetch_bytes,
      actual.known_cost,
      nowMs,
      nowMs,
      operation.user_id,
    );
    const poolUsage = new Map<string, { reserved: number; consumed: number }>();
    const searchAttempts = this.db.all<{ quota_pool_ref: string; actual_credits: number | null; reserved_credits: number; state: string }>(
      `SELECT quota_pool_ref, actual_credits, reserved_credits, state FROM se_external_search_attempts
       WHERE operation_id = ? AND attempt_seq > ? AND attempt_kind = 'SEARCH' AND intent_at_ms IS NOT NULL`,
      operationId,
      operation.budget_settled_attempt_seq,
    );
    for (const attempt of searchAttempts) {
      const entry = poolUsage.get(attempt.quota_pool_ref) ?? { reserved: 0, consumed: 0 };
      entry.reserved += 1;
      entry.consumed += attempt.state === 'CANCELLED_BEFORE_SEND' ? 0 : (attempt.actual_credits ?? attempt.reserved_credits);
      poolUsage.set(attempt.quota_pool_ref, entry);
    }
    const unsent = operation.reserved_search_credits - searchAttempts.length;
    if (unsent < 0) throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_POOL_RESERVATION_CORRUPT');
    if (unsent > 0) {
      const entry = poolUsage.get(operation.quota_pool_ref) ?? { reserved: 0, consumed: 0 };
      entry.reserved += unsent;
      poolUsage.set(operation.quota_pool_ref, entry);
    }
    for (const [poolRef, usage] of poolUsage) {
      const changed = this.db.run(
        `UPDATE se_external_search_pool_usage
         SET reserved_credits = reserved_credits - ?, consumed_credits = consumed_credits + ?,
             generation = generation + 1, updated_at_ms = ?
         WHERE user_id = ? AND quota_pool_ref = ? AND reserved_credits >= ?`,
        usage.reserved,
        usage.consumed,
        nowMs,
        operation.user_id,
        poolRef,
        usage.reserved,
      ).changes;
      if (changed !== 1) throw new ExternalEvidenceSearchConflict('EXTERNAL_SEARCH_POOL_RESERVATION_CORRUPT');
    }
    this.db.run(
      `UPDATE se_external_search_operations SET reserved_search_requests = 0,
         reserved_search_credits = 0, reserved_fetch_requests = 0,
         reserved_fetch_bytes = 0, reserved_cost_microusd = 0,
         budget_settled_attempt_seq = (SELECT coalesce(max(attempt_seq), budget_settled_attempt_seq)
           FROM se_external_search_attempts WHERE operation_id = ?)
       WHERE operation_id = ?`,
      operationId,
      operationId,
    );
    this.rolloverVerifiedMonth(operation.user_id, nowMs);
  }
}
