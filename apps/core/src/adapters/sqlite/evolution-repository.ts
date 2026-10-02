import { createHash } from 'node:crypto';
import { clearCapabilityEvaluationContent } from './capability-evaluation-content.js';
import type { EvolutionProgramme, EvolutionRepository } from '../../modules/evolution/evolution-persistence-contract.js';
import { SqliteEvolutionRepositoryRecovery } from './evolution-repository-recovery.js';

export class SqliteEvolutionRepository extends SqliteEvolutionRepositoryRecovery implements EvolutionRepository {
  requestCapabilityScan(userId: string, nowMs: number): void {
    if (!this.settings.read().canLearn) return;
    this.db.run(`UPDATE ev_programme SET next_due_at_ms = MIN(COALESCE(next_due_at_ms,?),?) WHERE user_id = ?`, nowMs, nowMs, userId);
  }
  invalidateCapabilityEpisodes(problemId: string, nowMs: number): void {
    const affected = `SELECT dependency.evaluation_id FROM ev_dependencies AS dependency
      JOIN cg_problem_episodes AS episode ON episode.episode_id = dependency.ref_id
      WHERE dependency.owner = 'CG' AND dependency.ref_kind = 'EPISODE' AND episode.problem_id = ?
        AND CAST(dependency.ref_generation AS INTEGER) <> episode.revision`;
    this.invalidateByQuery(affected, [problemId], 'CAPABILITY_EPISODE_CHANGED', nowMs);
  }

  invalidateDependencies(input: {
    readonly owner: 'SE' | 'AR' | 'CT' | 'DL' | 'UC';
    readonly refKind: 'SOURCE' | 'RUN' | 'PACK' | 'GRANT' | 'MODEL_PROFILE';
    readonly refId: string;
    readonly reasonCode: string;
    readonly nowMs: number;
  }): number {
    const affected = `SELECT dependency.evaluation_id FROM ev_dependencies AS dependency
      JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = dependency.evaluation_id
      WHERE dependency.owner = ? AND dependency.ref_kind = ? AND dependency.ref_id = ?
        AND NOT (evaluation.target = 'TASK_CAPABILITY_V1' AND evaluation.state = 'PASS'
          AND json_extract(evaluation.result_json,'$.state') = 'QUALIFIED'
          AND dependency.owner = 'DL' AND dependency.ref_kind = 'GRANT' AND ? = 'EVOLUTION_USE_REVOKED'
          AND EXISTS (SELECT 1 FROM dl_data_use_grants AS grant WHERE grant.permission_id = dependency.ref_id
            AND grant.use_kind = 'EVOLUTION_ANALYSIS'))`;
    return this.invalidateByQuery(affected, [input.owner, input.refKind, input.refId, input.reasonCode], input.reasonCode, input.nowMs);
  }

  expireBehaviorEvaluations(programmeId: string, nowMs: number): number {
    const affected = `SELECT evaluation_id FROM ev_evaluations
      WHERE programme_id = ? AND mode = 'OFFLINE' AND valid_until_ms <= ?
        AND state IN ('PROPOSING', 'QUEUED', 'RUNNING', 'AWAITING_JUDGMENT', 'PASS')`;
    return this.invalidateByQuery(affected, [programmeId, nowMs], 'EVALUATION_EXPIRED', nowMs);
  }

  invalidatePackRetention(nowMs: number): number {
    const affected = `SELECT DISTINCT dependency.evaluation_id FROM ev_dependencies AS dependency
      LEFT JOIN ct_context_selection_frames AS frame ON frame.pack_id = dependency.ref_id
      WHERE dependency.owner = 'CT' AND dependency.ref_kind = 'PACK'
        AND (frame.pack_id IS NULL OR CAST(dependency.ref_generation AS INTEGER) > frame.expires_at_ms)`;
    this.db.run(
      `UPDATE ev_evaluations SET valid_until_ms = MIN(valid_until_ms,
         COALESCE((SELECT MIN(frame.expires_at_ms) FROM ev_dependencies AS dependency
           JOIN ct_context_selection_frames AS frame ON frame.pack_id = dependency.ref_id
           WHERE dependency.evaluation_id = ev_evaluations.evaluation_id
             AND dependency.owner = 'CT' AND dependency.ref_kind = 'PACK'), valid_until_ms))
       WHERE evaluation_id IN (${affected})`,
    );
    return this.invalidateByQuery(affected, [], 'PACK_RETENTION_SHORTENED', nowMs);
  }

