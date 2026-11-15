import { randomUUID } from 'node:crypto';
import type { OwnerWorkClaim, OwnerWorkLane } from '../../support/durable-work/owner-work-contract.js';
import { SqliteActionStepStore } from './action-step-store.js';
import type { SqliteDatabase } from './database.js';

/** Action claims preserve unsent steps across quota waits without consuming a retry. */
export abstract class SqliteActionClaimStore extends SqliteActionStepStore {
  constructor(
    db: SqliteDatabase,
    protected readonly evaluationEnabled: () => boolean,
  ) {
    super(db);
  }

  claimDue(lane: OwnerWorkLane, nowMs: number, limit: number, leaseMs: number): readonly OwnerWorkClaim[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('ACTION_CLAIM_LIMIT_INVALID');
    const rootManifest = `COALESCE((SELECT manifest_json FROM ev_capability_bodies WHERE revision_id=ac_executions.capability_revision_id
      AND content_state='AVAILABLE'),
      (SELECT temporary_method_json FROM ev_capability_trial_results WHERE execution_id=ac_executions.execution_id))`;
    const learnerModelNode = `(CASE WHEN step_cursor <= 12 THEN json_extract(${rootManifest},'$.specification.workflow[' || (step_cursor-1) || '].kind')
      ELSE (SELECT json_extract(child.manifest_json,'$.specification.workflow[' || ((step_cursor-13)%12) || '].kind') FROM ev_capability_bodies AS child
        WHERE child.revision_id=json_extract(${rootManifest},'$.specification.workflow[' || ((step_cursor-13)/12) || '].dependencyRevisionId')
        AND child.content_state='AVAILABLE') END IS 'infer')`;
    return this.db.transaction(() => {
      const rows = this.db.all<{ execution_id: string; step_cursor: number; input_cut_digest: string }>(
        `SELECT execution_id, step_cursor, input_cut_digest FROM ac_executions
         WHERE state IN ('ACCEPTED', 'RUNNING') AND claim_token IS NULL AND due_at_ms <= ?
           AND (purpose = 'TASK' OR ? = 1)
           AND (${
             lane === 'MODEL'
               ? `(method_kind = 'BUILTIN_BASELINE' AND step_cursor IN (3, 5)) OR (method_kind = 'TEMPORARY' AND step_cursor = 0) OR ${learnerModelNode}`
               : `((method_kind IN ('LEARNED','TEMPORARY') AND step_cursor > 0) OR (method_kind = 'BUILTIN_BASELINE'
        AND step_cursor IN (1, 2, 4, 6))) AND NOT ${learnerModelNode}`
           })
         ORDER BY due_at_ms, execution_id LIMIT ?`,
        nowMs,
        this.evaluationEnabled() ? 1 : 0,
        limit,
      );
      return rows.map((row) => {
        const token = randomUUID();
        const deadlineMs = nowMs + leaseMs;
        this.db.run(
          `UPDATE ac_executions SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM ac_executions), state = 'RUNNING', claim_token = ?,
  lease_until_ms = ?,
          revision = revision + 1, updated_at_ms = ? WHERE execution_id = ? AND claim_token IS NULL`,
          token,
          deadlineMs,
          nowMs,
          row.execution_id,
        );
        const ready = this.db.get<{ attempt_no: number }>(
          `SELECT attempt_no FROM ac_execution_steps WHERE execution_id = ? AND node_id = ? AND state = 'READY' AND effect_ref IS NULL
           ORDER BY attempt_no DESC LIMIT 1`,
          row.execution_id,
          row.step_cursor,
        );
        if (ready !== undefined) {
          this.db.run(
            `UPDATE ac_execution_steps SET state = 'RESERVED', claim_token = ?, updated_at_ms = ?
             WHERE execution_id = ? AND node_id = ? AND attempt_no = ? AND state = 'READY' AND effect_ref IS NULL`,
            token,
            nowMs,
            row.execution_id,
            row.step_cursor,
            ready.attempt_no,
          );
        } else {
          const attemptNo =
            (this.db.get<{ count: number }>(
              'SELECT MAX(attempt_no) AS count FROM ac_execution_steps WHERE execution_id = ? AND node_id = ?',
              row.execution_id,
              row.step_cursor,
            )?.count ?? 0) + 1;
          this.db.run(
            `INSERT INTO ac_execution_steps (execution_id, node_id, attempt_no, state, input_digest, claim_token, created_at_ms, updated_at_ms)
          VALUES (?, ?, ?, 'RESERVED', ?, ?, ?, ?)`,
            row.execution_id,
            row.step_cursor,
            attemptNo,
            row.input_cut_digest,
            token,
            nowMs,
            nowMs,
          );
        }
        return {
          ownerId: lane === 'MODEL' ? 'action-model' : 'action-maintenance',
          workId: row.execution_id,
          claimToken: token,
          leaseUntilMs: deadlineMs,
          deadlineMs,
        };
      });
    });
  }

