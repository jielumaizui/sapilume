import { createHash } from 'node:crypto';
import type { EvolutionRepository } from '../../modules/evolution/evolution-persistence-contract.js';
import { BASELINE_BEHAVIOR_BUNDLE, BehaviorPolicyBundleSchema, behaviorPolicyDigest } from '../../modules/evolution/behavior-policy.js';
import { SqliteEvolutionRepositoryGuidance } from './evolution-repository-guidance.js';

export class SqliteEvolutionRepositoryGuidanceShadow extends SqliteEvolutionRepositoryGuidance {
  guidanceShadowSource(userId: string, candidateId: string) {
    const row = this.db.get<{
      evaluationId: string;
      programmeId: string;
      validUntilMs: number;
      restoreEpoch: number;
      bundleJson: string;
      payloadDigest: string;
      preconditionJson: string;
      bindingJson: string;
    }>(
      `SELECT evaluation.evaluation_id AS evaluationId, evaluation.programme_id AS programmeId,
              evaluation.valid_until_ms AS validUntilMs, evaluation.restore_epoch AS restoreEpoch,
              candidate.bundle_json AS bundleJson, candidate.payload_digest AS payloadDigest,
              evaluation.activation_precondition_json AS preconditionJson,
              evaluation.execution_binding_json AS bindingJson
       FROM ev_evaluations AS evaluation
       JOIN ev_candidates AS candidate ON candidate.candidate_id = evaluation.candidate_id
       JOIN ev_programme AS programme ON programme.programme_id = evaluation.programme_id
       WHERE programme.user_id = ? AND candidate.candidate_id = ?
         AND evaluation.mode = 'OFFLINE' AND evaluation.intent = 'NEW_CANDIDATE'
         AND evaluation.target = 'COGNITION_GUIDANCE_V1' AND evaluation.state = 'PASS'
       ORDER BY evaluation.created_at_ms DESC, evaluation.evaluation_id DESC LIMIT 1`,
      userId,
      candidateId,
    );
    if (row === undefined) return null;
    const bundle = BehaviorPolicyBundleSchema.parse(JSON.parse(row.bundleJson));
    if (behaviorPolicyDigest(bundle) !== row.payloadDigest || bundle.cognition.guidanceText === '') return null;
    const precondition = JSON.parse(row.preconditionJson) as { candidateId?: unknown; evaluationId?: unknown; policyRevision?: unknown };
    const binding = JSON.parse(row.bindingJson) as { profileBindingDigest?: unknown; userMaxRounds?: unknown };
    if (
      !Number.isSafeInteger(precondition.policyRevision) ||
      (precondition.policyRevision as number) < 0 ||
      (precondition.candidateId !== null && typeof precondition.candidateId !== 'string') ||
      (precondition.evaluationId !== null && typeof precondition.evaluationId !== 'string') ||
      typeof binding.profileBindingDigest !== 'string' ||
      !/^[0-9a-f]{64}$/u.test(binding.profileBindingDigest) ||
      !Number.isInteger(binding.userMaxRounds)
    )
      return null;
    return {
      evaluationId: row.evaluationId,
      programmeId: row.programmeId,
      validUntilMs: row.validUntilMs,
      restoreEpoch: row.restoreEpoch,
      baselineCandidateId: precondition.candidateId as string | null,
      baselineEvaluationId: precondition.evaluationId as string | null,
      baselinePolicyRevision: precondition.policyRevision as number,
    };
  }

  remoteShadowBudgetAvailable(programmeId: string, nowMs: number): boolean {
    const budget = this.settings.read().remoteAttemptBudget;
    if (budget < 3) return false;
    const programme = this.db.get<{ budget_day: string | null; budget_attempts: number }>(
      'SELECT budget_day, budget_attempts FROM ev_programme WHERE programme_id = ?',
      programmeId,
    );
    if (programme === undefined) return false;
    const today = new Date(nowMs).toISOString().slice(0, 10);
    return budget - (programme.budget_day !== null && programme.budget_day >= today ? programme.budget_attempts : 0) >= 3;
  }