  invalidateCognitionWithdrawal(cognitionId: string, nowMs: number): number {
    const affected = `SELECT DISTINCT dependency.evaluation_id FROM ev_dependencies AS dependency
      JOIN ct_context_decisions AS decision ON decision.pack_id = dependency.ref_id
      WHERE dependency.owner = 'CT' AND dependency.ref_kind = 'PACK' AND decision.cognition_id = ?
      UNION SELECT DISTINCT dependency.evaluation_id FROM ev_dependencies AS dependency
      JOIN cg_explicit_commands AS command ON command.command_id = dependency.ref_id
      WHERE dependency.owner = 'CG' AND dependency.ref_kind = 'COMMAND' AND command.final_cognition_id = ?`;
    return this.invalidateByQuery(affected, [cognitionId, cognitionId], 'COGNITION_WITHDRAWN', nowMs);
  }

  private invalidateByQuery(affected: string, parameters: readonly (string | number)[], reasonCode: string, nowMs: number): number {
    const ids = this.db
      .all<{ evaluationId: string }>(`SELECT DISTINCT evaluation_id AS evaluationId FROM (${affected}) LIMIT 101`, ...parameters)
      .map((row) => row.evaluationId);
    if (ids.length > 100) throw new Error('EVOLUTION_INVALIDATION_SCOPE_EXCEEDED');
    if (ids.length === 0) return 0;
    const frozen = `SELECT evaluation_id FROM ev_evaluations WHERE evaluation_id IN (${ids.map(() => '?').join(', ')})`;
    if (reasonCode !== 'EVALUATION_EXPIRED') this.scrubGuidanceCandidates(frozen, ids);
    const expanded = this.withGuidanceDescendants(frozen);
    const changed = this.db.run(
      `UPDATE ev_evaluations SET state = 'INVALIDATED',
         validity_generation = validity_generation + 1,
         result_json = ?, revision = revision + 1, updated_at_ms = ?
       WHERE evaluation_id IN (${expanded}) AND state != 'INVALIDATED'`,
      JSON.stringify({ reasonCode }),
      nowMs,
      ...ids,
    ).changes;
    this.db.run(
      `UPDATE ev_policy_state SET state = 'SUSPENDED', reason_code = ?,
         revision = revision + 1, updated_at_ms = ?
       WHERE active_evaluation_id IN (${expanded}) AND state = 'ACTIVE'`,
      reasonCode,
      nowMs,
      ...ids,
    );
    this.db.run(
      `UPDATE ev_observations SET state = 'INVALIDATED', revision = revision + 1,
         result_json = ? WHERE kind IN ('SHADOW', 'ACTIVE') AND state = 'OBSERVING'
         AND evaluation_id IN (${expanded})`,
      JSON.stringify({ reasonCode }),
      ...ids,
    );
    this.db.run(
      `UPDATE ev_work SET state = 'CANCELLED', claim_token = NULL, lease_until_ms = NULL
       WHERE state IN ('PENDING', 'CLAIMED') AND evaluation_id IN (${expanded})`,
      ...ids,
    );
    return changed;
  }

  invalidateContextForPolicyChange(programmeId: string, reasonCode: 'QA_POLICY_CHANGED' | 'CONTEXT_CONFIGURATION_CHANGED', nowMs: number): number {
    const changed = this.db.run(
      `UPDATE ev_evaluations SET state = 'INVALIDATED', validity_generation = validity_generation + 1,
         result_json = ?, revision = revision + 1, updated_at_ms = ?
       WHERE programme_id = ? AND target = 'CONTEXT_SELECTION_V1'
         AND state IN ('PROPOSING', 'QUEUED', 'RUNNING', 'AWAITING_JUDGMENT', 'PASS')`,
      JSON.stringify({ reasonCode }),
      nowMs,
      programmeId,
    ).changes;
    if (changed === 0) return 0;
    this.db.run(
      `UPDATE ev_work SET state = 'CANCELLED', claim_token = NULL, lease_until_ms = NULL
       WHERE evaluation_id IN (SELECT evaluation_id FROM ev_evaluations
         WHERE programme_id = ? AND target = 'CONTEXT_SELECTION_V1')
         AND state IN ('PENDING', 'CLAIMED')`,
      programmeId,
    );
    this.db.run(
      `UPDATE ev_observations SET state = 'INVALIDATED', revision = revision + 1,
         result_json = ?
       WHERE state = 'OBSERVING' AND evaluation_id IN (SELECT evaluation_id FROM ev_evaluations
         WHERE programme_id = ? AND target = 'CONTEXT_SELECTION_V1')`,
      JSON.stringify({ reasonCode }),
      programmeId,
    );
    this.db.run(
      `UPDATE ev_policy_state SET state = 'SUSPENDED', reason_code = ?,
         revision = revision + 1, updated_at_ms = ?
       WHERE slot_kind = 'BEHAVIOR_POLICY' AND slot_id = 'default' AND programme_id = ? AND state = 'ACTIVE'`,
      reasonCode,
      nowMs,
      programmeId,
    );
    return changed;
  }

