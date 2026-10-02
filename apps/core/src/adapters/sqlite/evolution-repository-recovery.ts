import { SqliteEvolutionRepositoryLearningMethod } from './evolution-repository-learning-method.js';

export class SqliteEvolutionRepositoryRecovery extends SqliteEvolutionRepositoryLearningMethod {
  retireForRestore(nowMs: number): void {
    const deletedLearning = `SELECT DISTINCT learning.learning_attempt_id FROM ev_learning_attempts AS learning WHERE
      EXISTS (SELECT 1 FROM ev_learning_source_refs AS dependency LEFT JOIN se_sources AS source ON source.source_id = dependency.source_id
        WHERE dependency.learning_attempt_id = learning.learning_attempt_id AND (source.source_id IS NULL OR source.lifecycle_state <> 'ACTIVE')) OR
      EXISTS (SELECT 1 FROM ev_dependencies AS dependency LEFT JOIN se_sources AS source ON source.source_id = dependency.ref_id
        WHERE dependency.evaluation_id = learning.evaluation_id AND dependency.owner = 'SE' AND dependency.ref_kind = 'SOURCE'
          AND (source.source_id IS NULL OR source.lifecycle_state <> 'ACTIVE'))`;
    this.db.run(`UPDATE ev_capability_bodies SET manifest_json = NULL, content_state = 'CLEARED'
      WHERE content_state = 'AVAILABLE' AND candidate_id IN (
        SELECT candidate_id FROM ev_learning_attempts WHERE learning_attempt_id IN (${deletedLearning}))`);
    this.db.run(`UPDATE ev_learning_attempts SET explanation = NULL, lineage_refs_json = '[]'
      WHERE learning_attempt_id IN (${deletedLearning})`);
    this.db.run(`DELETE FROM ev_learning_source_refs WHERE learning_attempt_id IN (${deletedLearning})`);
    const configuration = this.settings.read();
    if (configuration.mode !== 'ARRANGE_ONLY' || configuration.remoteAttemptBudget !== 0)
      this.settings.configure({ mode: 'ARRANGE_ONLY', remoteAttemptBudget: 0 });
    this.db.run(
      `UPDATE ev_programme SET scan_se_seq = 0, scan_ar_seq = 0, scan_ct_seq = 0,
         capability_problem_seq = 0, capability_problem_id = '', capability_action_seq = 0, capability_action_id = '',
         scan_grant_digest = '', command_generation = command_generation + 1,
         last_analysis_day = NULL, last_analysis_unit_count = 0,
         budget_day = NULL, budget_attempts = 0, next_due_at_ms = NULL,
         scan_claim_token = NULL, scan_lease_until_ms = NULL,
         scan_failures = 0, scan_error_code = NULL,
         last_safety_command_id = NULL, last_safety_fingerprint = NULL,
         last_safety_result_revision = NULL, updated_at_ms = ?`,
      nowMs,
    );
    this.db.run('DELETE FROM ev_signals');
    this.db.run('DELETE FROM ev_command_receipts');
    this.db.run(
      `UPDATE ev_evaluations SET state = 'INVALIDATED', validity_generation = validity_generation + 1,
         revision = revision + 1, result_json = '{"reasonCode":"RESTORED_EPOCH_CHANGED"}', updated_at_ms = ?
       WHERE state != 'INVALIDATED'`,
      nowMs,
    );
    this.db.run(
      `UPDATE ev_evaluation_units SET baseline_result_json = NULL, candidate_result_json = NULL,
         invalidation_reason = COALESCE(invalidation_reason, 'RESTORED_EPOCH_CHANGED')`,
    );
    this.db.run(`UPDATE ev_work SET state = 'CANCELLED', claim_token = NULL, lease_until_ms = NULL WHERE state IN ('PENDING', 'CLAIMED')`);
    this.db.run(
      `UPDATE ev_model_attempts SET state = 'UNKNOWN', error_code = 'RESTORED_EPOCH_CHANGED',
         settled_at_ms = ? WHERE state IN ('RESERVED', 'SENT')`,
      nowMs,
    );
    this.db.run(
      `UPDATE ev_observations SET state = 'INVALIDATED', revision = revision + 1,
         result_json = '{"reasonCode":"RESTORED_EPOCH_CHANGED"}',
         nudge_state = CASE WHEN nudge_state = 'OBSERVING' THEN 'INVALIDATED' ELSE nudge_state END,
         nudge_result_json = CASE WHEN nudge_state = 'OBSERVING' THEN '{"reasonCode":"RESTORED_EPOCH_CHANGED"}' ELSE nudge_result_json END
       WHERE state = 'OBSERVING' OR nudge_state = 'OBSERVING'`,
    );
    this.db.run(
      `UPDATE ev_policy_state SET state = 'BASELINE', revision = revision + 1,
         active_candidate_id = NULL, active_evaluation_id = NULL, active_approval_id = NULL, active_authorization_id = NULL,
         previous_candidate_id = NULL, previous_evaluation_id = NULL, previous_approval_id = NULL, previous_authorization_id = NULL,
         owner_commit_refs_json = '{}', reason_code = 'RESTORED_EPOCH_CHANGED',
         last_safety_command_id = NULL, last_safety_fingerprint = NULL, last_safety_result_json = NULL,
         updated_at_ms = ?`,
      nowMs,
    );
    this.db.run(
      `UPDATE ev_nudge_presentations SET feedback_ref = NULL WHERE feedback_ref IN (
         SELECT revision.source_revision_id FROM se_source_revisions AS revision
         JOIN se_sources AS source ON source.source_id = revision.source_id
         WHERE source.lifecycle_state != 'ACTIVE')`,
    );
  }
}
