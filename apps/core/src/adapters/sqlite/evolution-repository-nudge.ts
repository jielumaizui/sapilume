import type { EvolutionDependency } from '../../modules/evolution/evolution-persistence-contract.js';
import { BASELINE_BEHAVIOR_BUNDLE, behaviorPolicyDigest, type BehaviorPolicyBundle } from '../../modules/evolution/behavior-policy.js';
import type { NudgeMode } from '../../modules/evolution/evolution-nudge.js';
import { SqliteEvolutionRepositoryRetry } from './evolution-repository-retry.js';
import { EvolutionCapacityExceeded } from '../../modules/evolution/evolution-persistence-contract.js';

export class SqliteEvolutionRepositoryNudge extends SqliteEvolutionRepositoryRetry {
  eligibleNudge(programmeId: string, nowMs: number, mode: NudgeMode) {
    const count = this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_nudge_presentations WHERE programme_id = ?', programmeId)?.count ?? 0;
    if (count >= 1_000) return null;
    const last = this.db.get<{ presented_at_ms: number }>(
      `SELECT presented_at_ms FROM ev_nudge_presentations WHERE programme_id = ?
       ORDER BY presented_at_ms DESC LIMIT 1`,
      programmeId,
    );
    if (last !== undefined && last.presented_at_ms + (mode === 'QUIET' ? 14 : 7) * 86_400_000 > nowMs) return null;
    const candidate = this.db.get<{ candidateId: string; evaluationId: string; promptRevision: number; createdAtMs: number }>(
      `SELECT candidate.candidate_id AS candidateId, evaluation.evaluation_id AS evaluationId,
              evaluation.revision AS promptRevision, evaluation.created_at_ms AS createdAtMs
       FROM ev_evaluations AS evaluation
       JOIN ev_candidates AS candidate ON candidate.candidate_id = evaluation.candidate_id
       JOIN sl_schema_metadata AS schema ON schema.metadata_id = 1
       WHERE evaluation.programme_id = ? AND evaluation.mode = 'OFFLINE'
         AND evaluation.state IN ('AWAITING_JUDGMENT', 'PASS')
         AND evaluation.valid_until_ms > ? AND evaluation.restore_epoch = schema.restore_epoch
         AND NOT EXISTS (SELECT 1 FROM ev_nudge_presentations AS presentation
           WHERE presentation.candidate_id = candidate.candidate_id AND presentation.prompt_revision = evaluation.revision)
         AND NOT EXISTS (SELECT 1 FROM ev_policy_state AS policy
           WHERE policy.programme_id = evaluation.programme_id AND policy.active_candidate_id = candidate.candidate_id)
       ORDER BY evaluation.created_at_ms DESC, evaluation.evaluation_id DESC LIMIT 1`,
      programmeId,
      nowMs,
    );
    if (candidate === undefined) return null;
    const { createdAtMs, ...identity } = candidate;
    return {
      ...identity,
      mode,
      eligibleAtMs: Math.max(createdAtMs, last === undefined ? createdAtMs : last.presented_at_ms + (mode === 'QUIET' ? 14 : 7) * 86_400_000),
    };
  }

  nudgeFeedbackFacts(programmeId: string, nowMs: number) {
    return this.db.all<{
      presentationId: string;
      presentedAtMs: number;
      mode: NudgeMode;
      policyEvaluationId: string | null;
      sourceId: string;
      sourceRevisionId: string;
      feedbackRef: string;
    }>(
      `SELECT presentation.presentation_id AS presentationId, presentation.presented_at_ms AS presentedAtMs,
              presentation.mode, presentation.policy_evaluation_id AS policyEvaluationId,
              revision.source_id AS sourceId, revision.source_revision_id AS sourceRevisionId,
              presentation.feedback_ref AS feedbackRef
       FROM ev_nudge_presentations AS presentation
       JOIN se_source_revisions AS revision ON revision.source_revision_id = presentation.feedback_ref
       JOIN se_sources AS source ON source.source_id = revision.source_id AND source.lifecycle_state = 'ACTIVE'
       WHERE presentation.programme_id = ? AND presentation.presented_at_ms <= ?
         AND presentation.presented_at_ms + 30 * 86400000 > ?
       ORDER BY presentation.presented_at_ms, presentation.presentation_id LIMIT 100`,
      programmeId,
      nowMs,
      nowMs,
    );
  }