  createProgramme(userId: string, programmeId: string, nowMs: number): EvolutionProgramme {
    this.db.run(
      `INSERT INTO ev_programme (user_id, programme_id, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?)`,
      userId,
      programmeId,
      nowMs,
      nowMs,
    );
    this.db.run(
      `INSERT INTO ev_policy_state (programme_id, slot_kind, slot_id, updated_at_ms) VALUES (?, 'BEHAVIOR_POLICY', 'default', ?)`,
      programmeId,
      nowMs,
    );
    const created = this.findProgramme(userId);
    if (created === null) throw new Error('EVOLUTION_PROGRAMME_MISSING');
    return created;
  }

  configureProgramme(input: {
    programmeId: string;
    expectedRevision: number;
    canLearn: boolean;
    safetyCommandId: string | null;
    safetyFingerprint: string | null;
    nowMs: number;
  }): number {
    const result = this.db.run(
      `UPDATE ev_programme
       SET revision = revision + 1,
           command_generation = command_generation + 1,
           next_due_at_ms = CASE WHEN ? = 1 THEN ? ELSE NULL END,
           scan_claim_token = CASE WHEN ? = 1 THEN scan_claim_token ELSE NULL END,
           scan_lease_until_ms = CASE WHEN ? = 1 THEN scan_lease_until_ms ELSE NULL END,
           scan_failures = 0, scan_error_code = NULL,
           last_safety_command_id = COALESCE(?, last_safety_command_id),
           last_safety_fingerprint = COALESCE(?, last_safety_fingerprint),
           last_safety_result_revision = CASE WHEN ? IS NULL THEN last_safety_result_revision ELSE revision + 1 END,
           updated_at_ms = ?
       WHERE programme_id = ? AND revision = ?`,
      input.canLearn ? 1 : 0,
      input.nowMs,
      input.canLearn ? 1 : 0,
      input.canLearn ? 1 : 0,
      input.safetyCommandId,
      input.safetyFingerprint,
      input.safetyCommandId,
      input.nowMs,
      input.programmeId,
      input.expectedRevision,
    );
    if (result.changes !== 1) throw new Error('EVOLUTION_REVISION_CONFLICT');
    if (input.canLearn) {
      this.db.run(
        `UPDATE ev_work SET wait_reason = NULL, next_due_at_ms = ?
         WHERE (evaluation_id IN (SELECT evaluation_id FROM ev_evaluations WHERE programme_id = ?)
           OR learning_attempt_id IN (SELECT learning_attempt_id FROM ev_learning_attempts WHERE programme_id = ?))
           AND state = 'PENDING' AND wait_reason IS NOT NULL`,
        input.nowMs,
        input.programmeId,
        input.programmeId,
      );
      this.db.run(
        `UPDATE ac_executions SET due_at_ms = ?, failure_code = NULL
         WHERE purpose IN ('TRAIN','EVALUATE') AND state = 'RUNNING' AND claim_token IS NULL
           AND failure_code IN ('WAIT_NEXT_DAY','BUDGET_CONFIGURATION_REQUIRED')
           AND (execution_id IN (SELECT trial.execution_id FROM ev_capability_trial_results AS trial
             JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = trial.evaluation_id WHERE evaluation.programme_id = ?)
             OR execution_id IN (SELECT permit.execution_id FROM ev_training_permits AS permit
               JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = permit.learning_attempt_id WHERE learning.programme_id = ?))`,
        input.nowMs,
        input.programmeId,
        input.programmeId,
      );
    }
    return input.expectedRevision + 1;
  }

  safetyReceipt(programmeId: string, commandId: string): { fingerprint: string; revision: number } | null {
    const row = this.db.get<{ last_safety_fingerprint: string; last_safety_result_revision: number }>(
      `SELECT last_safety_fingerprint, last_safety_result_revision FROM ev_programme
       WHERE programme_id = ? AND last_safety_command_id = ?`,
      programmeId,
      commandId,
    );
    return row === undefined ? null : { fingerprint: row.last_safety_fingerprint, revision: row.last_safety_result_revision };
  }

  commandReceipt(commandId: string): { kind: string; fingerprint: string; programmeId: string; resultRef: string | null } | null {
    const row = this.db.get<{ kind: string; fingerprint: string; programme_id: string; result_ref: string | null }>(
      `SELECT kind, fingerprint, programme_id, result_ref FROM ev_command_receipts WHERE command_id = ?`,
      commandId,
    );
    return row === undefined
      ? null
      : {
          kind: row.kind,
          fingerprint: row.fingerprint,
          programmeId: row.programme_id,
          resultRef: row.result_ref,
        };
  }

