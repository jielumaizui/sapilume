import { CAPABILITY_COMPUTATION_BUDGET } from '../../modules/action/action-method-port.js';
import type { FrozenActionExecution } from '../../modules/action/action-persistence-port.js';
import {
  type ApplicabilityGuardCheck,
  ApplicabilityGuardCheckSchema,
  type ApplicabilityGuardScope,
  type ComputationReservation,
  type ComputationReservationPhase,
  decodeGuardReceipt,
  encodeGuardReceipt,
  type GuardSettlement,
  recordGuardDay,
} from '../../modules/action/applicability-guard-receipt.js';
import { EvolutionBudgetUnavailable } from '../../modules/evolution/evolution-model-attempt-persistence-contract.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import { SqliteActionClaimStore } from './action-claim-store.js';
import type { SqliteDatabase } from './database.js';

/** Physical computation reservations remain with Action steps; EV coordinates its daily learning limit. */
export abstract class SqliteActionComputationStore extends SqliteActionClaimStore {
  constructor(
    db: SqliteDatabase,
    evaluationEnabled: () => boolean,
    private readonly dailyComputeLimit: () => number | undefined,
    private readonly learningComputationRemaining: (executionId: string) => number | null,
  ) {
    super(db, evaluationEnabled);
  }

  markMethodBody(claim: OwnerWorkClaim): void {
    if (!this.owns(claim)) throw new Error('ACTION_CLAIM_STALE');
    if (this.db.get('SELECT 1 FROM ac_execution_steps WHERE execution_id=? AND guard_reservation_token IS NOT NULL LIMIT 1', claim.workId) !== undefined)
      throw new Error('ACTION_GUARD_STILL_PENDING');
    const row = this.db.get<{ guard_receipt_json: string | null }>(
      "SELECT guard_receipt_json FROM ac_execution_steps WHERE execution_id=? AND claim_token=? AND state='RESERVED'",
      claim.workId,
      claim.claimToken,
    );
    if (row === undefined) throw new Error('ACTION_CLAIM_STALE');
    const receipt = decodeGuardReceipt(row.guard_receipt_json);
    receipt.bodyStarted = true;
    this.db.run(
      "UPDATE ac_execution_steps SET guard_receipt_json=? WHERE execution_id=? AND claim_token=? AND state='RESERVED'",
      encodeGuardReceipt(receipt),
      claim.workId,
      claim.claimToken,
    );
  }

  hasExpiredClaims(nowMs: number): boolean {
    return (
      this.db.get('SELECT 1 FROM ac_executions WHERE claim_token IS NOT NULL AND lease_until_ms<=? LIMIT 1', nowMs) !== undefined ||
      this.db.get(`SELECT 1 FROM ac_execution_steps AS step JOIN ac_executions AS execution USING(execution_id)
        WHERE step.guard_reservation_token IS NOT NULL AND execution.state NOT IN ('ACCEPTED','RUNNING','WAITING_OBSERVATION') LIMIT 1`) !== undefined
    );
  }

  hasPendingGuard(executionId: string): boolean {
    return this.db.get('SELECT 1 FROM ac_execution_steps WHERE execution_id=? AND guard_reservation_token IS NOT NULL LIMIT 1', executionId) !== undefined;
  }

  guardEntryCut(execution: FrozenActionExecution, offset: number): { digest: string; refCount: number } | null {
    const rows = this.db.all<{ guard_receipt_json: string | null }>(
      'SELECT guard_receipt_json FROM ac_execution_steps WHERE execution_id=? AND node_id=? ORDER BY attempt_no LIMIT 2',
      execution.executionId,
      offset + 1,
    );
    const entry = rows
      .flatMap((row) => decodeGuardReceipt(row.guard_receipt_json).scopes)
      .find((scope) => scope.check.invocationOffset === offset && scope.result?.verdict === 'APPLICABLE');
    if (entry === undefined) return null;
    const digest = entry.check.currentCutDigest;
    if (digest === execution.inputCutDigest) return { digest, refCount: execution.initialCut.refs.length };
    const cut = this.db.get<{ sequence: number }>(
      'SELECT sequence FROM ac_continuation_cuts WHERE execution_id=? AND cut_digest=?',
      execution.executionId,
      digest,
    );
    if (cut === undefined) throw new Error('ACTION_GUARD_ENTRY_CUT_INVALID');
    const count = this.db.get<{ count: number }>(
      'SELECT COALESCE(SUM(json_array_length(source_refs_json)),0) AS count FROM ac_continuation_cuts WHERE execution_id=? AND sequence<=?',
      execution.executionId,
      cut.sequence,
    )!.count;
    const refCount = execution.initialCut.refs.length + count;
    if (refCount > execution.currentRefs.length) throw new Error('ACTION_GUARD_ENTRY_CUT_INVALID');
    return { digest, refCount };
  }