  priorNudgeEvaluationPresentationIds(programmeId: string): readonly string[] {
    return this.db
      .all<{ unitId: string }>(
        `SELECT DISTINCT unit.unit_id AS unitId FROM ev_evaluation_units AS unit
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = unit.evaluation_id
       WHERE evaluation.programme_id = ? AND json_extract(unit.refs_json, '$.consumer') = 'NUDGE'`,
        programmeId,
      )
      .map((row) => row.unitId);
  }

  nudgeTrainingFacts(candidateId: string) {
    return this.db.all<{ presentationId: string; sourceId: string; sourceRevisionId: string; feedbackRef: string }>(
      `WITH RECURSIVE lineage(candidate_id, parent_candidate_id, target, training_evaluation_id, depth) AS (
         SELECT candidate_id, parent_candidate_id, target, training_evaluation_id, 0 FROM ev_candidates WHERE candidate_id = ?
         UNION ALL SELECT parent.candidate_id, parent.parent_candidate_id, parent.target, parent.training_evaluation_id, lineage.depth + 1
         FROM ev_candidates AS parent JOIN lineage ON parent.candidate_id = lineage.parent_candidate_id WHERE lineage.depth < 100
       )
       SELECT presentation.presentation_id AS presentationId, revision.source_id AS sourceId,
              revision.source_revision_id AS sourceRevisionId, json_extract(unit.refs_json, '$.feedbackRef') AS feedbackRef
       FROM ev_evaluation_units AS unit
       JOIN ev_nudge_presentations AS presentation ON presentation.presentation_id = unit.unit_id
       JOIN se_source_revisions AS revision ON revision.source_revision_id = json_extract(unit.refs_json, '$.feedbackRef')
       WHERE unit.evaluation_id = (SELECT training_evaluation_id FROM lineage WHERE target = 'IMPROVEMENT_NUDGE_V1' ORDER BY depth LIMIT 1)
         AND unit.split = 'TRAINING' ORDER BY unit.ordinal LIMIT 2`,
      candidateId,
    );
  }