  recordCommand(input: {
    commandId: string;
    programmeId: string;
    kind:
      | 'CONFIGURE'
      | 'ACTIVATE'
      | 'CAPABILITY_ACTIVATE'
      | 'SHADOW_START'
      | 'SHADOW_CANCEL'
      | 'REQUALIFY'
      | 'EVALUATION_CREATE'
      | 'DELIVERY_HOLDOUT'
      | 'EVALUATION_CANCEL'
      | 'POLICY_RESUME';
    fingerprint: string;
    resultRef: string;
    nowMs: number;
  }): void {
    const count = this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_command_receipts')?.count ?? 0;
    if (count >= 1_000) throw new Error('EVOLUTION_COMMAND_CAPACITY');
    this.db.run(
      `INSERT INTO ev_command_receipts
         (command_id, programme_id, kind, fingerprint, result_ref, command_generation, created_at_ms)
       VALUES (?, ?, ?, ?, ?,
         (SELECT command_generation FROM ev_programme WHERE programme_id = ?), ?)`,
      input.commandId,
      input.programmeId,
      input.kind,
      input.fingerprint,
      input.resultRef,
      input.programmeId,
      input.nowMs,
    );
  }

  rollbackSafetyReceipt(programmeId: string, commandId: string): { fingerprint: string; resultJson: string } | null {
    const row = this.db.get<{ last_safety_fingerprint: string; last_safety_result_json: string }>(
      `SELECT last_safety_fingerprint, last_safety_result_json FROM ev_policy_state
       WHERE slot_kind = 'BEHAVIOR_POLICY' AND slot_id = 'default' AND programme_id = ? AND last_safety_command_id = ?`,
      programmeId,
      commandId,
    );
    return row === undefined ? null : { fingerprint: row.last_safety_fingerprint, resultJson: row.last_safety_result_json };
  }

  recordRollbackSafetyReceipt(input: { programmeId: string; policyRevision: number; commandId: string; fingerprint: string; resultJson: string }): void {
    const changed = this.db.run(
      `UPDATE ev_policy_state SET last_safety_command_id = ?, last_safety_fingerprint = ?, last_safety_result_json = ?
       WHERE slot_kind = 'BEHAVIOR_POLICY' AND slot_id = 'default' AND programme_id = ? AND revision = ?`,
      input.commandId,
      input.fingerprint,
      input.resultJson,
      input.programmeId,
      input.policyRevision,
    );
    if (changed.changes !== 1) throw new Error('EVOLUTION_POLICY_CONFLICT');
  }

  countSignals(programmeId: string): number {
    return this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_signals WHERE programme_id = ?', programmeId)?.count ?? 0;
  }

  listContextSignals(programmeId: string): readonly {
    readonly sourceRef: string;
    readonly sourceVersion: string;
    readonly observedAtMs: number;
    readonly expiresAtMs: number;
  }[] {
    return this.db.all<{
      sourceRef: string;
      sourceVersion: string;
      observedAtMs: number;
      expiresAtMs: number;
    }>(
      `SELECT source_ref AS sourceRef, source_version AS sourceVersion,
              MIN(observed_at_ms) AS observedAtMs, MIN(expires_at_ms) AS expiresAtMs
       FROM ev_signals WHERE programme_id = ? AND kind IN ('MISSING_CONTEXT', 'IRRELEVANT_CONTEXT', 'TOO_LONG', 'TOO_SLOW')
       GROUP BY source_ref, source_version ORDER BY observedAtMs, sourceRef LIMIT 1000`,
      programmeId,
    );
  }

  listCognitionCorrectionSignals(programmeId: string, nowMs: number) {
    return this.db.all<{
      signalId: number;
      commandId: string;
      sourceId: string;
      sourceRevisionId: string;
      observedAtMs: number;
      expiresAtMs: number;
    }>(
      `SELECT signal_id AS signalId, source_ref AS commandId, source_id AS sourceId,
              source_version AS sourceRevisionId, observed_at_ms AS observedAtMs,
              expires_at_ms AS expiresAtMs
       FROM ev_signals WHERE programme_id = ? AND kind = 'COGNITION_CORRECTION'
         AND expires_at_ms > ? ORDER BY observed_at_ms DESC, signal_id DESC LIMIT 100`,
      programmeId,
      nowMs,
    );
  }

  cognitionGuidanceHistory(programmeId: string) {
    const latest = this.db.get<{ evaluation_id: string }>(
      `SELECT evaluation_id FROM ev_evaluations WHERE programme_id = ? AND mode = 'OFFLINE'
         AND target = 'COGNITION_GUIDANCE_V1' ORDER BY created_at_ms DESC, evaluation_id DESC LIMIT 1`,
      programmeId,
    );
    const rows = this.db.all<{ evaluation_id: string; command_id: string; split: string }>(
      `SELECT evaluation.evaluation_id, json_extract(unit.refs_json, '$.commandId') AS command_id, unit.split
       FROM ev_evaluation_units AS unit
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = unit.evaluation_id
       WHERE evaluation.programme_id = ? AND evaluation.mode = 'OFFLINE'
         AND evaluation.target = 'COGNITION_GUIDANCE_V1'
       ORDER BY evaluation.created_at_ms DESC, evaluation.evaluation_id DESC, unit.ordinal`,
      programmeId,
    );
    return {
      latestCommandIds: latest === undefined ? [] : rows.filter((row) => row.evaluation_id === latest.evaluation_id).map((row) => row.command_id),
      verificationCommandIds: rows.filter((row) => row.split === 'VERIFICATION').map((row) => row.command_id),
    };
  }