  private reserveBudget(executionId: string, maxMs: number, nowMs: number) {
    const execution = this.frozen(executionId);
    const limit = this.dailyComputeLimit();
    if (execution === null) throw new Error('ACTION_COMPUTATION_OWNER_INVALID');
    if (execution.purpose !== 'TASK' && limit === 0) throw new EvolutionBudgetUnavailable('BUDGET_CONFIGURATION_REQUIRED', 'COMPUTE');
    const row =
      execution.purpose === 'TASK'
        ? undefined
        : this.db.get<{
            programme_id: string;
            compute_budget_day: string | null;
            budget_compute_ms: number;
          }>(
            `SELECT programme.programme_id, programme.compute_budget_day, programme.budget_compute_ms FROM ac_executions AS execution
         LEFT JOIN ev_training_permits AS permit ON permit.execution_id = execution.execution_id
         LEFT JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = permit.learning_attempt_id
         LEFT JOIN ev_capability_trial_results AS trial ON trial.execution_id = execution.execution_id
         LEFT JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = trial.evaluation_id
         JOIN ev_programme AS programme ON programme.programme_id = COALESCE(learning.programme_id, evaluation.programme_id)
         WHERE execution.execution_id = ?`,
            executionId,
          );
    if (execution.purpose !== 'TASK' && row === undefined) throw new Error('ACTION_COMPUTATION_OWNER_INVALID');
    const today = new Date(nowMs).toISOString().slice(0, 10);
    const day = row?.compute_budget_day !== undefined && row.compute_budget_day !== null && row.compute_budget_day > today ? row.compute_budget_day : today;
    const used = row?.compute_budget_day === day ? row.budget_compute_ms : 0;
    const remaining = Math.min(
      Math.floor(CAPABILITY_COMPUTATION_BUDGET.maxComputeTotalMs - this.computationElapsedMs(executionId)),
      this.learningComputationRemaining(executionId) ?? Number.POSITIVE_INFINITY,
    );
    if (remaining <= 0) throw new Error('ACTION_COMPUTATION_BUDGET_EXHAUSTED');
    const reserved = Math.min(remaining, row === undefined || limit === undefined ? Math.floor(maxMs) : Math.min(Math.floor(maxMs), Math.max(0, limit - used)));
    if (reserved === 0) throw new EvolutionBudgetUnavailable('WAIT_NEXT_DAY', 'COMPUTE');
    return { day, reserved, programmeId: row?.programme_id ?? null, used };
  }

  guardState(executionId: string, nodeId: number, attemptNo: number, check: ApplicabilityGuardCheck) {
    ApplicabilityGuardCheckSchema.parse(check);
    if (check.executionId !== executionId) throw new Error('ACTION_GUARD_CONTEXT_INVALID');
    const row = this.db.get<{ guard_generation: number; guard_reservation_token: string | null }>(
      'SELECT guard_generation,guard_reservation_token FROM ac_execution_steps WHERE execution_id=? AND node_id=? AND attempt_no=?',
      executionId,
      nodeId,
      attemptNo,
    );
    if (row === undefined) throw new Error('ACTION_GUARD_STEP_INVALID');
    const rows = this.db.all<{ guard_receipt_json: string }>(
      'SELECT guard_receipt_json FROM ac_execution_steps WHERE execution_id=? AND guard_receipt_json IS NOT NULL LIMIT 313',
      executionId,
    );
    if (rows.length > 312) throw new Error('ACTION_GUARD_STEP_LIMIT');
    let scope: ApplicabilityGuardScope | null = null;
    for (const stored of rows)
      for (const found of decodeGuardReceipt(stored.guard_receipt_json).scopes) {
        if (found.check.key !== check.key) continue;
        if (scope?.result != null && found.result != null && JSON.stringify(scope.result) !== JSON.stringify(found.result))
          throw new Error('ACTION_GUARD_RECEIPT_INVALID');
        scope =
          scope === null
            ? found
            : {
                ...found,
                attempts: Math.max(scope.attempts, found.attempts),
                result: scope.result ?? found.result,
                busyStartedAt:
                  scope.busyStartedAt === null
                    ? found.busyStartedAt
                    : found.busyStartedAt === null
                      ? scope.busyStartedAt
                      : Math.min(scope.busyStartedAt, found.busyStartedAt),
                busyCount: Math.max(scope.busyCount, found.busyCount),
              };
      }
    return { generation: row.guard_generation, pending: row.guard_reservation_token !== null, scope };
  }

