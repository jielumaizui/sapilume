import { createHash } from 'node:crypto';
import type { EvolutionDependency } from '../../modules/evolution/evolution-persistence-contract.js';
import type { CognitionGuidanceUnit } from '../../modules/evolution/cognition-guidance-cut.js';
import {
  BehaviorPolicyBundleSchema,
  behaviorPolicyDigest,
  nextBehaviorPolicyBundle,
  type BehaviorPolicyBundle,
} from '../../modules/evolution/behavior-policy.js';
import { SqliteEvolutionRepositoryLifecycle } from './evolution-repository-lifecycle.js';

export class SqliteEvolutionRepositoryGuidance extends SqliteEvolutionRepositoryLifecycle {
  protected nextEvaluationUnit(
    evaluationId: string,
    ordinal: number,
    intent: string,
    shadow = false,
  ): {
    readonly ordinal: number;
    readonly step: 'SELECT' | 'CG_BASELINE' | 'CG_CANDIDATE';
  } | null {
    const shadowCondition = shadow
      ? `AND json_extract(unit.refs_json, '$.terminalAtMs') IS NOT NULL
         AND unit.invalidation_reason IS NULL AND unit.candidate_result_json IS NULL`
      : '';
    const next = this.db.get<{ ordinal: number; consumer: string | null; target: string }>(
      `SELECT unit.ordinal, json_extract(unit.refs_json, '$.consumer') AS consumer, evaluation.target
       FROM ev_evaluation_units AS unit
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = unit.evaluation_id
       WHERE unit.evaluation_id = ? AND unit.ordinal > ?
         AND json_extract(unit.refs_json, '$.consumer') IS NOT 'CG_RETRY'
         AND json_extract(unit.refs_json, '$.consumer') IS NOT 'NUDGE'
         ${shadowCondition}
       ORDER BY unit.ordinal LIMIT 1`,
      evaluationId,
      ordinal,
    );
    if (next === undefined) return null;
    return {
      ordinal: next.ordinal,
      step:
        (next.consumer === null && next.target === 'COGNITION_GUIDANCE_V1') ||
        next.consumer === 'CG_GUIDANCE' ||
        next.consumer === 'MODEL_ROUTE_INTERPRETATION' ||
        next.consumer === 'MODEL_ROUTE_CONSOLIDATION'
          ? intent === 'RENEW_ACTIVE'
            ? 'CG_CANDIDATE'
            : 'CG_BASELINE'
          : 'SELECT',
    };
  }