  freezeNudgeEvaluation(input: {
    readonly programmeId: string;
    readonly evaluationId: string;
    readonly candidateId: string;
    readonly parentCandidateId: string | null;
    readonly baselineEvaluationId: string | null;
    readonly contextQaEvaluationId: string | null;
    readonly baselinePolicyRevision: number;
    readonly bundle: BehaviorPolicyBundle;
    readonly nowMs: number;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
    readonly units: readonly {
      readonly presentationId: string;
      readonly groupId: string;
      readonly split: 'TRAINING' | 'VERIFICATION';
      readonly feedbackRef: string;
    }[];
    readonly dependencies: readonly EvolutionDependency[];
  }): void {
    if (input.units.length !== 3 || input.dependencies.length > 1000) throw new EvolutionCapacityExceeded('EVOLUTION_EVALUATION_CAPACITY');
    this.reserveEvaluationSlot();
    const digest = behaviorPolicyDigest(input.bundle);
    this.db.run(
      `INSERT INTO ev_candidates (
         candidate_id, programme_id, parent_candidate_id, target, bundle_json, payload_digest,
         training_evaluation_id, prediction_json, rationale_code, binding_json, producer_version,
         created_at_ms, proposal_expires_at_ms
       ) VALUES (?, ?, ?, 'IMPROVEMENT_NUDGE_V1', ?, ?, ?, ?, 'EXPLICIT_NUDGE_FEEDBACK', '{}', 'NUDGE_V1', ?, ?)`,
      input.candidateId,
      input.programmeId,
      input.parentCandidateId,
      JSON.stringify(input.bundle),
      digest,
      input.evaluationId,
      JSON.stringify({ state: 'NOT_ESTIMATED' }),
      input.nowMs,
      input.validUntilMs,
    );
    this.db.run(
      `INSERT INTO ev_evaluations (
         evaluation_id, programme_id, mode, intent, target, candidate_id, baseline_candidate_id,
         state, result_json, metric_version, valid_until_ms, restore_epoch, activation_precondition_json,
         execution_binding_json, input_validity_json, created_at_ms, updated_at_ms
       ) VALUES (?, ?, 'OFFLINE', 'NEW_CANDIDATE', 'IMPROVEMENT_NUDGE_V1', ?, ?,
                 'PASS', ?, 'NUDGE_PRESENTATION_V1', ?, ?, ?, ?, '{}', ?, ?)`,
      input.evaluationId,
      input.programmeId,
      input.candidateId,
      input.parentCandidateId,
      JSON.stringify({ reasonCode: 'NUDGE_PRESENTATION_PREFERENCE_PASS', presentations: 3, training: 2, validation: 1, lowSample: true }),
      input.validUntilMs,
      input.restoreEpoch,
      JSON.stringify({ candidateId: input.parentCandidateId, evaluationId: input.baselineEvaluationId, policyRevision: input.baselinePolicyRevision }),
      JSON.stringify({ contextQaEvaluationId: input.contextQaEvaluationId }),
      input.nowMs,
      input.nowMs,
    );
    for (const [ordinal, unit] of input.units.entries()) {
      this.db.run(
        `INSERT INTO ev_evaluation_units (evaluation_id, ordinal, unit_id, group_id, split, refs_json, candidate_result_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        input.evaluationId,
        ordinal,
        unit.presentationId,
        unit.groupId,
        unit.split,
        JSON.stringify({ consumer: 'NUDGE', feedbackRef: unit.feedbackRef }),
        JSON.stringify({ mode: input.bundle.nudge.mode }),
      );
    }
    for (const dependency of input.dependencies)
      this.db.run(
        `INSERT OR IGNORE INTO ev_dependencies (evaluation_id, owner, ref_kind, ref_id, ref_generation)
         VALUES (?, ?, ?, ?, ?)`,
        input.evaluationId,
        dependency.owner,
        dependency.refKind,
        dependency.refId,
        dependency.refGeneration,
      );
    if (input.baselineEvaluationId !== null)
      this.db.run(
        `INSERT OR IGNORE INTO ev_dependencies (evaluation_id, owner, ref_kind, ref_id, ref_generation)
         SELECT ?, owner, ref_kind, ref_id, ref_generation FROM ev_dependencies WHERE evaluation_id = ?`,
        input.evaluationId,
        input.baselineEvaluationId,
      );
    this.advanceCommandGeneration(input.programmeId);
  }

  freezeNudgeRenewal(input: {
    readonly programmeId: string;
    readonly evaluationId: string;
    readonly candidateId: string;
    readonly previousEvaluationId: string;
    readonly previousPolicyRevision: number;
    readonly contextQaEvaluationId: string | null;
    readonly bundle: BehaviorPolicyBundle;
    readonly nowMs: number;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
    readonly units: readonly { readonly presentationId: string; readonly groupId: string; readonly feedbackRef: string }[];
    readonly dependencies: readonly EvolutionDependency[];
  }): void {
    if (input.units.length !== 3 || input.dependencies.length > 1_000) throw new EvolutionCapacityExceeded('EVOLUTION_EVALUATION_CAPACITY');
    this.reserveEvaluationSlot();
    this.db.run(
      `INSERT INTO ev_evaluations (
         evaluation_id, programme_id, mode, intent, target, candidate_id, baseline_candidate_id,
         state, result_json, metric_version, valid_until_ms, restore_epoch, activation_precondition_json,
         execution_binding_json, input_validity_json, created_at_ms, updated_at_ms
       ) VALUES (?, ?, 'OFFLINE', 'RENEW_ACTIVE', 'IMPROVEMENT_NUDGE_V1', ?, ?,
                 'PASS', ?, 'NUDGE_PRESENTATION_V1', ?, ?, ?, ?, '{}', ?, ?)`,
      input.evaluationId,
      input.programmeId,
      input.candidateId,
      input.candidateId,
      JSON.stringify({ reasonCode: 'CONTINUATION_ACCEPTABLE', presentations: 3, lowSample: true }),
      input.validUntilMs,
      input.restoreEpoch,
      JSON.stringify({
        candidateId: input.candidateId,
        evaluationId: input.previousEvaluationId,
        policyRevision: input.previousPolicyRevision,
        bundle: input.bundle,
      }),
      JSON.stringify({ contextQaEvaluationId: input.contextQaEvaluationId }),
      input.nowMs,
      input.nowMs,
    );
    this.insertNudgeUnits(input.evaluationId, 0, input.units);
    for (const dependency of input.dependencies)
      this.db.run(
        `INSERT OR IGNORE INTO ev_dependencies (evaluation_id, owner, ref_kind, ref_id, ref_generation)
         VALUES (?, ?, ?, ?, ?)`,
        input.evaluationId,
        dependency.owner,
        dependency.refKind,
        dependency.refId,
        dependency.refGeneration,
      );
    this.advanceCommandGeneration(input.programmeId);
  }

  freezeNudgeRequalification(input: {
    readonly programmeId: string;
    readonly evaluationId: string;
    readonly candidateId: string;
    readonly suspendedEvaluationId: string;
    readonly policyRevision: number;
    readonly nowMs: number;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
    readonly units: readonly { readonly presentationId: string; readonly groupId: string; readonly feedbackRef: string }[];
    readonly dependencies: readonly EvolutionDependency[];
  }): void {
    if (input.units.length !== 3 || input.dependencies.length > 1_000) throw new EvolutionCapacityExceeded('EVOLUTION_EVALUATION_CAPACITY');
    this.reserveEvaluationSlot();
    this.db.run(
      `INSERT INTO ev_evaluations (
         evaluation_id, programme_id, mode, intent, target, candidate_id, baseline_candidate_id,
         state, result_json, metric_version, valid_until_ms, restore_epoch, activation_precondition_json,
         execution_binding_json, input_validity_json, created_at_ms, updated_at_ms
       ) VALUES (?, ?, 'OFFLINE', 'REQUALIFY_SUSPENDED', 'IMPROVEMENT_NUDGE_V1', ?, NULL,
                 'PASS', ?, 'NUDGE_PRESENTATION_V1', ?, ?, ?, '{}', '{}', ?, ?)`,
      input.evaluationId,
      input.programmeId,
      input.candidateId,
      JSON.stringify({ reasonCode: 'NUDGE_PRESENTATION_PREFERENCE_PASS', presentations: 3, training: 2, validation: 1, lowSample: true }),
      input.validUntilMs,
      input.restoreEpoch,
      JSON.stringify({
        candidateId: null,
        evaluationId: null,
        policyRevision: input.policyRevision,
        suspendedEvaluationId: input.suspendedEvaluationId,
        bundle: BASELINE_BEHAVIOR_BUNDLE,
      }),
      input.nowMs,
      input.nowMs,
    );
    this.insertNudgeUnits(
      input.evaluationId,
      0,
      input.units.map((unit, index) => ({ ...unit, split: index < 2 ? ('TRAINING' as const) : ('VERIFICATION' as const) })),
    );
    for (const dependency of input.dependencies)
      this.db.run(
        `INSERT OR IGNORE INTO ev_dependencies (evaluation_id, owner, ref_kind, ref_id, ref_generation)
         VALUES (?, ?, ?, ?, ?)`,
        input.evaluationId,
        dependency.owner,
        dependency.refKind,
        dependency.refId,
        dependency.refGeneration,
      );
    this.advanceCommandGeneration(input.programmeId);
  }

  protected insertNudgeUnits(
    evaluationId: string,
    offset: number,
    units: readonly { readonly presentationId: string; readonly groupId: string; readonly feedbackRef: string; readonly split?: 'TRAINING' | 'VERIFICATION' }[],
  ): void {
    for (const [index, unit] of units.entries())
      this.db.run(
        `INSERT INTO ev_evaluation_units (evaluation_id, ordinal, unit_id, group_id, split, refs_json, candidate_result_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        evaluationId,
        offset + index,
        unit.presentationId,
        unit.groupId,
        unit.split ?? 'VERIFICATION',
        JSON.stringify({ consumer: 'NUDGE', feedbackRef: unit.feedbackRef }),
        JSON.stringify({ state: 'CONTINUATION_ACCEPTABLE' }),
      );
  }

  nudgePresentation(commandId: string) {
    return (
      this.db.get<{ programmeId: string; candidateId: string; promptRevision: number; presentationId: string }>(
        `SELECT programme_id AS programmeId, candidate_id AS candidateId,
              prompt_revision AS promptRevision, presentation_id AS presentationId
       FROM ev_nudge_presentations WHERE command_id = ?`,
        commandId,
      ) ?? null
    );
  }

  nudgeFeedbackTarget(userId: string, presentationId: string) {
    return (
      this.db.get<{ programmeId: string; feedbackRef: string | null }>(
        `SELECT presentation.programme_id AS programmeId, presentation.feedback_ref AS feedbackRef
       FROM ev_nudge_presentations AS presentation
       JOIN ev_programme AS programme ON programme.programme_id = presentation.programme_id
       WHERE presentation.presentation_id = ? AND programme.user_id = ?`,
        presentationId,
        userId,
      ) ?? null
    );
  }

  attachNudgeFeedback(presentationId: string, expectedRef: string | null, sourceRevisionId: string): void {
    const changed = this.db.run(
      `UPDATE ev_nudge_presentations SET feedback_ref = ?
       WHERE presentation_id = ? AND feedback_ref IS ?`,
      sourceRevisionId,
      presentationId,
      expectedRef,
    );
    if (changed.changes !== 1) throw new Error('EVOLUTION_NUDGE_FEEDBACK_CONFLICT');
  }

  recordNudgePresentation(input: {
    readonly programmeId: string;
    readonly candidateId: string;
    readonly promptRevision: number;
    readonly presentationId: string;
    readonly commandId: string;
    readonly nowMs: number;
    readonly mode: NudgeMode;
    readonly policyEvaluationId: string | null;
    readonly eligibleAtMs: number;
  }): void {
    this.db.run(
      `INSERT INTO ev_nudge_presentations (
         presentation_id, programme_id, candidate_id, prompt_revision, mode, command_id, presented_at_ms,
         policy_evaluation_id, eligible_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.presentationId,
      input.programmeId,
      input.candidateId,
      input.promptRevision,
      input.mode,
      input.commandId,
      input.nowMs,
      input.policyEvaluationId,
      input.eligibleAtMs,
    );
  }

  dueNudgeObservations(programmeId: string, nowMs: number) {
    return this.db.all<{ observationId: string; evaluationId: string }>(
      `SELECT observation.observation_id AS observationId, observation.evaluation_id AS evaluationId
       FROM ev_observations AS observation
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = observation.evaluation_id
       WHERE evaluation.programme_id = ? AND observation.kind = 'ACTIVE' AND observation.nudge_state = 'OBSERVING'
         AND (observation.nudge_ends_at_ms <= ? OR
              (SELECT COUNT(*) FROM ev_nudge_presentations AS presentation
               WHERE presentation.policy_evaluation_id = observation.evaluation_id
                 AND presentation.presented_at_ms >= observation.started_at_ms
                 AND presentation.presented_at_ms < observation.nudge_ends_at_ms) >= 3)
       ORDER BY observation.started_at_ms, observation.observation_id LIMIT 100`,
      programmeId,
      nowMs,
    );
  }

  nudgeObservationPresentations(observationId: string) {
    return this.db.all<{ presentationId: string; feedbackRef: string | null; mode: NudgeMode }>(
      `SELECT presentation.presentation_id AS presentationId, presentation.feedback_ref AS feedbackRef, presentation.mode
       FROM ev_observations AS observation
       JOIN ev_nudge_presentations AS presentation ON presentation.policy_evaluation_id = observation.evaluation_id
       WHERE observation.observation_id = ? AND presentation.presented_at_ms >= observation.started_at_ms
         AND presentation.presented_at_ms < observation.nudge_ends_at_ms
       ORDER BY presentation.presented_at_ms, presentation.presentation_id LIMIT 50`,
      observationId,
    );
  }

  settleNudgeObservation(observationId: string, helpful: boolean, presentationCount: number, betterCount: number): void {
    const state = helpful ? 'HELPFUL' : 'INCONCLUSIVE';
    this.db.run(
      `UPDATE ev_observations SET nudge_state = ?, nudge_result_json = ?, revision = revision + 1,
         state = CASE WHEN (SELECT target FROM ev_evaluations WHERE evaluation_id = ev_observations.evaluation_id)
                           = 'IMPROVEMENT_NUDGE_V1' THEN ? ELSE state END
       WHERE observation_id = ? AND nudge_state = 'OBSERVING'`,
      state,
      JSON.stringify({ reasonCode: helpful ? 'NUDGE_DISPLAY_BURDEN_IMPROVED' : 'NUDGE_OBSERVATION_INCONCLUSIVE', presentationCount, betterCount }),
      state,
      observationId,
    );
  }

  regressNudgeObservation(presentationId: string, feedbackRef: string, nowMs: number): string | null {
    const row = this.db.get<{ observationId: string; evaluationId: string }>(
      `WITH RECURSIVE lineage(candidate_id, parent_candidate_id, depth) AS (
         SELECT candidate_id, parent_candidate_id, 0 FROM ev_candidates
         WHERE candidate_id = (SELECT policy.active_candidate_id FROM ev_policy_state AS policy
           JOIN ev_nudge_presentations AS presentation ON presentation.programme_id = policy.programme_id
           WHERE presentation.presentation_id = ? AND policy.slot_kind = 'BEHAVIOR_POLICY' AND policy.slot_id = 'default' AND policy.state = 'ACTIVE')
         UNION ALL
         SELECT parent.candidate_id, parent.parent_candidate_id, lineage.depth + 1
         FROM ev_candidates AS parent JOIN lineage ON parent.candidate_id = lineage.parent_candidate_id
         WHERE lineage.depth < 100
       )
       SELECT observation.observation_id AS observationId, policy.active_evaluation_id AS evaluationId
       FROM ev_nudge_presentations AS presentation
       JOIN ev_observations AS observation ON observation.evaluation_id = presentation.policy_evaluation_id
       JOIN ev_policy_state AS policy ON policy.slot_kind = 'BEHAVIOR_POLICY' AND policy.slot_id = 'default' AND policy.programme_id = presentation.programme_id
       JOIN ev_candidates AS active ON active.candidate_id = policy.active_candidate_id
       WHERE presentation.presentation_id = ? AND presentation.mode = 'QUIET'
         AND observation.kind = 'ACTIVE' AND observation.nudge_state IN ('OBSERVING', 'HELPFUL', 'INCONCLUSIVE')
         AND policy.state = 'ACTIVE' AND json_extract(active.bundle_json, '$.nudge.mode') = 'QUIET'
         AND EXISTS (SELECT 1 FROM lineage WHERE candidate_id = observation.candidate_id)
       ORDER BY observation.started_at_ms DESC LIMIT 1`,
      presentationId,
      presentationId,
    );
    if (row === undefined) return null;
    this.db.run(
      `UPDATE ev_observations SET nudge_state = 'REGRESSED', nudge_result_json = ?, state = 'REGRESSED', revision = revision + 1
       WHERE observation_id = ?`,
      JSON.stringify({ reasonCode: 'NUDGE_MISSED_NEEDED_PROMPT', feedbackRef }),
      row.observationId,
    );
    this.db.run(
      `UPDATE ev_evaluations SET state = 'INVALIDATED', validity_generation = validity_generation + 1,
         result_json = ?, revision = revision + 1, updated_at_ms = ?
       WHERE evaluation_id = ? AND state = 'PASS'`,
      JSON.stringify({ reasonCode: 'NUDGE_MISSED_NEEDED_PROMPT' }),
      nowMs,
      row.evaluationId,
    );
    return row.evaluationId;
  }
}