  reserveComputation(
    claim: OwnerWorkClaim,
    nodeId: number,
    attemptNo: number,
    maxMs: number,
    nowMs: number,
    phase: ComputationReservationPhase,
  ): { status: 'RESERVED' | 'ALREADY_RESERVED'; reservation: ComputationReservation } {
    return this.db.transaction(() => {
      if (!this.owns(claim) || !Number.isFinite(maxMs) || maxMs <= 0) throw new Error('ACTION_COMPUTATION_CLAIM_STALE');
      let guardReceipt: ReturnType<typeof decodeGuardReceipt> | undefined;
      if (phase.phase === 'GUARD') {
        const row = this.db.get<GuardRow>(
          'SELECT * FROM ac_execution_steps WHERE execution_id=? AND node_id=? AND attempt_no=?',
          claim.workId,
          nodeId,
          attemptNo,
        );
        if (row === undefined || row.state !== 'RESERVED' || row.claim_token !== claim.claimToken) throw new Error('ACTION_COMPUTATION_CLAIM_STALE');
        if (
          row.guard_generation === phase.expectedGeneration + 1 &&
          row.guard_context_digest === phase.check.key &&
          row.guard_reservation_token === phase.token
        )
          return {
            status: 'ALREADY_RESERVED',
            reservation: {
              phase: 'GUARD',
              generation: row.guard_generation,
              contextDigest: row.guard_context_digest,
              token: phase.token,
              reservedMs: row.guard_reserved_compute_ms!,
            },
          };
        if (
          row.guard_generation !== phase.expectedGeneration ||
          this.db.get('SELECT 1 FROM ac_execution_steps WHERE execution_id=? AND guard_reservation_token IS NOT NULL LIMIT 1', claim.workId) !== undefined
        )
          throw new Error('ACTION_COMPUTATION_RESERVATION_CONFLICT');
        const state = this.guardState(claim.workId, nodeId, attemptNo, phase.check);
        if (state.scope?.result != null) throw new Error('ACTION_GUARD_ALREADY_SETTLED');
        if ((state.scope?.attempts ?? 0) >= 2) throw new Error('ACTION_GUARD_ATTEMPTS_EXHAUSTED');
        if (
          state.scope?.busyStartedAt != null &&
          (nowMs < state.scope.busyStartedAt || nowMs - state.scope.busyStartedAt >= 5000 || state.scope.busyCount >= 100)
        )
          throw new Error('ACTION_GUARD_RUNTIME_BUSY_EXHAUSTED');
        guardReceipt = decodeGuardReceipt(row.guard_receipt_json);
        guardReceipt.scopes = guardReceipt.scopes.filter(
          (scope) => scope.check.currentCutDigest === phase.check.currentCutDigest && scope.check.invocationOffset !== phase.check.invocationOffset,
        );
        guardReceipt.scopes.push({
          ...state.scope,
          check: phase.check,
          attempts: (state.scope?.attempts ?? 0) + 1,
          result: null,
          busyStartedAt: state.scope?.busyStartedAt ?? null,
          busyCount: state.scope?.busyCount ?? 0,
        });
      }
      const budget = this.reserveBudget(claim.workId, maxMs, nowMs);
      const changed =
        phase.phase === 'BODY'
          ? this.db.run(
              `UPDATE ac_execution_steps SET compute_budget_day=?,reserved_compute_ms=?
         WHERE execution_id=? AND node_id=? AND attempt_no=? AND state='RESERVED' AND claim_token=? AND reserved_compute_ms IS NULL`,
              budget.day,
              budget.reserved,
              claim.workId,
              nodeId,
              attemptNo,
              claim.claimToken,
            ).changes
          : this.db.run(
              `UPDATE ac_execution_steps SET guard_generation=guard_generation+1,guard_context_digest=?,guard_reservation_token=?,
          guard_reserved_compute_ms=?,guard_budget_day=?,guard_receipt_json=?
         WHERE execution_id=? AND node_id=? AND attempt_no=? AND state='RESERVED' AND claim_token=? AND guard_generation=? AND guard_reservation_token IS NULL`,
              phase.check.key,
              phase.token,
              budget.reserved,
              budget.day,
              encodeGuardReceipt(guardReceipt!),
              claim.workId,
              nodeId,
              attemptNo,
              claim.claimToken,
              phase.expectedGeneration,
            ).changes;
      if (changed !== 1) throw new Error('ACTION_COMPUTATION_RESERVATION_CONFLICT');
      if (budget.programmeId !== null)
        this.db.run(
          'UPDATE ev_programme SET compute_budget_day=?,budget_compute_ms=? WHERE programme_id=?',
          budget.day,
          budget.used + budget.reserved,
          budget.programmeId,
        );
      return {
        status: 'RESERVED',
        reservation:
          phase.phase === 'BODY'
            ? { phase: 'BODY', reservedMs: budget.reserved }
            : { phase: 'GUARD', generation: phase.expectedGeneration + 1, contextDigest: phase.check.key, token: phase.token, reservedMs: budget.reserved },
      };
    });
  }

