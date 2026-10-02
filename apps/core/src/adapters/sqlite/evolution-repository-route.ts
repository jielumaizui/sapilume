import { behaviorPolicyDigest } from '../../modules/evolution/behavior-policy.js';
import type { EvolutionDependency, EvolutionRepository } from '../../modules/evolution/evolution-persistence-contract.js';
import { SqliteEvolutionRepositoryAttempts } from './evolution-repository-attempts.js';
import { insertModelRouteUnits } from './evolution-repository-route-units.js';
import { COGNITION_PROMPT_VERSION } from '../../modules/cognition/cognition-model-port.js';

/** The route uses EV's existing candidate, evaluation, unit and MODEL work owners. */
export class SqliteEvolutionRepositoryRoute extends SqliteEvolutionRepositoryAttempts {
  invalidateForManualModelChange(programmeId: string, nowMs: number): void {
    const reasonCode = 'MANUAL_MODEL_CHANGE';
    this.db.run(
      `UPDATE ev_evaluations SET state = 'INVALIDATED', validity_generation = validity_generation + 1,
         result_json = ?, revision = revision + 1, updated_at_ms = ?
       WHERE programme_id = ? AND state IN ('PROPOSING', 'QUEUED', 'RUNNING', 'AWAITING_JUDGMENT')`,
      JSON.stringify({ reasonCode }),
      nowMs,
      programmeId,
    );
    this.db.run(
      `UPDATE ev_work SET state = 'CANCELLED', claim_token = NULL, lease_until_ms = NULL
       WHERE state IN ('PENDING', 'CLAIMED') AND evaluation_id IN
         (SELECT evaluation_id FROM ev_evaluations WHERE programme_id = ?)`,
      programmeId,
    );
    this.db.run(
      `UPDATE ev_observations SET state = 'INCONCLUSIVE', revision = revision + 1, result_json = ?
       WHERE state = 'OBSERVING' AND evaluation_id IN
         (SELECT evaluation_id FROM ev_evaluations WHERE programme_id = ?)`,
      JSON.stringify({ reasonCode }),
      programmeId,
    );
    this.db.run(
      `UPDATE ev_policy_state SET state = 'SUSPENDED', reason_code = ?, revision = revision + 1, updated_at_ms = ?
       WHERE slot_kind = 'BEHAVIOR_POLICY' AND slot_id = 'default' AND programme_id = ? AND state = 'ACTIVE'`,
      reasonCode,
      nowMs,
      programmeId,
    );
  }

  modelRouteActivationBinding(evaluationId: string): ReturnType<EvolutionRepository['modelRouteActivationBinding']> {
    const row = this.db.get<{ precondition: string; binding: string }>(
      `SELECT activation_precondition_json AS precondition, execution_binding_json AS binding
       FROM ev_evaluations WHERE evaluation_id = ? AND state = 'PASS'
         AND json_extract(execution_binding_json, '$.candidateProfile.profileId') IS NOT NULL`,
      evaluationId,
    );
    if (row === undefined) return null;
    const precondition = JSON.parse(row.precondition) as {
      activationRevision: number;
      baselineProfile: NonNullable<ReturnType<EvolutionRepository['modelRouteActivationBinding']>>['baselineProfile'];
    };
    const binding = JSON.parse(row.binding) as {
      candidateProfile: NonNullable<ReturnType<EvolutionRepository['modelRouteActivationBinding']>>['candidateProfile'];
      purposes: ('COGNITION_INTERPRETATION' | 'COGNITION_CONSOLIDATION' | 'EVIDENCE_ANSWER')[];
      cognitionPromptVersion?: string;
    };
    if (binding.purposes.some((purpose) => purpose !== 'EVIDENCE_ANSWER') && binding.cognitionPromptVersion !== COGNITION_PROMPT_VERSION) return null;
    return {
      activationRevision: precondition.activationRevision,
      baselineProfile: precondition.baselineProfile,
      candidateProfile: binding.candidateProfile,
      purposes: binding.purposes,
    };
  }

  modelRouteBusy(profileId: string): readonly string[] {
    const cognition = this.db
      .all<{ id: string }>(
        `SELECT operation_id AS id FROM cg_operations
       WHERE terminal_at_ms IS NULL AND json_extract(model_preparation_json, '$.profileId') = ?
       ORDER BY created_at_ms, operation_id LIMIT 20`,
        profileId,
      )
      .map((row) => `CG:${row.id}`);
    const context = this.db
      .all<{ id: string }>(
        `SELECT exposure_id AS id FROM ct_model_route_inflight WHERE profile_id = ?
       ORDER BY started_at_ms, exposure_id LIMIT 20`,
        profileId,
      )
      .map((row) => `CT:${row.id}`);
    return [...cognition, ...context];
  }

