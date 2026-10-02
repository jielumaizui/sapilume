import type { SqliteDatabase } from './database.js';

/** Restoring an older epoch never revives protected trial contents or interrupted learning effects. */
export function discardRestoredCapabilityWork(db: SqliteDatabase, now: number): void {
  db.run(`UPDATE ar_capability_tool_requests SET state = 'INVALIDATED', reason_code = 'RESTORED_EPOCH_CHANGED',
    revision = revision + 1, claim_token = NULL, lease_until_ms = NULL WHERE state = 'WAITING_SOURCE'`);
  db.run(
    `UPDATE ev_model_attempts SET state = CASE WHEN state = 'SENT' THEN 'UNKNOWN' ELSE 'FAILED' END,
    settled_at_ms = coalesce(settled_at_ms, ?), error_code = 'RESTORED_EPOCH_CHANGED'
    WHERE (work_id IN (SELECT work_id FROM ev_work WHERE kind = 'CAPABILITY_BUILD') OR action_execution_id IS NOT NULL) AND state IN
      ('RESERVED','SENT')`,
    now,
  );
  db.run(`UPDATE ev_work SET state = 'FAILED', claim_token = NULL, lease_until_ms = NULL WHERE kind = 'CAPABILITY_BUILD' AND state IN ('PENDING','CLAIMED')`);
  db.run(
    `UPDATE ev_learning_attempts SET state = 'INVALIDATED', reason_code = 'RESTORED_EPOCH_CHANGED',
    revision = revision + 1, updated_at_ms = ? WHERE state IN ('BUILDING','TRAINING','PREVIEW_READY','INTERRUPTED_UNKNOWN')`,
    now,
  );
  db.run(
    `UPDATE ac_executions SET change_seq = (SELECT COALESCE(MAX(change_seq),0)+1 FROM ac_executions), output_artifact_ref = NULL WHERE
  purpose IN ('TRAIN','EVALUATE')`,
  );
  db.run(
    `UPDATE ac_execution_steps SET result_ref = NULL WHERE execution_id IN (SELECT execution_id FROM ac_executions WHERE purpose IN ('TRAIN','EVALUATE'))`,
  );
  db.run(`UPDATE ev_evaluations SET state = 'INVALIDATED',execution_binding_json = '{}',result_json = NULL,
    revision = revision+1,validity_generation = validity_generation+1 WHERE target = 'LEARNING_METHOD_V1'`);
  db.run(`UPDATE ev_work SET state = 'FAILED',claim_token = NULL,lease_until_ms = NULL
    WHERE evaluation_id IN (SELECT evaluation_id FROM ev_evaluations WHERE target = 'LEARNING_METHOD_V1')`);
  db.run('DELETE FROM ev_training_artifacts');
  db.run('UPDATE ev_training_permits SET input_json = NULL WHERE input_json IS NOT NULL');
  db.run('DELETE FROM ev_capability_trial_artifacts');
  db.run('UPDATE ev_capability_trial_results SET temporary_method_json = NULL, result_json = NULL, score_json = NULL');
  db.run(`UPDATE ev_capability_cases SET input_json = NULL, input_refs_json = NULL, lineage_refs_json = NULL,
    cut_at_ms = NULL, oracle_json = NULL, label_ref_json = NULL, content_state = 'CLEARED'`);
  db.run(`UPDATE ev_capability_protocols SET protocol_json = NULL, content_state = 'CLEARED'`);
}