  renew(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return (
      this.db.run(
        `UPDATE ac_executions SET lease_until_ms = ? WHERE execution_id = ? AND claim_token = ?
      AND state = 'RUNNING' AND lease_until_ms > ?`,
        leaseUntilMs,
        claim.workId,
        claim.claimToken,
        Date.now(),
      ).changes === 1
    );
  }

  owns(claim: OwnerWorkClaim): boolean {
    return (
      this.db.get(
        `SELECT 1 FROM ac_executions WHERE execution_id = ? AND claim_token = ?
      AND state = 'RUNNING' AND lease_until_ms > ?`,
        claim.workId,
        claim.claimToken,
        Date.now(),
      ) !== undefined
    );
  }

  parkModel(claim: OwnerWorkClaim, reasonCode: string, nowMs: number): void {
    if (!this.owns(claim)) throw new Error('ACTION_CLAIM_STALE');
    const day = this.db.get<{ budget_day: string | null }>(
      `SELECT MAX(COALESCE(programme.budget_day,''),COALESCE(programme.compute_budget_day,'')) AS budget_day
       FROM ac_executions AS execution
       LEFT JOIN ev_training_permits AS permit ON permit.execution_id = execution.execution_id
       LEFT JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = permit.learning_attempt_id
       LEFT JOIN ev_capability_trial_results AS trial ON trial.execution_id = execution.execution_id
       LEFT JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = trial.evaluation_id
       JOIN ev_programme AS programme ON programme.programme_id = COALESCE(learning.programme_id,evaluation.programme_id)
       WHERE execution.execution_id = ?`,
      claim.workId,
    )?.budget_day;
    const today = new Date(nowMs).toISOString().slice(0, 10);
    const nextDue =
      reasonCode === 'BUDGET_CONFIGURATION_REQUIRED'
        ? 253402300799000
        : reasonCode === 'WAIT_NEXT_DAY'
          ? Date.parse(`${day != null && day > today ? day : today}T00:00:00Z`) + 86400000
          : nowMs + 60000;
    this.db.run(
      `UPDATE ac_execution_steps SET state = 'READY', claim_token = NULL, updated_at_ms = ?,
       guard_receipt_json=CASE WHEN guard_receipt_json IS NULL THEN NULL ELSE json_set(guard_receipt_json,'$.bodyStarted',json('false')) END
      WHERE execution_id = ? AND claim_token = ? AND state = 'RESERVED' AND effect_ref IS NULL`,
      nowMs,
      claim.workId,
      claim.claimToken,
    );
    this.db.run(
      `UPDATE ac_executions SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM ac_executions), claim_token = NULL, lease_until_ms =
  NULL, due_at_ms = ?, failure_code = ?,
      revision = revision + 1, updated_at_ms = ? WHERE execution_id = ? AND claim_token = ?`,
      nextDue,
      reasonCode,
      nowMs,
      claim.workId,
      claim.claimToken,
    );
  }
}