  modelRouteAncestorEvaluation(candidateId: string): string | null {
    return (
      this.db.get<{ evaluationId: string }>(
        `WITH RECURSIVE lineage(candidate_id, parent_candidate_id, target, training_evaluation_id, depth) AS (
         SELECT candidate_id, parent_candidate_id, target, training_evaluation_id, 0
         FROM ev_candidates WHERE candidate_id = ?
         UNION ALL
         SELECT parent.candidate_id, parent.parent_candidate_id, parent.target, parent.training_evaluation_id, lineage.depth + 1
         FROM ev_candidates AS parent JOIN lineage ON parent.candidate_id = lineage.parent_candidate_id
         WHERE lineage.depth < 100
       )
       SELECT training_evaluation_id AS evaluationId FROM lineage
       WHERE target = 'SAPILUME_LLM_ROUTE_V1' ORDER BY depth LIMIT 1`,
        candidateId,
      )?.evaluationId ?? null
    );
  }

  modelRouteAsset(candidateId: string): ReturnType<EvolutionRepository['modelRouteAsset']> {
    const row = this.db.get<{ binding: string }>(
      `WITH RECURSIVE lineage(candidate_id, parent_candidate_id, target, binding_json, depth) AS (
         SELECT candidate_id, parent_candidate_id, target, binding_json, 0 FROM ev_candidates WHERE candidate_id = ?
         UNION ALL
         SELECT parent.candidate_id, parent.parent_candidate_id, parent.target, parent.binding_json, lineage.depth + 1
         FROM ev_candidates AS parent JOIN lineage ON parent.candidate_id = lineage.parent_candidate_id
         WHERE lineage.depth < 100
       )
       SELECT binding_json AS binding FROM lineage WHERE target = 'SAPILUME_LLM_ROUTE_V1' ORDER BY depth LIMIT 1`,
      candidateId,
    );
    if (row === undefined) return null;
    const binding = JSON.parse(row.binding) as {
      trainingDependencies?: readonly EvolutionDependency[];
      trainingValidUntilMs?: number;
      candidateProfile?: NonNullable<ReturnType<EvolutionRepository['modelRouteAsset']>>['profile'];
    };
    return Array.isArray(binding.trainingDependencies) && Number.isSafeInteger(binding.trainingValidUntilMs) && binding.candidateProfile !== undefined
      ? { dependencies: binding.trainingDependencies, validUntilMs: binding.trainingValidUntilMs!, profile: binding.candidateProfile }
      : null;
  }

  modelRoutePriorUnitIds(programmeId: string): readonly string[] {
    return this.db
      .all<{ unitId: string }>(
        `SELECT DISTINCT unit.unit_id AS unitId FROM ev_evaluation_units AS unit
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = unit.evaluation_id
       WHERE evaluation.programme_id = ? AND (evaluation.target = 'SAPILUME_LLM_ROUTE_V1' OR
         json_extract(unit.refs_json, '$.consumer') GLOB 'MODEL_ROUTE_*')
         AND evaluation.state IN ('PASS', 'INVALIDATED')`,
        programmeId,
      )
      .map((row) => row.unitId);
  }

  modelRouteReadiness(evaluationId: string): ReturnType<EvolutionRepository['modelRouteReadiness']> {
    const binding = this.db.get<{ purposes: string; intent: string }>(
      `SELECT json_extract(execution_binding_json, '$.purposes') AS purposes, intent
       FROM ev_evaluations WHERE evaluation_id = ?
         AND json_extract(execution_binding_json, '$.candidateProfile.profileId') IS NOT NULL`,
      evaluationId,
    );
    if (binding === undefined) return [];
    const expected = JSON.parse(binding.purposes) as readonly string[];
    const rows = this.db.all<{
      consumer: string | null;
      split: 'TRAINING' | 'VERIFICATION';
      baseline_result_json: string | null;
      candidate_result_json: string | null;
      invalidation_reason: string | null;
    }>(
      `SELECT json_extract(refs_json, '$.consumer') AS consumer, split,
               baseline_result_json, candidate_result_json, invalidation_reason
        FROM ev_evaluation_units WHERE evaluation_id = ? ORDER BY ordinal`,
      evaluationId,
    );
    const purposeOf = (consumer: string | null) =>
      consumer === 'MODEL_ROUTE_INTERPRETATION'
        ? 'COGNITION_INTERPRETATION'
        : consumer === 'MODEL_ROUTE_CONSOLIDATION'
          ? 'COGNITION_CONSOLIDATION'
          : consumer === 'MODEL_ROUTE_QA'
            ? 'EVIDENCE_ANSWER'
            : null;
    return (['COGNITION_INTERPRETATION', 'COGNITION_CONSOLIDATION', 'EVIDENCE_ANSWER'] as const)
      .filter((purpose) => expected.includes(purpose))
      .map((purpose) => ({ purpose, rows: rows.filter((row) => purposeOf(row.consumer) === purpose) }))
      .map(({ purpose, rows: matched }) => {
        const ready = (row: (typeof rows)[number]) =>
          row.invalidation_reason === null &&
          (binding.intent === 'RENEW_ACTIVE' || row.baseline_result_json !== null) &&
          row.candidate_result_json !== null &&
          ![row.baseline_result_json, row.candidate_result_json].some(
            (json) => json !== null && typeof (JSON.parse(json) as { failureCode?: unknown }).failureCode === 'string',
          );
        return {
          purpose,
          trainingReady: matched.filter((row) => row.split === 'TRAINING' && ready(row)).length,
          verificationReady: matched.filter((row) => row.split === 'VERIFICATION' && ready(row)).length,
          failureCount: matched.filter(
            (row) =>
              row.invalidation_reason !== null ||
              [row.baseline_result_json, row.candidate_result_json].some(
                (json) => json !== null && typeof (JSON.parse(json) as { failureCode?: unknown }).failureCode === 'string',
              ),
          ).length,
        };
      });
  }