  startGuidanceShadow(input: Parameters<EvolutionRepository['startGuidanceShadow']>[0]): void {
    this.reserveEvaluationSlot();
    this.db.run(
      `INSERT INTO ev_evaluations (
         evaluation_id, programme_id, mode, intent, target, candidate_id, baseline_candidate_id,
         state, metric_version, valid_until_ms, restore_epoch, activation_precondition_json,
         execution_binding_json, input_validity_json, created_at_ms, updated_at_ms)
       SELECT ?, programme_id, 'SHADOW', 'NEW_CANDIDATE', 'COGNITION_GUIDANCE_V1', ?, ?,
              'AWAITING_JUDGMENT', 'COGNITION_GUIDANCE_SHADOW_V1', ?, ?, ?,
              json_set(execution_binding_json, '$.sourceEvaluationId', ?), '{}', ?, ?
       FROM ev_evaluations WHERE evaluation_id = ? AND programme_id = ? AND state = 'PASS'`,
      input.shadowId,
      input.candidateId,
      input.baselineCandidateId,
      input.validUntilMs,
      input.restoreEpoch,
      JSON.stringify({
        candidateId: input.baselineCandidateId,
        evaluationId: input.baselineEvaluationId,
        policyRevision: input.baselinePolicyRevision,
        bundle: this.activeBehaviorPolicyBundle(input.programmeId, input.baselineCandidateId),
      }),
      input.sourceEvaluationId,
      input.nowMs,
      input.nowMs,
      input.sourceEvaluationId,
      input.programmeId,
    );
    this.advanceCommandGeneration(input.programmeId);
    this.db.run(
      `INSERT INTO ev_dependencies (evaluation_id, owner, ref_kind, ref_id, ref_generation)
       SELECT ?, owner, ref_kind, ref_id, ref_generation FROM ev_dependencies WHERE evaluation_id = ?`,
      input.shadowId,
      input.sourceEvaluationId,
    );
    this.db.run(
      `INSERT INTO ev_observations (
         observation_id, evaluation_id, candidate_id, kind, state,
         baseline_candidate_id, baseline_evaluation_id, baseline_policy_revision,
         source_evaluation_id, started_at_ms, ends_at_ms, cg_terminal_cursor)
       VALUES (?, ?, ?, 'SHADOW', 'OBSERVING', ?, ?, ?, ?, ?, ?,
         (SELECT last_seq FROM cg_terminal_sequence WHERE id = 1))`,
      input.shadowId,
      input.shadowId,
      input.candidateId,
      input.baselineCandidateId,
      input.baselineEvaluationId,
      input.baselinePolicyRevision,
      input.sourceEvaluationId,
      input.nowMs,
      input.validUntilMs,
    );
  }

  private activeBehaviorPolicyBundle(programmeId: string, candidateId: string | null) {
    if (candidateId === null) return BASELINE_BEHAVIOR_BUNDLE;
    const row = this.db.get<{ bundle_json: string }>(
      'SELECT bundle_json FROM ev_candidates WHERE candidate_id = ? AND programme_id = ?',
      candidateId,
      programmeId,
    );
    if (row === undefined) throw new Error('EVOLUTION_SHADOW_BASELINE_MISSING');
    return BehaviorPolicyBundleSchema.parse(JSON.parse(row.bundle_json));
  }

