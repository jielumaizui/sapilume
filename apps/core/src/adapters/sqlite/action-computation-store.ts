import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import { EvolutionBudgetUnavailable } from '../../modules/evolution/evolution-model-attempt-persistence-contract.js';
import { CAPABILITY_COMPUTATION_BUDGET } from '../../modules/action/action-method-port.js';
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

  reserveComputation(claim: OwnerWorkClaim, nodeId: number, attemptNo: number, maxMs: number, nowMs: number): number {
    return this.db.transaction(() => {
      if (!this.owns(claim) || !Number.isFinite(maxMs) || maxMs <= 0) throw new Error('ACTION_COMPUTATION_CLAIM_STALE');
      const execution = this.frozen(claim.workId);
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
              claim.workId,
            );
      if (execution.purpose !== 'TASK' && row === undefined) throw new Error('ACTION_COMPUTATION_OWNER_INVALID');
      const today = new Date(nowMs).toISOString().slice(0, 10);
      const day = row?.compute_budget_day !== undefined && row.compute_budget_day !== null && row.compute_budget_day > today ? row.compute_budget_day : today;
      const used = row?.compute_budget_day === day ? row.budget_compute_ms : 0;
      const remaining = Math.min(
        Math.floor(CAPABILITY_COMPUTATION_BUDGET.maxComputeTotalMs - this.computationElapsedMs(claim.workId)),
        this.learningComputationRemaining(claim.workId) ?? Number.POSITIVE_INFINITY,
      );
      if (remaining <= 0) throw new Error('ACTION_COMPUTATION_BUDGET_EXHAUSTED');
      const reserved = Math.min(
        remaining,
        row === undefined || limit === undefined ? Math.floor(maxMs) : Math.min(Math.floor(maxMs), Math.max(0, limit - used)),
      );
      if (reserved === 0) throw new EvolutionBudgetUnavailable('WAIT_NEXT_DAY', 'COMPUTE');
      const changed = this.db.run(
        `UPDATE ac_execution_steps SET compute_budget_day = ?, reserved_compute_ms = ?
         WHERE execution_id = ? AND node_id = ? AND attempt_no = ? AND state = 'RESERVED' AND claim_token = ?
           AND reserved_compute_ms IS NULL`,
        day,
        reserved,
        claim.workId,
        nodeId,
        attemptNo,
        claim.claimToken,
      ).changes;
      if (changed !== 1) throw new Error('ACTION_COMPUTATION_RESERVATION_CONFLICT');
      if (row !== undefined)
        this.db.run('UPDATE ev_programme SET compute_budget_day = ?, budget_compute_ms = ? WHERE programme_id = ?', day, used + reserved, row.programme_id);
      return reserved;
    });
  }

  settleComputation(claim: OwnerWorkClaim, nodeId: number, attemptNo: number, elapsedMs: number): void {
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
}