  settleComputation(
    claim: OwnerWorkClaim,
    nodeId: number,
    attemptNo: number,
    elapsedMs: number | null,
    phase: { readonly phase: 'BODY' } | GuardSettlement,
  ): void {
    if (phase.phase === 'GUARD') {
      this.db.transaction(() => this.settleGuard(claim.workId, nodeId, attemptNo, elapsedMs, { ...phase, result: this.owns(claim) ? phase.result : null }));
      return;
    }
    if (elapsedMs === null) throw new Error('ACTION_COMPUTATION_USAGE_INVALID');
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0) throw new Error('ACTION_COMPUTATION_USAGE_INVALID');
    this.db.transaction(() => {
      const row = this.db.get<{ compute_budget_day: string; reserved_compute_ms: number; programme_id: string | null }>(
        `SELECT step.compute_budget_day, step.reserved_compute_ms, COALESCE(learning.programme_id,evaluation.programme_id) AS programme_id
         FROM ac_execution_steps AS step
         LEFT JOIN ev_training_permits AS permit ON permit.execution_id = step.execution_id
         LEFT JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = permit.learning_attempt_id
         LEFT JOIN ev_capability_trial_results AS trial ON trial.execution_id = step.execution_id
         LEFT JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = trial.evaluation_id
         WHERE step.execution_id = ? AND step.node_id = ? AND step.attempt_no = ? AND step.claim_token = ?
           AND step.reserved_compute_ms IS NOT NULL AND step.compute_elapsed_ms IS NULL`,
        claim.workId,
        nodeId,
        attemptNo,
        claim.claimToken,
      );
      if (row === undefined) return;
      this.db.run(
        `UPDATE ac_execution_steps SET compute_elapsed_ms = ? WHERE execution_id = ? AND node_id = ? AND attempt_no = ?`,
        elapsedMs,
        claim.workId,
        nodeId,
        attemptNo,
      );
      if (row.programme_id !== null)
        this.db.run(
          `UPDATE ev_programme SET budget_compute_ms = MAX(0,budget_compute_ms + ?)
        WHERE programme_id = ? AND compute_budget_day = ?`,
          Math.ceil(elapsedMs) - row.reserved_compute_ms,
          row.programme_id,
          row.compute_budget_day,
        );
    });
  }
  private settleGuard(executionId: string, nodeId: number, attemptNo: number, elapsedMs: number | null, settlement: GuardSettlement): void {
    if (elapsedMs !== null && (!Number.isFinite(elapsedMs) || elapsedMs < 0)) throw new Error('ACTION_COMPUTATION_USAGE_INVALID');
    if (settlement.busy && (elapsedMs !== 0 || settlement.result !== null)) throw new Error('ACTION_GUARD_BUSY_USAGE_INVALID');
    this.db.transaction(() => {
      const row = this.db.get<GuardRow & { programme_id: string | null }>(
        `SELECT step.*,COALESCE(learning.programme_id,evaluation.programme_id) AS programme_id FROM ac_execution_steps AS step
         LEFT JOIN ev_training_permits AS permit ON permit.execution_id=step.execution_id
         LEFT JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id=permit.learning_attempt_id
         LEFT JOIN ev_capability_trial_results AS trial ON trial.execution_id=step.execution_id
         LEFT JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id=trial.evaluation_id
         WHERE step.execution_id=? AND step.node_id=? AND step.attempt_no=? AND step.guard_generation=?
           AND step.guard_context_digest=? AND step.guard_reservation_token=?`,
        executionId,
        nodeId,
        attemptNo,
        settlement.generation,
        settlement.contextDigest,
        settlement.token,
      );
      if (row === undefined) return;
      const receipt = decodeGuardReceipt(row.guard_receipt_json);
      const scope = receipt.scopes.find((scope) => scope.check.key === settlement.contextDigest);
      if (scope === undefined) throw new Error('ACTION_GUARD_RECEIPT_INVALID');
      scope.result = settlement.result;
      if (settlement.busy) {
        scope.attempts -= 1;
        scope.busyStartedAt ??= settlement.nowMs;
        scope.busyCount += 1;
      }
      recordGuardDay(receipt, row.guard_budget_day!, elapsedMs);
      const charged = elapsedMs === null ? row.guard_reserved_compute_ms! : Math.ceil(elapsedMs);
      const changed = this.db.run(
        `UPDATE ac_execution_steps SET guard_charged_compute_ms=guard_charged_compute_ms+?,guard_reservation_token=NULL,
         guard_reserved_compute_ms=NULL,guard_receipt_json=?,updated_at_ms=? WHERE execution_id=? AND node_id=? AND attempt_no=?
         AND guard_generation=? AND guard_context_digest=? AND guard_reservation_token=?`,
        charged,
        encodeGuardReceipt(receipt),
        settlement.nowMs,
        executionId,
        nodeId,
        attemptNo,
        settlement.generation,
        settlement.contextDigest,
        settlement.token,
      ).changes;
      if (changed === 1 && row.programme_id !== null)
        this.db.run(
          'UPDATE ev_programme SET budget_compute_ms=MAX(0,budget_compute_ms+?) WHERE programme_id=? AND compute_budget_day=?',
          charged - row.guard_reserved_compute_ms!,
          row.programme_id,
          row.guard_budget_day,
        );
    });
  }

  /** Called synchronously while the runtime holds its inherited child fence. No timeout is death evidence. */
  recoverGuardComputation(executionId: string, nowMs: number): void {
    const rows = this.db.all<GuardRow & { node_id: number; attempt_no: number }>(
      'SELECT * FROM ac_execution_steps WHERE execution_id=? AND guard_reservation_token IS NOT NULL LIMIT 313',
      executionId,
    );
    if (rows.length > 312) throw new Error('ACTION_GUARD_STEP_LIMIT');
    for (const row of rows)
      this.settleGuard(executionId, row.node_id, row.attempt_no, null, {
        phase: 'GUARD',
        generation: row.guard_generation,
        contextDigest: row.guard_context_digest!,
        token: row.guard_reservation_token!,
        reservedMs: row.guard_reserved_compute_ms!,
        result: null,
        busy: false,
        nowMs,
      });
  }
}

interface GuardRow {
  state: string;
  claim_token: string | null;
  guard_generation: number;
  guard_context_digest: string | null;
  guard_reservation_token: string | null;
  guard_reserved_compute_ms: number | null;
  guard_budget_day: string | null;
  guard_receipt_json: string | null;
}