  freezeModelRouteEvaluation(input: Parameters<EvolutionRepository['freezeModelRouteEvaluation']>[0]): void {
    this.reserveEvaluationSlot();
    const payloadDigest = behaviorPolicyDigest(input.candidateBundle);
    const purposes = [...new Set(input.units.map((unit) => unit.purpose))];
    if (input.intent === 'NEW_CANDIDATE')
      this.db.run(
        `INSERT INTO ev_candidates (
         candidate_id, programme_id, parent_candidate_id, target, bundle_json, payload_digest,
         training_evaluation_id, prediction_json, rationale_code, binding_json,
         producer_version, created_at_ms, proposal_expires_at_ms
       ) VALUES (?, ?, ?, 'SAPILUME_LLM_ROUTE_V1', ?, ?, ?, ?, ?, ?, 'p4-05', ?, ?)`,
        input.candidateId,
        input.programmeId,
        input.baselineCandidateId,
        JSON.stringify(input.candidateBundle),
        payloadDigest,
        input.evaluationId,
        JSON.stringify({ objective: 'QUALITY', purposes }),
        'USER_REQUESTED_ROUTE_COMPARISON',
        JSON.stringify({
          baselineProfile: input.baselineProfile,
          candidateProfile: input.candidateProfile,
          trainingDependencies: input.trainingDependencies,
          trainingValidUntilMs: input.trainingValidUntilMs,
        }),
        input.nowMs,
        Math.min(input.validUntilMs, input.nowMs + 7 * 86_400_000),
      );
    this.db.run(
      `INSERT INTO ev_evaluations (
         evaluation_id, programme_id, mode, intent, target, candidate_id, baseline_candidate_id,
         state, metric_version, valid_until_ms, restore_epoch, activation_precondition_json,
         execution_binding_json, input_validity_json, created_at_ms, updated_at_ms
       ) VALUES (?, ?, 'OFFLINE', ?, 'SAPILUME_LLM_ROUTE_V1', ?, ?,
         'QUEUED', ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.evaluationId,
      input.programmeId,
      input.intent,
      input.candidateId,
      input.baselineCandidateId,
      input.intent === 'RENEW_ACTIVE' ? 'MODEL_ROUTE_ACCEPTABILITY_V1' : 'MODEL_ROUTE_V1',
      input.validUntilMs,
      input.restoreEpoch,
      JSON.stringify({
        candidateId: input.baselineCandidateId,
        evaluationId: input.baselineEvaluationId,
        ...(input.suspendedEvaluationId === undefined ? {} : { suspendedEvaluationId: input.suspendedEvaluationId }),
        policyRevision: input.baselinePolicyRevision,
        activationRevision: input.activationRevision,
        bundle: input.baselineBundle,
        baselineProfile: input.baselineProfile,
        contextPolicy: input.baselineBundle.context,
        budgetPercent: input.baselineBundle.context.optionalBudgetPercent,
      }),
      JSON.stringify({ candidateProfile: input.candidateProfile, purposes, cognitionPromptVersion: COGNITION_PROMPT_VERSION }),
      JSON.stringify({ purposes }),
      input.nowMs,
      input.nowMs,
    );
    insertModelRouteUnits(this.db, input.evaluationId, input.intent, input.units);
    for (const dependency of input.dependencies) {
      this.db.run(
        `INSERT OR IGNORE INTO ev_dependencies (evaluation_id, owner, ref_kind, ref_id, ref_generation)
         VALUES (?, ?, ?, ?, ?)`,
        input.evaluationId,
        dependency.owner,
        dependency.refKind,
        dependency.refId,
        dependency.refGeneration,
      );
    }
    const firstQaOrdinal = input.units.findIndex((unit) => unit.purpose === 'EVIDENCE_ANSWER');
    this.db.run(
      `INSERT INTO ev_work (
         work_id, evaluation_id, kind, state, next_due_at_ms, created_at_ms,
         next_step, current_unit_ordinal
       ) VALUES (?, ?, 'EVALUATION', 'PENDING', ?, ?, ?, ?)`,
      `evaluation:${input.evaluationId}`,
      input.evaluationId,
      input.nowMs,
      input.nowMs,
      firstQaOrdinal === 0 ? 'SELECT' : input.intent === 'RENEW_ACTIVE' ? 'CG_CANDIDATE' : 'CG_BASELINE',
      0,
    );
    this.advanceCommandGeneration(input.programmeId);
  }
}