  countSignalsForFeedback(programmeId: string, feedbackId: string): number {
    return (
      this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_signals WHERE programme_id = ? AND feedback_id = ?', programmeId, feedbackId)?.count ?? 0
    );
  }

  deleteExpiredSignals(programmeId: string, nowMs: number, limit: number): number {
    return this.db.run(
      `DELETE FROM ev_signals WHERE signal_id IN (
         SELECT signal_id FROM ev_signals WHERE programme_id = ? AND expires_at_ms <= ?
         ORDER BY expires_at_ms, signal_id LIMIT ?
       )`,
      programmeId,
      nowMs,
      limit,
    ).changes;
  }

  clearSignals(programmeId: string): void {
    this.db.run('DELETE FROM ev_signals WHERE programme_id = ?', programmeId);
  }

  resetScanForGrant(programmeId: string, grantDigest: string): void {
    this.db.run(
      `UPDATE ev_programme SET scan_se_seq = 0, scan_grant_digest = ?, capability_problem_seq = 0, capability_problem_id = '',
      capability_action_seq = 0, capability_action_id = '' WHERE programme_id = ?`,
      grantDigest,
      programmeId,
    );
  }

  deleteSignalsForFeedback(programmeId: string, feedbackId: string): number {
    return this.db.run('DELETE FROM ev_signals WHERE programme_id = ? AND feedback_id = ?', programmeId, feedbackId).changes;
  }