  captureGuidanceShadowPrepared(input: Parameters<EvolutionRepository['captureGuidanceShadowPrepared']>[0]): void {
    const shadow = this.db.get<{ shadowId: string; count: number }>(
      `SELECT observation.observation_id AS shadowId, observation.observed_unit_count AS count
       FROM ev_observations AS observation
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = observation.evaluation_id
       JOIN ev_policy_state AS policy ON policy.slot_kind = 'BEHAVIOR_POLICY' AND policy.slot_id = 'default' AND policy.programme_id =
         evaluation.programme_id
       WHERE evaluation.programme_id = ? AND evaluation.mode = 'SHADOW'
         AND evaluation.target = 'COGNITION_GUIDANCE_V1' AND evaluation.state = 'AWAITING_JUDGMENT'
         AND observation.kind = 'SHADOW' AND observation.state = 'OBSERVING'
         AND observation.ends_at_ms > ? AND observation.observed_unit_count < 50
         AND policy.revision = observation.baseline_policy_revision
         AND policy.active_candidate_id IS observation.baseline_candidate_id
         AND policy.active_evaluation_id IS observation.baseline_evaluation_id
         AND observation.baseline_candidate_id IS ? AND observation.baseline_evaluation_id IS ? LIMIT 1`,
      input.programmeId,
      input.nowMs,
      input.policyCandidateId,
      input.policyEvaluationId,
    );
    if (shadow === undefined) return;
    if (
      this.db.run(
        `INSERT OR IGNORE INTO ev_evaluation_units (evaluation_id, ordinal, unit_id, group_id, split, refs_json, blind_left_arm)
         VALUES (?, ?, ?, ?, 'VERIFICATION', ?, ?)`,
        shadow.shadowId,
        shadow.count,
        input.operationId,
        input.operationId,
        JSON.stringify({ originalOperationId: input.operationId }),
        createHash('sha256').update(`${shadow.shadowId}:${input.operationId}`).digest()[0]! % 2 === 0 ? 'BASELINE' : 'CANDIDATE',
      ).changes === 1
    )
      this.db.run('UPDATE ev_observations SET observed_unit_count = observed_unit_count + 1 WHERE observation_id = ?', shadow.shadowId);
  }

  guidanceShadowState(programmeId: string) {
    const row = this.db.get<{
      shadowId: string;
      cursor: number;
      baselineCandidateId: string | null;
      baselineEvaluationId: string | null;
      bindingJson: string;
    }>(
      `SELECT observation.observation_id AS shadowId, observation.cg_terminal_cursor AS cursor,
              observation.baseline_candidate_id AS baselineCandidateId,
              observation.baseline_evaluation_id AS baselineEvaluationId,
              evaluation.execution_binding_json AS bindingJson
       FROM ev_observations AS observation
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = observation.evaluation_id
       JOIN ev_policy_state AS policy ON policy.slot_kind = 'BEHAVIOR_POLICY' AND policy.slot_id = 'default' AND policy.programme_id =
         evaluation.programme_id
       WHERE evaluation.programme_id = ? AND evaluation.mode = 'SHADOW'
         AND evaluation.target = 'COGNITION_GUIDANCE_V1' AND evaluation.state = 'AWAITING_JUDGMENT'
         AND observation.kind = 'SHADOW' AND observation.state = 'OBSERVING'
         AND observation.ends_at_ms > ? AND observation.observed_unit_count < 50
         AND policy.revision = observation.baseline_policy_revision
         AND policy.active_candidate_id IS observation.baseline_candidate_id
         AND policy.active_evaluation_id IS observation.baseline_evaluation_id LIMIT 1`,
      programmeId,
      Date.now(),
    );
    if (row === undefined) return null;
    const binding = JSON.parse(row.bindingJson) as { profileBindingDigest?: unknown };
    if (typeof binding.profileBindingDigest !== 'string') return null;
    return {
      shadowId: row.shadowId,
      cursor: row.cursor,
      baselineCandidateId: row.baselineCandidateId,
      baselineEvaluationId: row.baselineEvaluationId,
      profileBindingDigest: binding.profileBindingDigest,
      pendingOperationIds: this.db
        .all<{ unit_id: string }>(
          `SELECT unit_id FROM ev_evaluation_units WHERE evaluation_id = ?
           AND json_extract(refs_json, '$.terminalAtMs') IS NULL ORDER BY ordinal LIMIT 50`,
          row.shadowId,
        )
        .map((unit) => unit.unit_id),
    };
  }

