import type { SqliteDatabase } from './database.js';

/** Action invalidation also seals any physical EV effect already accepted by that execution. */
export function invalidateExperimentalAction(db: SqliteDatabase, executionId: string, code: string): void {
  const nowMs = Date.now();
  db.run(
    `UPDATE ac_executions SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM ac_executions), state = 'INVALIDATED', failure_code =
  ?, output_artifact_ref = NULL,
      claim_token = NULL, lease_until_ms = NULL, terminal_at_ms = ?, updated_at_ms = ?, revision = revision + 1
      WHERE execution_id = ? AND purpose IN ('TRAIN','EVALUATE') AND (state != 'INVALIDATED' OR output_artifact_ref IS NOT NULL OR
        failure_code IS NOT ?)`,
    code,
    nowMs,
    nowMs,
    executionId,
    code,
  );
  db.run(
    `UPDATE ac_execution_steps SET state = CASE WHEN state = 'SENT' THEN 'SENT_RESULT_UNKNOWN' WHEN state = 'RESERVED' THEN 'FAILED' ELSE state END,
      claim_token = NULL, result_ref = NULL, updated_at_ms = ? WHERE execution_id = ?
      AND (state IN ('RESERVED','SENT') OR claim_token IS NOT NULL OR result_ref IS NOT NULL)`,
    nowMs,
    executionId,
  );
  db.run(
    `UPDATE ev_model_attempts SET state = CASE WHEN state = 'SENT' THEN 'UNKNOWN' ELSE 'FAILED' END,
      error_code = ?, settled_at_ms = ? WHERE action_execution_id = ? AND state IN ('RESERVED','SENT')`,
    code,
    nowMs,
    executionId,
  );
}