  workClaimCurrent(workId: string, claimToken: string, nowMs: number): boolean {
    if (!this.settings.read().canLearn) return false;
    return (
      this.db.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM ev_work AS work
       LEFT JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = work.evaluation_id
       LEFT JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = work.learning_attempt_id
       JOIN ev_programme AS programme ON programme.programme_id = COALESCE(evaluation.programme_id, learning.programme_id)
       WHERE work.work_id = ? AND work.state = 'CLAIMED' AND work.claim_token = ?
         AND work.lease_until_ms > ? AND ((work.kind = 'CAPABILITY_BUILD' AND (learning.evaluation_id IS NULL OR EXISTS (
           SELECT 1 FROM ev_evaluations AS capability_evaluation WHERE capability_evaluation.evaluation_id = learning.evaluation_id
             AND capability_evaluation.valid_until_ms > ? AND capability_evaluation.state = 'PROPOSING')))
           OR (work.kind != 'CAPABILITY_BUILD' AND evaluation.valid_until_ms > ?)) AND
           ((work.kind = 'CAPABILITY_BUILD' AND learning.state = 'BUILDING') OR
            (work.kind = 'PROPOSAL' AND evaluation.mode = 'OFFLINE' AND evaluation.state = 'PROPOSING') OR
            (work.kind = 'EVALUATION' AND evaluation.mode = 'OFFLINE' AND evaluation.state = 'QUEUED') OR
            (evaluation.mode = 'SHADOW' AND evaluation.state = 'AWAITING_JUDGMENT'))
         AND COALESCE(evaluation.restore_epoch, learning.restore_epoch) = (SELECT restore_epoch FROM sl_schema_metadata WHERE
           metadata_id = 1)
         AND (work.kind = 'CAPABILITY_BUILD' OR evaluation.mode <> 'SHADOW' OR EXISTS (
           SELECT 1 FROM ev_observations AS observation
           JOIN ev_policy_state AS policy ON policy.slot_kind = 'BEHAVIOR_POLICY' AND policy.slot_id = 'default' AND
             policy.programme_id = evaluation.programme_id
           WHERE observation.evaluation_id = evaluation.evaluation_id
             AND observation.kind = 'SHADOW' AND observation.state = 'OBSERVING'
             AND observation.ends_at_ms > ? AND policy.revision = observation.baseline_policy_revision
             AND policy.active_candidate_id IS observation.baseline_candidate_id
             AND policy.active_evaluation_id IS observation.baseline_evaluation_id))`,
        workId,
        claimToken,
        nowMs,
        nowMs,
        nowMs,
        nowMs,
      )?.count === 1
    );
  }

  freezeCognitionGuidanceEvaluation(input: {
    readonly evaluationId: string;
    readonly programmeId: string;
    readonly nowMs: number;
    readonly analysisDay: string;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
    readonly baselineCandidateId: string | null;
    readonly baselineEvaluationId: string | null;
    readonly baselinePolicyRevision: number;
    readonly baselineBundle: BehaviorPolicyBundle;
    readonly contextQaEvaluationId: string | null;
    readonly profileBindingDigest: string;
    readonly userMaxRounds: number;
    readonly units: readonly CognitionGuidanceUnit[];
    readonly dependencies: readonly EvolutionDependency[];
  }): void {
    this.reserveEvaluationSlot();
    this.db.run(
      `INSERT INTO ev_evaluations (
         evaluation_id, programme_id, mode, intent, target, candidate_id, baseline_candidate_id,
         state, metric_version, valid_until_ms, restore_epoch, activation_precondition_json,
         execution_binding_json, input_validity_json, created_at_ms, updated_at_ms
       ) VALUES (?, ?, 'OFFLINE', 'NEW_CANDIDATE', 'COGNITION_GUIDANCE_V1', NULL, ?,
                 'PROPOSING', 'COGNITION_GUIDANCE_V1', ?, ?, ?, ?, '{}', ?, ?)`,
      input.evaluationId,
      input.programmeId,
      input.baselineCandidateId,
      input.validUntilMs,
      input.restoreEpoch,
      JSON.stringify({
        candidateId: input.baselineCandidateId,
        evaluationId: input.baselineEvaluationId,
        policyRevision: input.baselinePolicyRevision,
        bundle: input.baselineBundle,
      }),
      JSON.stringify({
        contextQaEvaluationId: input.contextQaEvaluationId,
        profileBindingDigest: input.profileBindingDigest,
        userMaxRounds: input.userMaxRounds,
      }),
      input.nowMs,
      input.nowMs,
    );
    for (const [ordinal, unit] of input.units.entries()) {
      this.db.run(
        `INSERT INTO ev_evaluation_units (evaluation_id, ordinal, unit_id, group_id, split, refs_json, blind_left_arm)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        input.evaluationId,
        ordinal,
        String(unit.signalId),
        unit.groupId,
        unit.split,
        JSON.stringify({
          commandId: unit.commandId,
          sourceId: unit.sourceId,
          sourceRevisionId: unit.sourceRevisionId,
          successorRevisionId: unit.successorRevisionId,
          originalOperationId: unit.originalOperationId,
          expiresAtMs: unit.expiresAtMs,
        }),
        createHash('sha256')
          .update(JSON.stringify([input.evaluationId, unit.signalId]))
          .digest()[0]! %
          2 ===
          0
          ? 'BASELINE'
          : 'CANDIDATE',
      );
    }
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
    this.db.run(
      `INSERT INTO ev_work (work_id, evaluation_id, kind, state, next_step, next_due_at_ms, created_at_ms)
       VALUES (?, ?, 'PROPOSAL', 'PENDING', 'PROPOSAL', ?, ?)`,
      `proposal:${input.evaluationId}`,
      input.evaluationId,
      input.nowMs,
      input.nowMs,
    );
    this.db.run(
      'UPDATE ev_programme SET last_analysis_day = ?, last_analysis_unit_count = ? WHERE programme_id = ?',
      input.analysisDay,
      input.units.length,
      input.programmeId,
    );
    this.advanceCommandGeneration(input.programmeId);
  }

  guidanceProposalStep(workId: string, claimToken: string, nowMs: number) {
    if (!this.workClaimCurrent(workId, claimToken, nowMs)) return null;
    const row = this.db.get<{
      evaluationId: string;
      programmeId: string;
      baselineCandidateId: string | null;
      baselineJson: string;
      validUntilMs: number;
    }>(
      `SELECT evaluation.evaluation_id AS evaluationId, evaluation.programme_id AS programmeId,
              evaluation.baseline_candidate_id AS baselineCandidateId,
              evaluation.activation_precondition_json AS baselineJson,
              evaluation.valid_until_ms AS validUntilMs
       FROM ev_work AS work JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = work.evaluation_id
       WHERE work.work_id = ? AND work.claim_token = ? AND work.kind = 'PROPOSAL'
         AND work.next_step = 'PROPOSAL' AND evaluation.target = 'COGNITION_GUIDANCE_V1'
         AND evaluation.state = 'PROPOSING'`,
      workId,
      claimToken,
    );
    if (row === undefined) return null;
    const baseline = JSON.parse(row.baselineJson) as { bundle: unknown };
    return { ...row, baselineBundle: BehaviorPolicyBundleSchema.parse(baseline.bundle) };
  }

  trainingGuidanceUnits(evaluationId: string) {
    return this.db
      .all<{ unitId: string; groupId: string; refsJson: string }>(
        `SELECT unit_id AS unitId, group_id AS groupId, refs_json AS refsJson
         FROM ev_evaluation_units WHERE evaluation_id = ? AND split = 'TRAINING'
         ORDER BY ordinal LIMIT 8`,
        evaluationId,
      )
      .map((row) => {
        const refs = JSON.parse(row.refsJson) as {
          commandId: string;
          sourceId: string;
          sourceRevisionId: string;
          successorRevisionId: string;
          originalOperationId: string;
          expiresAtMs: number;
        };
        return { signalId: row.unitId, groupId: row.groupId, ...refs };
      });
  }

  settleGuidanceProposal(input: {
    readonly workId: string;
    readonly claimToken: string;
    readonly evaluationId: string;
    readonly programmeId: string;
    readonly candidateId: string;
    readonly parentCandidateId: string | null;
    readonly bundle: BehaviorPolicyBundle;
    readonly prediction: string;
    readonly risk: string;
    readonly rationale: string;
    readonly issueFamily: string;
    readonly signalIds: readonly string[];
    readonly profileId: string;
    readonly profileGeneration: number;
    readonly destinationFingerprint: string;
    readonly nowMs: number;
  }): boolean {
    return this.db.transaction(() => {
      if (!this.workClaimCurrent(input.workId, input.claimToken, input.nowMs)) return false;
      const evaluation = this.db.get<{ valid_until_ms: number; baseline_candidate_id: string | null }>(
        `SELECT valid_until_ms, baseline_candidate_id FROM ev_evaluations
         WHERE evaluation_id = ? AND programme_id = ? AND state = 'PROPOSING' AND target = 'COGNITION_GUIDANCE_V1'`,
        input.evaluationId,
        input.programmeId,
      );
      if (evaluation === undefined || evaluation.valid_until_ms <= input.nowMs || evaluation.baseline_candidate_id !== input.parentCandidateId) return false;
      const work = this.db.get<{ kind: string; next_step: string }>(
        'SELECT kind, next_step FROM ev_work WHERE work_id = ? AND evaluation_id = ? AND claim_token = ?',
        input.workId,
        input.evaluationId,
        input.claimToken,
      );
      if (work?.kind !== 'PROPOSAL' || work.next_step !== 'PROPOSAL') return false;
      const attempts = this.db.all<{ state: string }>(
        `SELECT state FROM ev_model_attempts WHERE work_id = ?
         AND arm = 'PROPOSAL' AND call_kind = 'GUIDANCE_PROPOSAL' ORDER BY ordinal`,
        input.workId,
      );
      if (attempts.length === 0 || attempts.at(-1)?.state !== 'COMPLETED' || attempts.some((attempt) => !['COMPLETED', 'FAILED'].includes(attempt.state)))
        return false;
      this.reserveCandidateSlot();
      const bundle = nextBehaviorPolicyBundle(BehaviorPolicyBundleSchema.parse(input.bundle));
      this.db.run(
        `INSERT INTO ev_candidates (
           candidate_id, programme_id, parent_candidate_id, target, bundle_json, payload_digest,
           training_evaluation_id, prediction_json, rationale_code, binding_json,
           producer_version, created_at_ms, proposal_expires_at_ms
         ) VALUES (?, ?, ?, 'COGNITION_GUIDANCE_V1', ?, ?, ?, ?, ?, ?, 'COGNITION_GUIDANCE_V1', ?, ?)`,
        input.candidateId,
        input.programmeId,
        input.parentCandidateId,
        JSON.stringify(bundle),
        behaviorPolicyDigest(bundle),
        input.evaluationId,
        JSON.stringify({ kind: 'NOT_ESTIMATED', statement: input.prediction }),
        input.rationale,
        JSON.stringify({
          issueFamily: input.issueFamily,
          risk: input.risk,
          signalIds: input.signalIds,
          profileId: input.profileId,
          profileGeneration: input.profileGeneration,
          destinationFingerprint: input.destinationFingerprint,
        }),
        input.nowMs,
        evaluation.valid_until_ms,
      );
      const changed = this.db.run(
        `UPDATE ev_evaluations SET candidate_id = ?, state = 'QUEUED', revision = revision + 1, updated_at_ms = ?
         WHERE evaluation_id = ? AND state = 'PROPOSING'`,
        input.candidateId,
        input.nowMs,
        input.evaluationId,
      ).changes;
      if (changed !== 1) throw new Error('EVOLUTION_PROPOSAL_STALE');
      this.db.run(
        `UPDATE ev_work SET state = 'COMPLETED', claim_token = NULL, lease_until_ms = NULL
         WHERE work_id = ? AND state = 'CLAIMED' AND claim_token = ?`,
        input.workId,
        input.claimToken,
      );
      this.db.run(
        `INSERT INTO ev_work (work_id, evaluation_id, kind, state, next_step, next_due_at_ms, created_at_ms)
         VALUES (?, ?, 'EVALUATION', 'PENDING', 'CG_BASELINE', ?, ?)`,
        `evaluation:${input.evaluationId}`,
        input.evaluationId,
        input.nowMs,
        input.nowMs,
      );
      return true;
    });
  }

  finishGuidanceProposal(input: {
    readonly workId: string;
    readonly claimToken: string;
    readonly evaluationId: string;
    readonly state: 'NO_CANDIDATE' | 'INSUFFICIENT';
    readonly reasonCode: string;
    readonly nowMs: number;
  }): boolean {
    return this.db.transaction(() => {
      if (!this.workClaimCurrent(input.workId, input.claimToken, input.nowMs)) return false;
      const unsettled = this.db.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM ev_model_attempts
         WHERE work_id = ? AND state IN ('RESERVED', 'SENT')`,
        input.workId,
      )?.count;
      if (unsettled !== 0) return false;
      const work = this.db.get<{ evaluation_id: string }>(
        `SELECT evaluation_id FROM ev_work WHERE work_id = ? AND state = 'CLAIMED' AND claim_token = ? AND kind = 'PROPOSAL'`,
        input.workId,
        input.claimToken,
      );
      if (work?.evaluation_id !== input.evaluationId) return false;
      const changed = this.db.run(
        `UPDATE ev_evaluations SET state = ?, result_json = ?, revision = revision + 1, updated_at_ms = ?
         WHERE evaluation_id = ? AND state = 'PROPOSING' AND target = 'COGNITION_GUIDANCE_V1'`,
        input.state,
        JSON.stringify({ reasonCode: input.reasonCode }),
        input.nowMs,
        input.evaluationId,
      ).changes;
      if (changed !== 1) return false;
      this.db.run(
        `UPDATE ev_work SET state = 'COMPLETED', claim_token = NULL, lease_until_ms = NULL
         WHERE work_id = ? AND state = 'CLAIMED' AND claim_token = ?`,
        input.workId,
        input.claimToken,
      );
      return true;
    });
  }

  cognitionEvaluationStep(workId: string, claimToken: string, nowMs: number) {
    if (!this.workClaimCurrent(workId, claimToken, nowMs)) return null;
    const row = this.db.get<{
      evaluationId: string;
      programmeId: string;
      ordinal: number;
      roundNo: number;
      nextStep: 'CG_BASELINE' | 'CG_CANDIDATE' | 'CG_SETTLE';
      unitId: string | null;
      refsJson: string | null;
      baselineJson: string;
      candidateJson: string;
      payloadDigest: string;
      validUntilMs: number;
      mode: 'OFFLINE' | 'SHADOW';
      sourceEvaluationId: string | null;
      intent: 'NEW_CANDIDATE' | 'RENEW_ACTIVE' | 'REQUALIFY_SUSPENDED';
      target: string;
      candidateProfileId: string | null;
      candidateProfileGeneration: number | null;
      baselineProfileId: string | null;
      baselineProfileGeneration: number | null;
      consumer: string | null;
    }>(
      `SELECT evaluation.evaluation_id AS evaluationId, evaluation.programme_id AS programmeId,
              work.current_unit_ordinal AS ordinal, work.cg_round_no AS roundNo, work.next_step AS nextStep,
              unit.unit_id AS unitId, unit.refs_json AS refsJson,
              evaluation.activation_precondition_json AS baselineJson,
              candidate.bundle_json AS candidateJson, candidate.payload_digest AS payloadDigest,
              evaluation.valid_until_ms AS validUntilMs, evaluation.mode, evaluation.intent,
              evaluation.target,
              json_extract(evaluation.execution_binding_json, '$.candidateProfile.profileId') AS candidateProfileId,
              json_extract(evaluation.execution_binding_json, '$.candidateProfile.generation') AS candidateProfileGeneration,
              json_extract(evaluation.activation_precondition_json, '$.baselineProfile.profileId') AS baselineProfileId,
              json_extract(evaluation.activation_precondition_json, '$.baselineProfile.generation') AS baselineProfileGeneration,
              json_extract(unit.refs_json, '$.consumer') AS consumer,
              json_extract(evaluation.execution_binding_json, '$.sourceEvaluationId') AS sourceEvaluationId
       FROM ev_work AS work JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = work.evaluation_id
       JOIN ev_candidates AS candidate ON candidate.candidate_id = evaluation.candidate_id
       LEFT JOIN ev_evaluation_units AS unit ON unit.evaluation_id = evaluation.evaluation_id
         AND unit.ordinal = work.current_unit_ordinal
       WHERE work.work_id = ? AND work.claim_token = ? AND work.kind = 'EVALUATION'
         AND (evaluation.target IN ('COGNITION_GUIDANCE_V1', 'SAPILUME_LLM_ROUTE_V1') OR
              (evaluation.target = 'CONTEXT_SELECTION_V1' AND evaluation.intent IN ('RENEW_ACTIVE', 'REQUALIFY_SUSPENDED')
               AND (work.next_step = 'CG_SETTLE' OR json_extract(unit.refs_json, '$.consumer') IN
                 ('CG_GUIDANCE', 'MODEL_ROUTE_INTERPRETATION', 'MODEL_ROUTE_CONSOLIDATION'))))
         AND ((evaluation.mode = 'OFFLINE' AND evaluation.state = 'QUEUED') OR
              (evaluation.mode = 'SHADOW' AND evaluation.state = 'AWAITING_JUDGMENT'))
         AND (evaluation.mode = 'OFFLINE' OR json_extract(unit.refs_json, '$.terminalAtMs') IS NOT NULL)
         AND work.next_step IN ('CG_BASELINE', 'CG_CANDIDATE', 'CG_SETTLE')`,
      workId,
      claimToken,
    );
    if (row === undefined) return null;
    const candidate = BehaviorPolicyBundleSchema.parse(JSON.parse(row.candidateJson));
    if (behaviorPolicyDigest(candidate) !== row.payloadDigest) throw new Error('EVOLUTION_COGNITION_CANDIDATE_CORRUPT');
    const baseline = BehaviorPolicyBundleSchema.parse((JSON.parse(row.baselineJson) as { bundle: unknown }).bundle);
    const originalOperationId = row.refsJson === null ? null : (JSON.parse(row.refsJson) as { originalOperationId: string }).originalOperationId;
    if (row.nextStep !== 'CG_SETTLE' && (row.unitId === null || originalOperationId === null)) throw new Error('EVOLUTION_COGNITION_UNIT_MISSING');
    return {
      evaluationId: row.evaluationId,
      programmeId: row.programmeId,
      ordinal: row.ordinal,
      roundNo: row.roundNo,
      nextStep: row.nextStep,
      unitId: row.unitId,
      originalOperationId,
      baselineGuidance: baseline.cognition.guidanceText,
      candidateGuidance: candidate.cognition.guidanceText,
      baselineMaxRetryRounds: baseline.cognition.maxRetryRounds,
      candidateMaxRetryRounds: candidate.cognition.maxRetryRounds,
      validUntilMs: row.validUntilMs,
      mode: row.mode,
      sourceEvaluationId: row.sourceEvaluationId,
      intent: row.intent,
      target: row.target,
      consumer: row.consumer,
      baselineProfileRef:
        row.baselineProfileId === null || row.baselineProfileGeneration === null
          ? null
          : { profileId: row.baselineProfileId, generation: row.baselineProfileGeneration },
      candidateProfileRef:
        row.candidateProfileId === null || row.candidateProfileGeneration === null
          ? null
          : { profileId: row.candidateProfileId, generation: row.candidateProfileGeneration },
    };
  }

  continueCognitionPreviewRound(input: {
    readonly workId: string;
    readonly claimToken: string;
    readonly evaluationId: string;
    readonly ordinal: number;
    readonly arm: 'BASELINE' | 'CANDIDATE';
    readonly roundNo: number;
    readonly nextDueAtMs: number;
    readonly nowMs: number;
  }): boolean {
    return this.db.transaction(() => {
      if (!this.workClaimCurrent(input.workId, input.claimToken, input.nowMs) || input.roundNo >= 3) return false;
      const nextStep = input.arm === 'BASELINE' ? 'CG_BASELINE' : 'CG_CANDIDATE';
      const unsettled = this.db.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM ev_model_attempts WHERE work_id = ? AND state IN ('RESERVED', 'SENT')`,
        input.workId,
      )?.count;
      if (unsettled !== 0) return false;
      return (
        this.db.run(
          `UPDATE ev_work SET state = 'PENDING', claim_token = NULL, lease_until_ms = NULL,
             cg_round_no = cg_round_no + 1, next_due_at_ms = ?
           WHERE work_id = ? AND evaluation_id = ? AND state = 'CLAIMED' AND claim_token = ?
             AND current_unit_ordinal = ? AND next_step = ? AND cg_round_no = ?`,
          input.nextDueAtMs,
          input.workId,
          input.evaluationId,
          input.claimToken,
          input.ordinal,
          nextStep,
          input.roundNo,
        ).changes === 1
      );
    });
  }

  saveCognitionPreview(input: {
    readonly workId: string;
    readonly claimToken: string;
    readonly evaluationId: string;
    readonly ordinal: number;
    readonly arm: 'BASELINE' | 'CANDIDATE';
    readonly resultJson: string | null;
    readonly reasonCode: string | null;
    readonly nowMs: number;
  }): boolean {
    return this.db.transaction(() => {
      if (!this.workClaimCurrent(input.workId, input.claimToken, input.nowMs)) return false;
      if (input.resultJson === null && input.reasonCode === null) return false;
      if (input.resultJson !== null && Buffer.byteLength(input.resultJson, 'utf8') > 32_768) return false;
      const expectedStep = input.arm === 'BASELINE' ? 'CG_BASELINE' : 'CG_CANDIDATE';
      const work = this.db.get<{
        current_unit_ordinal: number;
        next_step: string;
        mode: 'OFFLINE' | 'SHADOW';
        intent: 'NEW_CANDIDATE' | 'RENEW_ACTIVE' | 'REQUALIFY_SUSPENDED';
        target: string;
      }>(
        `SELECT work.current_unit_ordinal, work.next_step, evaluation.mode, evaluation.intent, evaluation.target
         FROM ev_work AS work JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = work.evaluation_id
         WHERE work.work_id = ? AND work.evaluation_id = ? AND work.claim_token = ?`,
        input.workId,
        input.evaluationId,
        input.claimToken,
      );
      if (work?.current_unit_ordinal !== input.ordinal || work.next_step !== expectedStep) return false;
      const resultColumn = input.arm === 'BASELINE' ? 'baseline_result_json' : 'candidate_result_json';
      if (
        this.db.run(
          `UPDATE ev_evaluation_units SET ${resultColumn} = ?, invalidation_reason = COALESCE(invalidation_reason, ?)
           WHERE evaluation_id = ? AND ordinal = ? AND ${resultColumn} IS NULL`,
          input.resultJson,
          input.reasonCode,
          input.evaluationId,
          input.ordinal,
        ).changes !== 1
      )
        return false;
      if (input.reasonCode !== null) {
        if (work.mode === 'SHADOW') return this.advanceGuidancePreviewWork(input, true);
        if (work.intent === 'RENEW_ACTIVE' && work.target !== 'SAPILUME_LLM_ROUTE_V1') return this.advanceGuidancePreviewWork(input, false);
        if (
          this.db.run(
            `UPDATE ev_evaluations SET state = 'INSUFFICIENT', result_json = ?, revision = revision + 1, updated_at_ms = ?
             WHERE evaluation_id = ? AND state = 'QUEUED' AND target IN ('COGNITION_GUIDANCE_V1', 'SAPILUME_LLM_ROUTE_V1')`,
            JSON.stringify({ reasonCode: input.reasonCode }),
            input.nowMs,
            input.evaluationId,
          ).changes !== 1
        )
          return false;
        return (
          this.db.run(
            `UPDATE ev_work SET state = 'COMPLETED', claim_token = NULL, lease_until_ms = NULL
             WHERE work_id = ? AND state = 'CLAIMED' AND claim_token = ?`,
            input.workId,
            input.claimToken,
          ).changes === 1
        );
      }
      if (work.mode === 'SHADOW' && input.arm === 'CANDIDATE') return this.advanceGuidancePreviewWork(input, true);
      if (work.intent === 'RENEW_ACTIVE' && work.target !== 'SAPILUME_LLM_ROUTE_V1' && input.arm === 'CANDIDATE')
        return this.advanceGuidancePreviewWork(input, false);
      const next = input.arm === 'BASELINE' ? null : this.nextEvaluationUnit(input.evaluationId, input.ordinal, work.intent);
      return (
        this.db.run(
          `UPDATE ev_work SET state = 'PENDING', claim_token = NULL, lease_until_ms = NULL,
             current_unit_ordinal = ?, next_step = ?, cg_round_no = 1, next_due_at_ms = ?, wait_reason = NULL
           WHERE work_id = ? AND state = 'CLAIMED' AND claim_token = ?`,
          next?.ordinal ?? input.ordinal,
          input.arm === 'BASELINE'
            ? 'CG_CANDIDATE'
            : (next?.step ??
                (work.target === 'SAPILUME_LLM_ROUTE_V1' ||
                this.db.get(
                  `SELECT 1 FROM ev_evaluations WHERE evaluation_id = ?
                AND json_extract(execution_binding_json, '$.candidateProfile.profileId') IS NOT NULL`,
                  input.evaluationId,
                ) !== undefined
                  ? 'SETTLE'
                  : 'CG_SETTLE')),
          input.nowMs,
          input.workId,
          input.claimToken,
        ).changes === 1
      );
    });
  }

  private advanceGuidancePreviewWork(
    input: {
      readonly workId: string;
      readonly claimToken: string;
      readonly evaluationId: string;
      readonly ordinal: number;
      readonly nowMs: number;
    },
    completeAtEnd: boolean,
  ): boolean {
    const work = this.db.get<{ intent: string; target: string; route: string | null }>(
      `SELECT evaluation.intent, evaluation.target,
         json_extract(evaluation.execution_binding_json, '$.candidateProfile.profileId') AS route
       FROM ev_evaluations AS evaluation WHERE evaluation.evaluation_id = ?`,
      input.evaluationId,
    );
    if (work === undefined) return false;
    const next = this.nextEvaluationUnit(input.evaluationId, input.ordinal, work.intent, work.target === 'COGNITION_GUIDANCE_V1' && completeAtEnd);
    const endStep = work.route !== null || work.target === 'SAPILUME_LLM_ROUTE_V1' ? 'SETTLE' : 'CG_SETTLE';
    return (
      this.db.run(
        `UPDATE ev_work SET state = ?, claim_token = NULL, lease_until_ms = NULL,
           current_unit_ordinal = ?, next_step = ?, cg_round_no = 1, next_due_at_ms = ?
         WHERE work_id = ? AND state = 'CLAIMED' AND claim_token = ?`,
        next === null && completeAtEnd ? 'COMPLETED' : 'PENDING',
        next?.ordinal ?? input.ordinal,
        next?.step ?? endStep,
        input.nowMs,
        input.workId,
        input.claimToken,
      ).changes === 1
    );
  }

  settleCognitionPreviews(workId: string, claimToken: string, evaluationId: string, nowMs: number): boolean {
    return this.db.transaction(() => {
      if (!this.workClaimCurrent(workId, claimToken, nowMs)) return false;
      const work = this.db.get<{ next_step: string; evaluation_id: string; intent: string; target: string }>(
        `SELECT work.next_step, work.evaluation_id, evaluation.intent, evaluation.target FROM ev_work AS work
         JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = work.evaluation_id WHERE work.work_id = ?`,
        workId,
      );
      if (work?.next_step !== 'CG_SETTLE' || work.evaluation_id !== evaluationId) return false;
      const rows = this.db.all<{
        split: 'TRAINING' | 'VERIFICATION';
        consumer: string | null;
        baseline_result_json: string | null;
        candidate_result_json: string | null;
        invalidation_reason: string | null;
      }>(
        `SELECT split, json_extract(refs_json, '$.consumer') AS consumer,
                baseline_result_json, candidate_result_json, invalidation_reason
         FROM ev_evaluation_units WHERE evaluation_id = ? AND
           (json_extract(refs_json, '$.consumer') = 'CG_GUIDANCE' OR
            (SELECT target FROM ev_evaluations WHERE evaluation_id = ?) = 'COGNITION_GUIDANCE_V1' OR
            json_extract(refs_json, '$.consumer') IN ('MODEL_ROUTE_INTERPRETATION', 'MODEL_ROUTE_CONSOLIDATION'))
         ORDER BY ordinal`,
        evaluationId,
        evaluationId,
      );
      const renewal = work.intent === 'RENEW_ACTIVE';
      const trainingReady = rows.filter((row) => row.split === 'TRAINING' && row.baseline_result_json !== null && row.candidate_result_json !== null).length;
      const verificationReady = rows.filter(
        (row) => row.split === 'VERIFICATION' && (renewal || row.baseline_result_json !== null) && row.candidate_result_json !== null,
      ).length;
      const reasons = [...new Set(rows.map((row) => row.invalidation_reason).filter((reason): reason is string => reason !== null))];
      const candidateFailed = rows.some(
        (row) => row.candidate_result_json !== null && typeof (JSON.parse(row.candidate_result_json) as { failureCode?: unknown }).failureCode === 'string',
      );
      if (candidateFailed) reasons.push('MODEL_CANDIDATE_FAILED');
      const routeIncomplete =
        work.target === 'SAPILUME_LLM_ROUTE_V1' &&
        [...new Set(rows.map((row) => row.consumer))].some(
          (purpose) =>
            (!renewal &&
              rows.filter(
                (row) => row.consumer === purpose && row.split === 'TRAINING' && row.baseline_result_json !== null && row.candidate_result_json !== null,
              ).length < 8) ||
            rows.filter(
              (row) =>
                row.consumer === purpose &&
                row.split === 'VERIFICATION' &&
                (renewal || row.baseline_result_json !== null) &&
                row.candidate_result_json !== null,
            ).length < 4,
        );
      const state = candidateFailed
        ? 'FAIL'
        : routeIncomplete
          ? 'INSUFFICIENT'
          : renewal
            ? verificationReady >= 4 && verificationReady / Math.max(rows.length, 1) >= 0.8 && reasons.length === 0
              ? 'AWAITING_JUDGMENT'
              : 'INSUFFICIENT'
            : trainingReady >= 8 && verificationReady >= 4 && reasons.length === 0
              ? 'AWAITING_JUDGMENT'
              : 'INSUFFICIENT';
      const changed = this.db.run(
        `UPDATE ev_evaluations SET state = ?, result_json = ?, revision = revision + 1, updated_at_ms = ?
         WHERE evaluation_id = ? AND state = 'QUEUED'
           AND target IN ('COGNITION_GUIDANCE_V1', 'CONTEXT_SELECTION_V1', 'SAPILUME_LLM_ROUTE_V1')`,
        state,
        JSON.stringify({ trainingReady, verificationReady, total: rows.length, reasons, renewal }),
        nowMs,
        evaluationId,
      ).changes;
      if (changed !== 1) return false;
      this.db.run(
        `UPDATE ev_work SET state = 'COMPLETED', claim_token = NULL, lease_until_ms = NULL
         WHERE work_id = ? AND state = 'CLAIMED' AND claim_token = ?`,
        workId,
        claimToken,
      );
      return true;
    });
  }
}