  recordGuidanceShadowTrace(input: Parameters<EvolutionRepository['recordGuidanceShadowTrace']>[0]): boolean {
    const observation = this.db.get<{ evaluationId: string }>(
      `SELECT evaluation_id AS evaluationId FROM ev_observations
       WHERE observation_id = ? AND kind = 'SHADOW' AND state = 'OBSERVING'
         AND cg_terminal_cursor = ? AND ends_at_ms > ?`,
      input.shadowId,
      input.previousCursor,
      Date.now(),
    );
    if (observation === undefined || input.terminalSeq <= input.previousCursor) return false;
    const unit = this.db.get<{ ordinal: number }>(
      `SELECT ordinal FROM ev_evaluation_units WHERE evaluation_id = ? AND unit_id = ?
       AND json_extract(refs_json, '$.terminalAtMs') IS NULL`,
      observation.evaluationId,
      input.operationId,
    );
    if (unit !== undefined) {
      const existing =
        this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_dependencies WHERE evaluation_id = ?', observation.evaluationId)?.count ?? 0;
      const dependencies = [...new Map(input.dependencies.map((dependency) => [JSON.stringify(dependency), dependency])).values()];
      const missing = dependencies.filter(
        (dependency) =>
          this.db.get(
            `SELECT 1 FROM ev_dependencies WHERE evaluation_id = ? AND owner = ? AND ref_kind = ? AND ref_id = ? AND ref_generation = ?`,
            observation.evaluationId,
            dependency.owner,
            dependency.refKind,
            dependency.refId,
            dependency.refGeneration,
          ) === undefined,
      );
      const ready = input.ready && existing + missing.length <= 1_000;
      this.db.run(
        `UPDATE ev_evaluation_units SET refs_json = ?, invalidation_reason = ?
         WHERE evaluation_id = ? AND ordinal = ?`,
        JSON.stringify({ originalOperationId: input.operationId, terminalAtMs: input.terminalAtMs }),
        ready ? null : 'INPUT_UNAVAILABLE',
        observation.evaluationId,
        unit.ordinal,
      );
      if (ready) {
        for (const dependency of missing)
          this.db.run(
            `INSERT INTO ev_dependencies (evaluation_id, owner, ref_kind, ref_id, ref_generation)
             VALUES (?, ?, ?, ?, ?)`,
            observation.evaluationId,
            dependency.owner,
            dependency.refKind,
            dependency.refId,
            dependency.refGeneration,
          );
        const next = this.db.get<{ ordinal: number }>(
          `SELECT MIN(ordinal) AS ordinal FROM ev_evaluation_units WHERE evaluation_id = ?
           AND json_extract(refs_json, '$.terminalAtMs') IS NOT NULL
           AND invalidation_reason IS NULL AND candidate_result_json IS NULL`,
          observation.evaluationId,
        );
        if (next?.ordinal !== null && next?.ordinal !== undefined) {
          this.db.run(
            `INSERT INTO ev_work (work_id, evaluation_id, kind, state, next_step, current_unit_ordinal, next_due_at_ms, created_at_ms)
             VALUES (?, ?, 'EVALUATION', 'PENDING', 'CG_BASELINE', ?, ?, ?)
             ON CONFLICT(work_id) DO UPDATE SET state = 'PENDING', next_step = 'CG_BASELINE',
               current_unit_ordinal = excluded.current_unit_ordinal, next_due_at_ms = excluded.next_due_at_ms
             WHERE ev_work.state = 'COMPLETED'`,
            `evaluation:${observation.evaluationId}`,
            observation.evaluationId,
            next.ordinal,
            input.terminalAtMs,
            input.terminalAtMs,
          );
        }
      }
    }
    return (
      this.db.run(
        'UPDATE ev_observations SET cg_terminal_cursor = ? WHERE observation_id = ? AND cg_terminal_cursor = ?',
        input.terminalSeq,
        input.shadowId,
        input.previousCursor,
      ).changes === 1
    );
  }
}
