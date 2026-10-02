import type { SqliteDatabase } from './database.js';
import { invalidateExperimentalAction } from './action-experimental-invalidation.js';

/** EV clears protected content in finite quanta, retaining consumed identities and physical fees. */
export function clearCapabilityEvaluationContent(db: SqliteDatabase, evaluationId: string, reasonCode: string, limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('CAPABILITY_CLEANUP_QUANTUM_INVALID');
  let remaining = limit;
  const executionIds: string[] = [];
  const executions = db.all<{ execution_id: string }>(
    `SELECT execution_id FROM ac_executions
    WHERE purpose IN ('TRAIN','EVALUATE') AND (state != 'INVALIDATED' OR output_artifact_ref IS NOT NULL)
      AND (execution_id IN (SELECT execution_id FROM ev_capability_trial_results WHERE evaluation_id = ?)
        OR execution_id IN (SELECT execution_id FROM ev_learning_attempts WHERE evaluation_id = ?))
    ORDER BY execution_id LIMIT ?`,
    evaluationId,
    evaluationId,
    remaining,
  );
  for (const row of executions) {
    invalidateExperimentalAction(db, row.execution_id, reasonCode);
    executionIds.push(row.execution_id);
    remaining -= 1;
  }
  const pendingExecutions = db.get(
    `SELECT 1 FROM ac_executions WHERE purpose IN ('TRAIN','EVALUATE')
    AND (state != 'INVALIDATED' OR output_artifact_ref IS NOT NULL) AND (execution_id IN
      (SELECT execution_id FROM ev_capability_trial_results WHERE evaluation_id = ?) OR execution_id IN
      (SELECT execution_id FROM ev_learning_attempts WHERE evaluation_id = ?)) LIMIT 1`,
    evaluationId,
    evaluationId,
  );
  if (pendingExecutions !== undefined) return { done: false, executionIds, remaining };
  const clear = (table: string, where: string, assignment: string | null) => {
    if (remaining === 0) return false;
    const statement = assignment === null ? `DELETE FROM ${table}` : `UPDATE ${table} SET ${assignment}`;
    remaining -= db.run(`${statement} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${where} ORDER BY rowid LIMIT ?)`, evaluationId, remaining).changes;
    return db.get(`SELECT 1 FROM ${table} WHERE ${where} LIMIT 1`, evaluationId) === undefined;
  };
  if (
    !clear('ev_training_artifacts', 'learning_attempt_id IN (SELECT learning_attempt_id FROM ev_learning_attempts WHERE evaluation_id = ?)', null) ||
    !clear('ev_capability_trial_artifacts', 'trial_id IN (SELECT trial_id FROM ev_capability_trial_results WHERE evaluation_id = ?)', null) ||
    !clear(
      'ev_capability_trial_results',
      'evaluation_id = ? AND (temporary_method_json IS NOT NULL OR result_json IS NOT NULL OR score_json IS NOT NULL)',
      'temporary_method_json = NULL, result_json = NULL, score_json = NULL',
    ) ||
    !clear(
      'ev_capability_cases',
      "evaluation_id = ? AND content_state = 'AVAILABLE'",
      `input_json = NULL, input_refs_json = NULL, lineage_refs_json = NULL, cut_at_ms = NULL,
      oracle_json = NULL, label_ref_json = NULL, content_state = 'CLEARED'`,
    ) ||
    !clear('ev_capability_protocols', "evaluation_id = ? AND content_state = 'AVAILABLE'", "protocol_json = NULL, content_state = 'CLEARED'")
  )
    return { done: false, executionIds, remaining };
  db.run(
    `UPDATE ev_evaluations SET execution_binding_json = '{}' WHERE evaluation_id = ?
    AND target = 'LEARNING_METHOD_V1' AND state IN ('INVALIDATED','CANCELLED') AND execution_binding_json <> '{}'`,
    evaluationId,
  );
  return { done: true, executionIds, remaining };
}