  deleteSourceSignals(sourceId: string, limit: number): boolean {
    const gaps = this.db.all<{ gap_id: string; user_id: string }>(
      `SELECT gap.gap_id,programme.user_id FROM ev_capability_gap_sources AS dependency
      JOIN ev_capability_gaps AS gap ON gap.gap_id = dependency.gap_id
      JOIN ev_programme AS programme ON programme.programme_id = gap.programme_id
      WHERE gap.state <> 'INVALIDATED' AND dependency.source_hash = ? ORDER BY gap.gap_id LIMIT ?`,
      createHash('sha256').update(sourceId).digest('hex'),
      limit,
    );
    for (const row of gaps) {
      const gap = this.capabilityGap(row.user_id, row.gap_id);
      if (gap !== null)
        this.saveCapabilityGap({ ...gap, revision: gap.revision + 1, state: 'INVALIDATED', nextStep: 'HOLD', updatedAtMs: Date.now() }, gap.revision);
    }
    if (gaps.length === limit) return false;
    if (!this.clearDependentEvaluations('SE', 'SOURCE', sourceId, limit)) return false;
    this.db.run(
      `UPDATE ev_observations SET nudge_state = 'INCONCLUSIVE', nudge_result_json = '{"reasonCode":"NUDGE_FEEDBACK_DELETED"}',
         state = CASE WHEN (SELECT target FROM ev_evaluations WHERE evaluation_id = ev_observations.evaluation_id)
                           = 'IMPROVEMENT_NUDGE_V1' THEN 'INCONCLUSIVE' ELSE state END,
         revision = revision + 1
       WHERE nudge_state = 'HELPFUL' AND evaluation_id IN (
         SELECT presentation.policy_evaluation_id FROM ev_nudge_presentations AS presentation
         JOIN se_source_revisions AS revision ON revision.source_revision_id = presentation.feedback_ref
         WHERE revision.source_id = ?
       )`,
      sourceId,
    );
    const clearedNudgeFeedback = this.db.run(
      `UPDATE ev_nudge_presentations SET feedback_ref = NULL WHERE presentation_id IN (
         SELECT presentation.presentation_id FROM ev_nudge_presentations AS presentation
         JOIN se_source_revisions AS revision ON revision.source_revision_id = presentation.feedback_ref
         WHERE revision.source_id = ? ORDER BY presentation.presentation_id LIMIT ?
       )`,
      sourceId,
      limit,
    ).changes;
    this.db.run(
      `DELETE FROM ev_signals WHERE signal_id IN (
         SELECT signal_id FROM ev_signals WHERE source_id = ? ORDER BY signal_id LIMIT ?
       )`,
      sourceId,
      limit - clearedNudgeFeedback,
    );
    const remainingFeedback =
      this.db.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM ev_nudge_presentations AS presentation
       JOIN se_source_revisions AS revision ON revision.source_revision_id = presentation.feedback_ref
       WHERE revision.source_id = ?`,
        sourceId,
      )?.count ?? 0;
    return remainingFeedback === 0 && this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_signals WHERE source_id = ?', sourceId)?.count === 0;
  }

  deleteRunSignals(runId: string, limit: number): boolean {
    if (!this.clearDependentEvaluations('AR', 'RUN', runId, limit)) return false;
    this.db.run(
      `DELETE FROM ev_signals WHERE signal_id IN (
         SELECT signal.signal_id FROM ev_signals AS signal
         JOIN ar_run_fact_links AS link ON link.command_id = signal.source_ref
         WHERE link.kind = 'USER_FEEDBACK' AND link.run_id = ?
         ORDER BY signal.signal_id LIMIT ?
       )`,
      runId,
      limit,
    );
    return (
      this.db.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM ev_signals AS signal
       JOIN ar_run_fact_links AS link ON link.command_id = signal.source_ref
       WHERE link.kind = 'USER_FEEDBACK' AND link.run_id = ?`,
        runId,
      )?.count === 0
    );
  }

  private clearDependentEvaluations(owner: 'SE' | 'AR', refKind: 'SOURCE' | 'RUN', refId: string, limit: number): boolean {
    const affected = `SELECT evaluation_id FROM ev_dependencies
      WHERE owner = ? AND ref_kind = ? AND ref_id = ?`;
    this.scrubGuidanceCandidates(affected, [owner, refKind, refId]);
    const expanded = this.withGuidanceDescendants(affected);
    this.db.run(
      `UPDATE ev_evaluations SET state = 'INVALIDATED',
         validity_generation = validity_generation + 1,
         result_json = '{"reasonCode":"DEPENDENCY_DELETED"}',
         revision = revision + 1, updated_at_ms = ?
       WHERE evaluation_id IN (${expanded}) AND state != 'INVALIDATED'`,
      Date.now(),
      owner,
      refKind,
      refId,
    );
    this.db.run(
      `UPDATE ev_policy_state SET state = 'SUSPENDED', reason_code = 'DEPENDENCY_DELETED',
         revision = revision + 1, updated_at_ms = ?
       WHERE active_evaluation_id IN (${expanded}) AND state = 'ACTIVE'`,
      Date.now(),
      owner,
      refKind,
      refId,
    );
    this.db.run(
      `UPDATE ev_observations SET state = 'INVALIDATED', revision = revision + 1,
         result_json = '{"reasonCode":"DEPENDENCY_DELETED"}'
       WHERE evaluation_id IN (${expanded}) AND state = 'OBSERVING'`,
      owner,
      refKind,
      refId,
    );
    this.db.run(
      `UPDATE ev_work SET state = 'CANCELLED', claim_token = NULL, lease_until_ms = NULL
       WHERE evaluation_id IN (${expanded}) AND state IN ('PENDING', 'CLAIMED')`,
      owner,
      refKind,
      refId,
    );
    const capability = this.db.get<{ evaluation_id: string }>(
      `SELECT evaluation_id FROM ev_capability_protocols
      WHERE evaluation_id IN (${affected}) AND content_state = 'AVAILABLE' ORDER BY evaluation_id LIMIT 1`,
      owner,
      refKind,
      refId,
    );
    if (capability !== undefined) {
      this.db.run(
        `UPDATE ev_capability_bodies SET manifest_json = NULL, content_state = 'CLEARED'
        WHERE content_state = 'AVAILABLE'
          AND candidate_id IN (SELECT candidate_id FROM ev_evaluations WHERE evaluation_id = ?)`,
        capability.evaluation_id,
      );
      this.db.run(
        `UPDATE ev_learning_attempts SET state = 'INVALIDATED', reason_code = 'DEPENDENCY_DELETED', explanation = NULL,
        revision = revision + 1, updated_at_ms = ? WHERE evaluation_id = ? AND state != 'INVALIDATED'`,
        Date.now(),
        capability.evaluation_id,
      );
      const cleanup = clearCapabilityEvaluationContent(this.db, capability.evaluation_id, 'DEPENDENCY_DELETED', limit);
      if (!cleanup.done) return false;
    }
    const emptyRefs = JSON.stringify({ feedbackRefs: [], runIds: [] });
    const scrubbed = this.db.run(
      `UPDATE ev_evaluation_units
       SET refs_json = ?, baseline_result_json = NULL, candidate_result_json = NULL,
           blind_left_arm = NULL, judgment_ref = NULL, judgment_kind = NULL,
           invalidation_reason = 'DEPENDENCY_DELETED'
       WHERE (evaluation_id, ordinal) IN (
         SELECT evaluation_id, ordinal FROM ev_evaluation_units
         WHERE evaluation_id IN (${affected})
           AND (refs_json != ? OR baseline_result_json IS NOT NULL OR candidate_result_json IS NOT NULL
             OR judgment_ref IS NOT NULL)
         ORDER BY evaluation_id, ordinal LIMIT ?
       )`,
      emptyRefs,
      owner,
      refKind,
      refId,
      emptyRefs,
      limit,
    ).changes;
    const remaining =
      this.db.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM ev_evaluation_units
       WHERE evaluation_id IN (${affected})
         AND (refs_json != ? OR baseline_result_json IS NOT NULL OR candidate_result_json IS NOT NULL
           OR judgment_ref IS NOT NULL)`,
        owner,
        refKind,
        refId,
        emptyRefs,
      )?.count ?? 0;
    if (remaining > 0) return false;
    let budget = limit - scrubbed;
    if (budget === 0) return false;
    const removedOtherRefs = this.db.run(
      `DELETE FROM ev_dependencies WHERE rowid IN (
         SELECT rowid FROM ev_dependencies WHERE evaluation_id IN (${affected})
           AND NOT (owner = ? AND ref_kind = ? AND ref_id = ?)
         ORDER BY evaluation_id, owner, ref_kind, ref_id LIMIT ?)`,
      owner,
      refKind,
      refId,
      owner,
      refKind,
      refId,
      budget,
    ).changes;
    budget -= removedOtherRefs;
    if (budget === 0) return false;
    const otherRefsRemain = this.db.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM ev_dependencies WHERE evaluation_id IN (${affected})
         AND NOT (owner = ? AND ref_kind = ? AND ref_id = ?)`,
      owner,
      refKind,
      refId,
      owner,
      refKind,
      refId,
    )?.count;
    if (otherRefsRemain !== 0) return false;
    this.db.run(
      `DELETE FROM ev_dependencies WHERE rowid IN (
         SELECT rowid FROM ev_dependencies WHERE owner = ? AND ref_kind = ? AND ref_id = ?
         ORDER BY evaluation_id LIMIT ?)`,
      owner,
      refKind,
      refId,
      budget,
    );
    return (
      this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_dependencies WHERE owner = ? AND ref_kind = ? AND ref_id = ?', owner, refKind, refId)
        ?.count === 0
    );
  }

  private scrubGuidanceCandidates(affected: string, parameters: readonly (string | number)[]): void {
    const descendants = this.guidanceDescendants(affected);
    this.db.run(
      `UPDATE ev_candidates SET bundle_json = json_set(bundle_json, '$.cognition.guidanceText', '')
       WHERE candidate_id IN (${descendants})
         AND json_extract(bundle_json, '$.cognition.guidanceText') != ''`,
      ...parameters,
    );
    this.db.run(
      `UPDATE ev_evaluations SET activation_precondition_json = json_set(
         activation_precondition_json, '$.bundle.cognition.guidanceText', '')
       WHERE baseline_candidate_id IN (${descendants})
         AND json_type(activation_precondition_json, '$.bundle.cognition.guidanceText') IS NOT NULL`,
      ...parameters,
    );
  }

  private guidanceDescendants(affected: string): string {
    return `WITH RECURSIVE direct(evaluation_id) AS (${affected}), inherited(candidate_id) AS (
      SELECT candidate_id FROM ev_candidates
      WHERE target = 'COGNITION_GUIDANCE_V1' AND training_evaluation_id IN (SELECT evaluation_id FROM direct)
      UNION ALL
      SELECT child.candidate_id FROM ev_candidates AS child JOIN inherited AS parent ON child.parent_candidate_id = parent.candidate_id
      WHERE child.target != 'COGNITION_GUIDANCE_V1'
    ) SELECT candidate_id FROM inherited`;
  }

  private withGuidanceDescendants(affected: string): string {
    return `WITH RECURSIVE direct(evaluation_id) AS (${affected}), inherited(candidate_id) AS (
      SELECT candidate_id FROM ev_candidates
      WHERE target = 'COGNITION_GUIDANCE_V1' AND training_evaluation_id IN (SELECT evaluation_id FROM direct)
      UNION ALL
      SELECT child.candidate_id FROM ev_candidates AS child JOIN inherited AS parent ON child.parent_candidate_id = parent.candidate_id
      WHERE child.target != 'COGNITION_GUIDANCE_V1'
    ) SELECT evaluation_id FROM direct UNION
      SELECT evaluation_id FROM ev_evaluations
      WHERE candidate_id IN (SELECT candidate_id FROM inherited)
         OR baseline_candidate_id IN (SELECT candidate_id FROM inherited)
         OR json_extract(execution_binding_json, '$.contextQaEvaluationId') IN (SELECT evaluation_id FROM direct)`;
  }

  insertSignal(input: {
    programmeId: string;
    sourceId: string;
    sourceRef: string;
    sourceVersion: string;
    kind: 'MISSING_CONTEXT' | 'IRRELEVANT_CONTEXT' | 'TOO_LONG' | 'TOO_SLOW' | 'COGNITION_CORRECTION';
    feedbackId: string;
    observedAtMs: number;
    receivedAtMs: number;
    expiresAtMs: number;
  }): boolean {
    return (
      this.db.run(
        `INSERT OR IGNORE INTO ev_signals (
         programme_id, source_owner, source_id, source_ref, source_version, kind,
         feedback_id, observed_at_ms, received_at_ms, expires_at_ms
       ) VALUES (?, 'SE', ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.programmeId,
        input.sourceId,
        input.sourceRef,
        input.sourceVersion,
        input.kind,
        input.feedbackId,
        input.observedAtMs,
        input.receivedAtMs,
        input.expiresAtMs,
      ).changes === 1
    );
  }

  advanceScan(programmeId: string, acceptedSeq: number, nowMs: number): void {
    this.db.run('UPDATE ev_programme SET scan_se_seq = ?, updated_at_ms = ? WHERE programme_id = ?', acceptedSeq, nowMs, programmeId);
  }

  setScanError(programmeId: string, errorCode: string | null): void {
    this.db.run(
      `UPDATE ev_programme SET scan_error_code = ? WHERE programme_id = ?
       AND (? IS NOT NULL OR scan_error_code = 'EVOLUTION_EVALUATION_CAPACITY')`,
      errorCode,
      programmeId,
      errorCode,
    );
  }

  recoverExpiredScanClaim(nowMs: number): number {
    const canLearn = this.settings.read().canLearn;
    return this.db.run(
      `UPDATE ev_programme SET scan_claim_token = NULL, scan_lease_until_ms = NULL,
           scan_failures = MIN(scan_failures + 1, 3), scan_error_code = 'SCAN_LEASE_EXPIRED',
           next_due_at_ms = CASE WHEN scan_failures >= 2 OR ? = 0 THEN NULL ELSE ? END
       WHERE scan_claim_token IS NOT NULL AND scan_lease_until_ms <= ?`,
      canLearn ? 1 : 0,
      nowMs + 60_000,
      nowMs,
    ).changes;
  }

  claimDueScan(nowMs: number, claimToken: string, leaseUntilMs: number): { readonly programmeId: string } | null {
    if (!this.settings.read().canLearn) return null;
    return this.db.transaction(() => {
      const due = this.db.get<{ programme_id: string }>(
        `SELECT programme_id FROM ev_programme WHERE next_due_at_ms <= ?
           AND scan_claim_token IS NULL ORDER BY next_due_at_ms, programme_id LIMIT 1`,
        nowMs,
      );
      if (due === undefined) return null;
      const result = this.db.run(
        `UPDATE ev_programme SET scan_claim_token = ?, scan_lease_until_ms = ?
         WHERE programme_id = ? AND next_due_at_ms <= ? AND scan_claim_token IS NULL`,
        claimToken,
        leaseUntilMs,
        due.programme_id,
        nowMs,
      );
      return result.changes === 1 ? { programmeId: due.programme_id } : null;
    });
  }

  renewScanClaim(programmeId: string, claimToken: string, leaseUntilMs: number): boolean {
    return (
      this.db.run(
        `UPDATE ev_programme SET scan_lease_until_ms = ?
       WHERE programme_id = ? AND scan_claim_token = ? AND scan_lease_until_ms > ?`,
        leaseUntilMs,
        programmeId,
        claimToken,
        Date.now(),
      ).changes === 1
    );
  }

  scanClaimCurrent(programmeId: string, claimToken: string, nowMs: number): boolean {
    if (!this.settings.read().canLearn) return false;
    return (
      this.db.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM ev_programme
       WHERE programme_id = ? AND scan_claim_token = ? AND scan_lease_until_ms > ?`,
        programmeId,
        claimToken,
        nowMs,
      )?.count === 1
    );
  }

  settleScanClaim(programmeId: string, claimToken: string, nextDueAtMs: number | null): boolean {
    const canLearn = this.settings.read().canLearn;
    return (
      this.db.run(
        `UPDATE ev_programme SET next_due_at_ms = CASE WHEN ? = 1 THEN ? ELSE NULL END,
           scan_claim_token = NULL, scan_lease_until_ms = NULL,
           scan_failures = 0,
           scan_error_code = CASE WHEN scan_error_code = 'EVOLUTION_EVALUATION_CAPACITY'
             THEN scan_error_code ELSE NULL END
       WHERE programme_id = ? AND scan_claim_token = ?`,
        canLearn ? 1 : 0,
        nextDueAtMs,
        programmeId,
        claimToken,
      ).changes === 1
    );
  }

  failScanClaim(programmeId: string, claimToken: string, nowMs: number, errorCode: string): void {
    const canLearn = this.settings.read().canLearn;
    this.db.run(
      `UPDATE ev_programme SET scan_claim_token = NULL, scan_lease_until_ms = NULL,
           scan_failures = MIN(scan_failures + 1, 3), scan_error_code = ?,
           next_due_at_ms = CASE WHEN scan_failures >= 2 OR ? = 0 THEN NULL ELSE ? END
       WHERE programme_id = ? AND scan_claim_token = ?`,
      errorCode.slice(0, 128),
      canLearn ? 1 : 0,
      nowMs + 60_000,
      programmeId,
      claimToken,
    );
  }
}
