import { SqliteEvolutionRepositoryEvaluation } from './evolution-repository-evaluation.js';
import type { EvolutionAttemptIdentity, EvolutionRepository } from '../../modules/evolution/evolution-persistence-contract.js';
import { ModelDestinationPolicySchema } from '../../modules/user-control/user-control-contract.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';

function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export class SqliteEvolutionRepositoryAttempts extends SqliteEvolutionRepositoryEvaluation {
  claimDueModelEvaluation(nowMs: number, claimToken: string, leaseUntilMs: number): string | null {
    if (!this.settings.read().canLearn) return null;
    return this.db.transaction(() => {
      const work = this.db.get<{ work_id: string }>(
        `SELECT work.work_id FROM ev_work AS work
         JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = work.evaluation_id
         WHERE work.kind IN ('EVALUATION', 'PROPOSAL') AND work.next_step != 'LOCAL'
           AND work.state = 'PENDING' AND work.next_due_at_ms <= ?
           AND ((work.kind = 'PROPOSAL' AND evaluation.mode = 'OFFLINE' AND evaluation.state = 'PROPOSING')
             OR (work.kind = 'EVALUATION' AND evaluation.mode = 'OFFLINE' AND evaluation.state = 'QUEUED')
             OR (evaluation.mode = 'SHADOW' AND evaluation.state = 'AWAITING_JUDGMENT'
               AND EXISTS (SELECT 1 FROM ev_observations AS observation
                 WHERE observation.evaluation_id = evaluation.evaluation_id
                   AND observation.kind = 'SHADOW' AND observation.state = 'OBSERVING')))
           AND evaluation.valid_until_ms > ?
           AND evaluation.restore_epoch = (SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1)
         ORDER BY CASE evaluation.mode WHEN 'OFFLINE' THEN 0 ELSE 1 END,
                  work.next_due_at_ms, work.work_id LIMIT 1`,
        nowMs,
        nowMs,
      );
      if (work === undefined) return null;
      return this.db.run(
        `UPDATE ev_work SET state = 'CLAIMED', claim_token = ?, lease_until_ms = ?
         WHERE work_id = ? AND state = 'PENDING'`,
        claimToken,
        leaseUntilMs,
        work.work_id,
      ).changes === 1
        ? work.work_id
        : null;
    });
  }

  modelEvaluationStep(workId: string, claimToken: string, nowMs: number): ReturnType<EvolutionRepository['modelEvaluationStep']> {
    if (!this.workClaimCurrent(workId, claimToken, nowMs)) return null;
    const row = this.db.get<{
      evaluationId: string;
      programmeId: string;
      mode: 'OFFLINE' | 'SHADOW';
      intent: 'NEW_CANDIDATE' | 'RENEW_ACTIVE' | 'REQUALIFY_SUSPENDED';
      target: string;
      consumer: string | null;
      baselineProfileId: string | null;
      baselineProfileGeneration: number | null;
      candidateProfileId: string | null;
      candidateProfileGeneration: number | null;
      ordinal: number;
      nextStep: 'SELECT' | 'RERANK_BASELINE' | 'RERANK_CANDIDATE' | 'QA_BASELINE' | 'QA_CANDIDATE' | 'QUALIFY_CANDIDATE' | 'SETTLE';
      qualificationProgressJson: string | null;
      candidateBundleJson: string;
      baselineJson: string;
      validUntilMs: number;
    }>(
      `SELECT evaluation.evaluation_id AS evaluationId, evaluation.programme_id AS programmeId, evaluation.mode,
              evaluation.intent, evaluation.target, json_extract(unit.refs_json, '$.consumer') AS consumer,
              json_extract(evaluation.activation_precondition_json, '$.baselineProfile.profileId') AS baselineProfileId,
              json_extract(evaluation.activation_precondition_json, '$.baselineProfile.generation') AS baselineProfileGeneration,
              json_extract(evaluation.execution_binding_json, '$.candidateProfile.profileId') AS candidateProfileId,
              json_extract(evaluation.execution_binding_json, '$.candidateProfile.generation') AS candidateProfileGeneration,
              work.current_unit_ordinal AS ordinal, work.next_step AS nextStep,
              work.qualification_progress_json AS qualificationProgressJson,
              candidate.bundle_json AS candidateBundleJson,
              evaluation.activation_precondition_json AS baselineJson,
              evaluation.valid_until_ms AS validUntilMs
       FROM ev_work AS work
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = work.evaluation_id
       JOIN ev_candidates AS candidate ON candidate.candidate_id = evaluation.candidate_id
       LEFT JOIN ev_evaluation_units AS unit ON unit.evaluation_id = evaluation.evaluation_id
         AND unit.ordinal = work.current_unit_ordinal
       WHERE work.work_id = ? AND work.claim_token = ? AND work.state = 'CLAIMED'`,
      workId,
      claimToken,
    );
    if (row === undefined) return null;
    return {
      ...row,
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

  saveModelSelectionCut(input: Parameters<EvolutionRepository['saveModelSelectionCut']>[0]): boolean {
    return this.db.transaction(() => {
      if (!this.workClaimCurrent(input.workId, input.claimToken, input.nowMs)) return false;
      const work = this.db.get<{ evaluation_id: string; current_unit_ordinal: number; next_step: string; intent: string }>(
        `SELECT work.evaluation_id, work.current_unit_ordinal, work.next_step, evaluation.intent
         FROM ev_work AS work JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = work.evaluation_id
         WHERE work.work_id = ?`,
        input.workId,
      );
      if (work?.current_unit_ordinal !== input.ordinal || work.next_step !== 'SELECT') return false;
      const changed = this.db.run(
        `UPDATE ev_evaluation_units SET baseline_selection_json = ?, candidate_selection_json = ?,
           baseline_remaining_ms = ?, candidate_remaining_ms = ?
         WHERE evaluation_id = ? AND ordinal = ? AND baseline_selection_json IS NULL
           AND candidate_selection_json IS NULL`,
        input.baselineSelectionJson,
        input.candidateSelectionJson,
        input.baselineRemainingMs,
        input.candidateRemainingMs,
        work.evaluation_id,
        input.ordinal,
      ).changes;
      if (changed !== 1) return false;
      for (const dependency of input.dependencies) {
        this.db.run(
          `INSERT OR IGNORE INTO ev_dependencies (
             evaluation_id, owner, ref_kind, ref_id, ref_generation
           ) VALUES (?, ?, ?, ?, ?)`,
          work.evaluation_id,
          dependency.owner,
          dependency.refKind,
          dependency.refId,
          dependency.refGeneration,
        );
      }
      const released = this.db.run(
        `UPDATE ev_work SET state = 'PENDING', claim_token = NULL, lease_until_ms = NULL,
           next_step = ?, wait_reason = NULL, next_due_at_ms = ?
         WHERE work_id = ? AND state = 'CLAIMED' AND claim_token = ?`,
        work.intent === 'RENEW_ACTIVE' ? 'RERANK_CANDIDATE' : 'RERANK_BASELINE',
        input.nowMs,
        input.workId,
        input.claimToken,
      ).changes;
      if (released !== 1) throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return true;
    });
  }

  modelUnitSelections(evaluationId: string, ordinal: number): ReturnType<EvolutionRepository['modelUnitSelections']> {
    return (
      this.db.get<NonNullable<ReturnType<EvolutionRepository['modelUnitSelections']>>>(
        `SELECT unit_id AS unitId, baseline_selection_json AS baselineSelectionJson,
                candidate_selection_json AS candidateSelectionJson,
                baseline_remaining_ms AS baselineRemainingMs,
                candidate_remaining_ms AS candidateRemainingMs
         FROM ev_evaluation_units WHERE evaluation_id = ? AND ordinal = ?
           AND baseline_selection_json IS NOT NULL AND candidate_selection_json IS NOT NULL
           AND baseline_remaining_ms IS NOT NULL AND candidate_remaining_ms IS NOT NULL`,
        evaluationId,
        ordinal,
      ) ?? null
    );
  }

  saveModelRerank(input: Parameters<EvolutionRepository['saveModelRerank']>[0]): boolean {
    return this.db.transaction(() => {
      if (!this.workClaimCurrent(input.workId, input.claimToken, input.nowMs)) return false;
      const work = this.db.get<{ evaluation_id: string; current_unit_ordinal: number; next_step: string; intent: string }>(
        `SELECT work.evaluation_id, work.current_unit_ordinal, work.next_step, evaluation.intent
         FROM ev_work AS work JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = work.evaluation_id
         WHERE work.work_id = ?`,
        input.workId,
      );
      const expectedStep = input.arm === 'BASELINE' ? 'RERANK_BASELINE' : 'RERANK_CANDIDATE';
      if (work?.current_unit_ordinal !== input.ordinal || work.next_step !== expectedStep) return false;
      const selectionColumn = input.arm === 'BASELINE' ? 'baseline_selection_json' : 'candidate_selection_json';
      const remainingColumn = input.arm === 'BASELINE' ? 'baseline_remaining_ms' : 'candidate_remaining_ms';
      if (
        this.db.run(
          `UPDATE ev_evaluation_units SET ${selectionColumn} = ?, ${remainingColumn} = ?
           WHERE evaluation_id = ? AND ordinal = ?`,
          input.selectionJson,
          input.remainingMs,
          work.evaluation_id,
          input.ordinal,
        ).changes !== 1
      )
        return false;
      const changed = this.db.run(
        `UPDATE ev_work SET state = 'PENDING', claim_token = NULL, lease_until_ms = NULL,
           wait_reason = NULL, next_step = ?, next_due_at_ms = ?
         WHERE work_id = ? AND state = 'CLAIMED' AND claim_token = ?`,
        input.arm === 'BASELINE' ? 'RERANK_CANDIDATE' : work.intent === 'RENEW_ACTIVE' ? 'QA_CANDIDATE' : 'QA_BASELINE',
        input.nowMs,
        input.workId,
        input.claimToken,
      ).changes;
      if (changed !== 1) throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return true;
    });
  }

  saveModelListResult(input: Parameters<EvolutionRepository['saveModelListResult']>[0]): boolean {
    return this.db.transaction(() => {
      if (!this.workClaimCurrent(input.workId, input.claimToken, input.nowMs)) return false;
      const work = this.db.get<{ evaluation_id: string; current_unit_ordinal: number; next_step: string; intent: string }>(
        `SELECT work.evaluation_id, work.current_unit_ordinal, work.next_step, evaluation.intent
         FROM ev_work AS work JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = work.evaluation_id
         WHERE work.work_id = ?`,
        input.workId,
      );
      const expectedStep = input.arm === 'BASELINE' ? 'QA_BASELINE' : 'QA_CANDIDATE';
      if (work?.current_unit_ordinal !== input.ordinal || work.next_step !== expectedStep) return false;
      const resultColumn = input.arm === 'BASELINE' ? 'baseline_result_json' : 'candidate_result_json';
      const remainingColumn = input.arm === 'BASELINE' ? 'baseline_remaining_ms' : 'candidate_remaining_ms';
      if (
        this.db.run(
          `UPDATE ev_evaluation_units SET ${resultColumn} = ?, ${remainingColumn} = ?,
             blind_left_arm = CASE WHEN ? = 'CANDIDATE' THEN ? ELSE blind_left_arm END
           WHERE evaluation_id = ? AND ordinal = ? AND ${resultColumn} IS NULL`,
          input.resultJson,
          input.remainingMs,
          input.arm,
          input.blindLeftArm,
          work.evaluation_id,
          input.ordinal,
        ).changes !== 1
      )
        return false;
      const next = input.arm === 'CANDIDATE' ? this.nextEvaluationUnit(work.evaluation_id, input.ordinal, work.intent) : null;
      const changed = this.db.run(
        `UPDATE ev_work SET state = 'PENDING', claim_token = NULL, lease_until_ms = NULL,
           current_unit_ordinal = ?, next_step = ?, qualification_progress_json = NULL,
           wait_reason = NULL, next_due_at_ms = ?
         WHERE work_id = ? AND state = 'CLAIMED' AND claim_token = ?`,
        next?.ordinal ?? input.ordinal,
        input.arm === 'BASELINE' ? 'QA_CANDIDATE' : (next?.step ?? 'SETTLE'),
        input.nowMs,
        input.workId,
        input.claimToken,
      ).changes;
      if (changed !== 1) throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return true;
    });
  }

  modelEvaluationRows(evaluationId: string): ReturnType<EvolutionRepository['modelEvaluationRows']> {
    return this.db
      .all<{
        split: 'TRAINING' | 'VERIFICATION';
        baseline_result_json: string | null;
        candidate_result_json: string | null;
        invalidation_reason: string | null;
      }>(
        `SELECT split, baseline_result_json, candidate_result_json, invalidation_reason
         FROM ev_evaluation_units WHERE evaluation_id = ?
           AND json_extract(refs_json, '$.consumer') IS NULL ORDER BY ordinal LIMIT 100`,
        evaluationId,
      )
      .map((row) => ({
        split: row.split,
        baselineReady: row.baseline_result_json !== null,
        candidateReady: row.candidate_result_json !== null,
        reason: row.invalidation_reason,
      }));
  }

  skipModelUnit(input: Parameters<EvolutionRepository['skipModelUnit']>[0]): boolean {
    return this.db.transaction(() => {
      if (!this.workClaimCurrent(input.workId, input.claimToken, input.nowMs)) return false;
      const work = this.db.get<{ evaluation_id: string; current_unit_ordinal: number; intent: string }>(
        `SELECT work.evaluation_id, work.current_unit_ordinal, evaluation.intent FROM ev_work AS work
         JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = work.evaluation_id WHERE work.work_id = ?`,
        input.workId,
      );
      if (work?.current_unit_ordinal !== input.ordinal) return false;
      const invalidated = this.db.run(
        `UPDATE ev_evaluation_units SET invalidation_reason = ?
         WHERE evaluation_id = ? AND ordinal = ? AND invalidation_reason IS NULL`,
        input.reasonCode,
        work.evaluation_id,
        input.ordinal,
      ).changes;
      if (invalidated !== 1) throw new Error('EVOLUTION_MODEL_UNIT_STALE');
      const next = this.nextEvaluationUnit(work.evaluation_id, input.ordinal, work.intent);
      const released = this.db.run(
        `UPDATE ev_work SET state = 'PENDING', claim_token = NULL, lease_until_ms = NULL,
           current_unit_ordinal = ?, next_step = ?, qualification_progress_json = NULL,
           wait_reason = NULL, next_due_at_ms = ?
         WHERE work_id = ? AND state = 'CLAIMED' AND claim_token = ?`,
        next?.ordinal ?? input.ordinal,
        next?.step ?? 'SETTLE',
        input.nowMs,
        input.workId,
        input.claimToken,
      ).changes;
      if (released !== 1) throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return true;
    });
  }

  deferModelStep(
    workId: string,
    claimToken: string,
    reason: 'WAIT_NEXT_DAY' | 'BUDGET_CONFIGURATION_REQUIRED' | 'PERMISSION_REQUIRED',
    nowMs: number,
  ): boolean {
    return this.db.transaction(() => {
      if (!this.workClaimCurrent(workId, claimToken, nowMs)) return false;
      const row = this.db.get<{ budget_day: string | null }>(
        `SELECT programme.budget_day FROM ev_programme AS programme
         JOIN ev_evaluations AS evaluation ON evaluation.programme_id = programme.programme_id
         JOIN ev_work AS work ON work.evaluation_id = evaluation.evaluation_id
         WHERE work.work_id = ?`,
        workId,
      );
      if (row === undefined) return false;
      const nextDueAtMs =
        reason === 'BUDGET_CONFIGURATION_REQUIRED'
          ? 253_402_300_799_000
          : reason === 'PERMISSION_REQUIRED'
            ? nowMs + 60_000
            : Date.parse(`${row.budget_day !== null && row.budget_day > utcDay(nowMs) ? row.budget_day : utcDay(nowMs)}T00:00:00.000Z`) + 86_400_000;
      return (
        this.db.run(
          `UPDATE ev_work SET state = 'PENDING', claim_token = NULL, lease_until_ms = NULL,
           wait_reason = ?, next_due_at_ms = ?
         WHERE work_id = ? AND state = 'CLAIMED' AND claim_token = ?`,
          reason,
          nextDueAtMs,
          workId,
          claimToken,
        ).changes === 1
      );
    });
  }

  modelQualificationAttemptOffset(workId: string, unitKey: string): number {
    return this.db.get<{ attemptOffset: number }>(
      `SELECT COALESCE(MAX(ordinal), 0) AS attemptOffset FROM ev_model_attempts
       WHERE work_id = ? AND unit_key = ? AND arm = 'QUALIFICATION' AND call_kind = 'QA_QUALIFICATION'`,
      workId,
      unitKey,
    )!.attemptOffset;
  }

  beginModelQualification(workId: string, claimToken: string, progressJson: string, nowMs: number): boolean {
    if (!this.workClaimCurrent(workId, claimToken, nowMs)) return false;
    return (
      this.db.run(
        `UPDATE ev_work SET state = 'PENDING', claim_token = NULL, lease_until_ms = NULL,
           next_step = 'QUALIFY_CANDIDATE', qualification_progress_json = ?,
           wait_reason = NULL, next_due_at_ms = ?
         WHERE work_id = ? AND state = 'CLAIMED' AND claim_token = ?
           AND next_step = 'QA_CANDIDATE' AND qualification_progress_json IS NULL`,
        progressJson,
        nowMs,
        workId,
        claimToken,
      ).changes === 1
    );
  }

  advanceModelQualification(workId: string, claimToken: string, progressJson: string | null, nowMs: number): boolean {
    if (!this.workClaimCurrent(workId, claimToken, nowMs)) return false;
    return (
      this.db.run(
        `UPDATE ev_work SET state = 'PENDING', claim_token = NULL, lease_until_ms = NULL,
           next_step = ?, qualification_progress_json = ?, wait_reason = NULL, next_due_at_ms = ?
         WHERE work_id = ? AND state = 'CLAIMED' AND claim_token = ? AND next_step = 'QUALIFY_CANDIDATE'`,
        progressJson === null ? 'QA_CANDIDATE' : 'QUALIFY_CANDIDATE',
        progressJson,
        nowMs,
        workId,
        claimToken,
      ).changes === 1
    );
  }

  currentModelBudgetRevision(): number {
    return this.settings.read().budgetRevision;
  }

  override recoverExpiredEvaluationClaims(nowMs: number): number {
    return this.db.transaction(() => {
      const interrupted = this.db.all<{ work_id: string }>(
        `SELECT work.work_id FROM ev_work AS work
         WHERE work.kind IN ('EVALUATION', 'PROPOSAL') AND work.state = 'CLAIMED' AND work.lease_until_ms <= ?
           AND ${this.currentStepAttemptSql()}
         ORDER BY work.work_id LIMIT 100`,
        nowMs,
      );
      for (const work of interrupted) this.abandonAttemptedStep(work.work_id, nowMs);
      const unattempted = this.db.run(
        `UPDATE ev_work SET state = CASE WHEN attempts >= 2 THEN 'FAILED' ELSE 'PENDING' END,
           attempts = attempts + 1, claim_token = NULL, lease_until_ms = NULL, next_due_at_ms = ?
         WHERE kind = 'PROPOSAL' AND state = 'CLAIMED' AND lease_until_ms <= ?`,
        nowMs + 60_000,
        nowMs,
      ).changes;
      this.db.run(
        `UPDATE ev_evaluations SET state = 'INSUFFICIENT',
           result_json = '{"reasonCode":"PROPOSAL_LEASE_EXHAUSTED"}', revision = revision + 1, updated_at_ms = ?
         WHERE evaluation_id IN (SELECT evaluation_id FROM ev_work WHERE kind = 'PROPOSAL' AND state = 'FAILED')
           AND state = 'PROPOSING'`,
        nowMs,
      );
      return interrupted.length + unattempted + super.recoverExpiredEvaluationClaims(nowMs);
    });
  }

  override failEvaluationClaim(workId: string, claimToken: string, nowMs: number, errorCode: string): void {
    this.db.transaction(() => {
      const attempted = this.db.get<{ work_id: string }>(
        `SELECT work.work_id FROM ev_work AS work
         WHERE work.work_id = ? AND work.state = 'CLAIMED' AND work.claim_token = ?
           AND ${this.currentStepAttemptSql()}`,
        workId,
        claimToken,
      );
      if (attempted === undefined) super.failEvaluationClaim(workId, claimToken, nowMs, errorCode);
      else this.abandonAttemptedStep(workId, nowMs);
    });
  }

  private currentStepAttemptSql(): string {
    return `(EXISTS (
      SELECT 1 FROM ev_evaluation_units AS unit
      JOIN ev_model_attempts AS attempt ON attempt.work_id = work.work_id AND attempt.unit_key = unit.unit_id
      WHERE unit.evaluation_id = work.evaluation_id AND unit.ordinal = work.current_unit_ordinal
        AND ((work.next_step = 'SELECT' AND attempt.arm = 'SHARED' AND attempt.call_kind = 'QUERY_EMBEDDING')
          OR (work.next_step = 'RERANK_BASELINE' AND attempt.arm = 'BASELINE' AND attempt.call_kind = 'RERANK')
          OR (work.next_step = 'RERANK_CANDIDATE' AND attempt.arm = 'CANDIDATE' AND attempt.call_kind = 'RERANK')
          OR (work.next_step = 'QA_BASELINE' AND attempt.arm = 'BASELINE' AND attempt.call_kind = 'EVIDENCE_QA')
          OR (work.next_step = 'QA_CANDIDATE' AND attempt.arm = 'CANDIDATE' AND attempt.call_kind = 'EVIDENCE_QA')
          OR (work.next_step = 'CG_BASELINE' AND attempt.arm = 'BASELINE' AND attempt.call_kind IN ('CG_INTERPRETATION', 'CG_CONSOLIDATION'))
          OR (work.next_step = 'CG_CANDIDATE' AND attempt.arm = 'CANDIDATE' AND attempt.call_kind IN ('CG_INTERPRETATION', 'CG_CONSOLIDATION'))
          OR (work.next_step = 'QUALIFY_CANDIDATE' AND attempt.arm = 'QUALIFICATION' AND attempt.call_kind = 'QA_QUALIFICATION'
              AND attempt.ordinal = COALESCE(CAST(json_extract(work.qualification_progress_json, '$.attemptOrdinalOffset') AS INTEGER), 0)
                + CAST(json_extract(work.qualification_progress_json, '$.nextCaseIndex') AS INTEGER) + 1))
    ) OR (work.kind = 'PROPOSAL' AND EXISTS (
      SELECT 1 FROM ev_model_attempts AS attempt
      WHERE attempt.work_id = work.work_id AND attempt.arm = 'PROPOSAL'
        AND attempt.call_kind = 'GUIDANCE_PROPOSAL'
    )))`;
  }

  private abandonAttemptedStep(workId: string, nowMs: number): void {
    const work = this.db.get<{ evaluation_id: string; current_unit_ordinal: number; kind: string }>(
      `SELECT evaluation_id, current_unit_ordinal, kind FROM ev_work WHERE work_id = ? AND state = 'CLAIMED'`,
      workId,
    );
    if (work === undefined) return;
    this.db.run(
      `UPDATE ev_model_attempts SET state = 'UNKNOWN', error_code = 'UNKNOWN_ATTEMPT', settled_at_ms = ?
       WHERE work_id = ? AND state IN ('RESERVED', 'SENT')`,
      nowMs,
      workId,
    );
    if (work.kind !== 'PROPOSAL')
      this.db.run(
        `UPDATE ev_evaluation_units SET invalidation_reason = 'UNKNOWN_ATTEMPT'
         WHERE evaluation_id = ? AND ordinal = ?`,
        work.evaluation_id,
        work.current_unit_ordinal,
      );
    this.db.run(
      `UPDATE ev_work SET state = 'FAILED', claim_token = NULL, lease_until_ms = NULL,
         attempts = attempts + 1 WHERE work_id = ? AND state = 'CLAIMED'`,
      workId,
    );
    this.db.run(
      `UPDATE ev_evaluations SET state = 'INSUFFICIENT',
         result_json = '{"reasonCode":"UNKNOWN_ATTEMPT"}',
         revision = revision + 1, updated_at_ms = ?
       WHERE evaluation_id = ? AND state IN ('PROPOSING', 'QUEUED', 'AWAITING_JUDGMENT')`,
      nowMs,
      work.evaluation_id,
    );
    this.closeFailedShadowObservations();
  }

  modelCallBudget(
    workId: string,
    claimToken: string,
    maxAttempts: number,
    nowMs: number,
    ownerKind: EvolutionAttemptIdentity['ownerKind'] = 'EV_WORK',
  ): 'READY' | 'WAIT_NEXT_DAY' | 'BUDGET_CONFIGURATION_REQUIRED' | 'CLAIM_STALE' {
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new Error('EVOLUTION_ATTEMPT_LIMIT_INVALID');
    if (!this.modelClaimCurrent(ownerKind, workId, claimToken, nowMs)) return 'CLAIM_STALE';
    const limit = this.settings.read().remoteAttemptBudget;
    if (limit < maxAttempts) return 'BUDGET_CONFIGURATION_REQUIRED';
    const programme = this.db.get<{ budget_day: string | null; budget_attempts: number }>(
      ownerKind === 'ACTION_EVALUATION'
        ? `SELECT programme.budget_day, programme.budget_attempts FROM ev_capability_trial_results AS trial
         JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = trial.evaluation_id
         JOIN ev_programme AS programme ON programme.programme_id = evaluation.programme_id WHERE trial.execution_id = ?`
        : `SELECT programme.budget_day, programme.budget_attempts FROM ev_work AS work
       LEFT JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = work.evaluation_id
       LEFT JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = work.learning_attempt_id
       JOIN ev_programme AS programme ON programme.programme_id = COALESCE(evaluation.programme_id, learning.programme_id)
       WHERE work.work_id = ?`,
      workId,
    );
    if (programme === undefined) return 'CLAIM_STALE';
    const today = utcDay(nowMs);
    const used = programme.budget_day !== null && programme.budget_day >= today ? programme.budget_attempts : 0;
    return used + maxAttempts <= limit ? 'READY' : 'WAIT_NEXT_DAY';
  }

  private modelClaimCurrent(ownerKind: EvolutionAttemptIdentity['ownerKind'], id: string, claimToken: string, nowMs: number): boolean {
    if (!this.settings.read().canLearn) return false;
    if (ownerKind === 'EV_WORK') return this.workClaimCurrent(id, claimToken, nowMs);
    return (
      this.db.get(
        `SELECT 1 FROM ac_executions AS execution
      JOIN ev_capability_trial_results AS trial ON trial.execution_id = execution.execution_id AND trial.permit_id = execution.experiment_permit_id
      JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = trial.evaluation_id
      WHERE execution.execution_id = ? AND execution.purpose = 'EVALUATE' AND execution.state = 'RUNNING'
        AND execution.claim_token = ? AND execution.lease_until_ms > ? AND trial.score_json IS NULL
        AND evaluation.state = 'RUNNING' AND evaluation.valid_until_ms > ?
        AND evaluation.restore_epoch = (SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1)`,
        id,
        claimToken,
        nowMs,
        nowMs,
      ) !== undefined
    );
  }

  reserveModelAttempt(input: EvolutionAttemptIdentity, nowMs: number, authorized: () => boolean): void {
    this.db.transaction(() => {
      if (!this.modelClaimCurrent(input.ownerKind, input.workId, input.claimToken, nowMs)) throw new Error('EVOLUTION_ATTEMPT_CLAIM_STALE');
      if (!authorized()) throw new Error('EVOLUTION_ATTEMPT_PERMISSION_STALE');
      const profile = this.db.get<{ state: string; model_role: string; generation: number; destination_json: string }>(
        `SELECT state, model_role, generation, destination_json FROM uc_cognition_model_profiles WHERE profile_id = ?`,
        input.profileId,
      );
      const expectedRole = input.callKind === 'QUERY_EMBEDDING' ? 'EMBEDDING' : input.callKind === 'RERANK' ? 'RERANKER' : 'LLM';
      if (
        profile === undefined ||
        !['verified', 'active'].includes(profile.state) ||
        profile.model_role !== expectedRole ||
        profile.generation !== input.profileGeneration ||
        modelDestinationFingerprint(ModelDestinationPolicySchema.parse(JSON.parse(profile.destination_json))) !== input.destinationFingerprint
      )
        throw new Error('EVOLUTION_ATTEMPT_PROFILE_STALE');
      const configuration = this.settings.read();
      if (configuration.budgetRevision !== input.budgetRevision) throw new Error('EVOLUTION_ATTEMPT_BUDGET_CHANGED');
      const limit = configuration.remoteAttemptBudget;
      const row = this.db.get<{
        programme_id: string;
        evaluation_id: string | null;
        learning_attempt_id: string | null;
        budget_day: string | null;
        budget_attempts: number;
      }>(
        input.ownerKind === 'ACTION_EVALUATION'
          ? `SELECT programme.programme_id, evaluation.evaluation_id, NULL AS learning_attempt_id, programme.budget_day, programme.budget_attempts
           FROM ev_capability_trial_results AS trial JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = trial.evaluation_id
           JOIN ev_programme AS programme ON programme.programme_id = evaluation.programme_id WHERE trial.execution_id = ?`
          : `SELECT programme.programme_id, evaluation.evaluation_id, learning.learning_attempt_id, programme.budget_day, programme.budget_attempts
         FROM ev_work AS work
         LEFT JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = work.evaluation_id
         LEFT JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = work.learning_attempt_id
         JOIN ev_programme AS programme ON programme.programme_id = COALESCE(evaluation.programme_id, learning.programme_id)
         WHERE work.work_id = ?`,
        input.workId,
      );
      if (row === undefined || limit === 0) throw new Error('EVOLUTION_ATTEMPT_BUDGET_UNAVAILABLE');
      const today = utcDay(nowMs);
      const day = row.budget_day !== null && row.budget_day > today ? row.budget_day : today;
      const used = row.budget_day === day ? row.budget_attempts : 0;
      if (used >= limit) throw new Error('EVOLUTION_ATTEMPT_BUDGET_EXHAUSTED');
      this.db.run(
        `UPDATE ev_programme SET budget_day = ?, budget_attempts = ?, updated_at_ms = ?
         WHERE programme_id = ?`,
        day,
        used + 1,
        nowMs,
        row.programme_id,
      );
      this.db.run(
        `INSERT INTO ev_model_attempts (
           attempt_id, work_id, action_execution_id, unit_key, arm, call_kind, round_no, ordinal,
           profile_id, profile_generation, destination_fingerprint, budget_revision, budget_day,
           state, reserved_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RESERVED', ?)`,
        input.attemptId,
        input.ownerKind === 'EV_WORK' ? input.workId : null,
        input.ownerKind === 'ACTION_EVALUATION' ? input.workId : null,
        input.unitKey,
        input.arm,
        input.callKind,
        input.roundNo,
        input.ordinal,
        input.profileId,
        input.profileGeneration,
        input.destinationFingerprint,
        input.budgetRevision,
        day,
        nowMs,
      );
      if (row.evaluation_id !== null)
        this.db.run(
          `INSERT OR IGNORE INTO ev_dependencies (evaluation_id, owner, ref_kind, ref_id, ref_generation)
         VALUES (?, 'DL', 'GRANT', ?, ?)`,
          row.evaluation_id,
          input.permissionId,
          String(input.permissionGeneration),
        );
      else
        this.db.run(
          `UPDATE ev_learning_attempts SET model_permission_id = ?, model_permission_generation = ? WHERE learning_attempt_id = ?`,
          input.permissionId,
          input.permissionGeneration,
          row.learning_attempt_id,
        );
    });
  }

  sendModelAttempt(attemptId: string, claimToken: string, nowMs: number, authorized: () => boolean): void {
    this.db.transaction(() => {
      const attempt = this.db.get<{
        work_id: string | null;
        action_execution_id: string | null;
        profile_id: string;
        profile_generation: number;
        destination_fingerprint: string;
        budget_revision: number;
      }>(
        `SELECT work_id, action_execution_id, profile_id, profile_generation, destination_fingerprint, budget_revision
         FROM ev_model_attempts WHERE attempt_id = ? AND state = 'RESERVED'`,
        attemptId,
      );
      if (
        attempt === undefined ||
        !this.modelClaimCurrent(
          attempt.action_execution_id === null ? 'EV_WORK' : 'ACTION_EVALUATION',
          (attempt.work_id ?? attempt.action_execution_id)!,
          claimToken,
          nowMs,
        )
      )
        throw new Error('EVOLUTION_ATTEMPT_CLAIM_STALE');
      if (!authorized()) throw new Error('EVOLUTION_ATTEMPT_PERMISSION_STALE');
      const configuration = this.settings.read();
      if (configuration.budgetRevision !== attempt.budget_revision) throw new Error('EVOLUTION_ATTEMPT_BUDGET_CHANGED');
      if (configuration.remoteAttemptBudget === 0) throw new Error('EVOLUTION_ATTEMPT_BUDGET_UNAVAILABLE');
      const profile = this.db.get<{ state: string; generation: number; destination_json: string }>(
        `SELECT state, generation, destination_json FROM uc_cognition_model_profiles WHERE profile_id = ?`,
        attempt.profile_id,
      );
      if (
        profile === undefined ||
        !['verified', 'active'].includes(profile.state) ||
        profile.generation !== attempt.profile_generation ||
        modelDestinationFingerprint(ModelDestinationPolicySchema.parse(JSON.parse(profile.destination_json))) !== attempt.destination_fingerprint
      )
        throw new Error('EVOLUTION_ATTEMPT_PROFILE_STALE');
      if (
        this.db.run(
          `UPDATE ev_model_attempts SET state = 'SENT', sent_at_ms = ?
         WHERE attempt_id = ? AND state = 'RESERVED'`,
          nowMs,
          attemptId,
        ).changes !== 1
      )
        throw new Error('EVOLUTION_ATTEMPT_NOT_RESERVED');
    });
  }

  settleModelAttempt(input: {
    readonly attemptId: string;
    readonly state: 'COMPLETED' | 'FAILED';
    readonly inputTokens: number | null;
    readonly outputTokens: number | null;
    readonly latencyMs: number;
    readonly errorCode: string | null;
    readonly nowMs: number;
  }): void {
    if (
      this.db.run(
        `UPDATE ev_model_attempts SET state = CASE WHEN state = 'UNKNOWN' THEN state ELSE ? END, input_tokens = ?, output_tokens = ?,
           latency_ms = ?, error_code = CASE WHEN state = 'UNKNOWN' THEN error_code ELSE ? END, settled_at_ms = ?
         WHERE attempt_id = ? AND (state = 'SENT' OR (state = 'UNKNOWN' AND sent_at_ms IS NOT NULL AND latency_ms IS NULL))`,
        input.state,
        input.inputTokens,
        input.outputTokens,
        input.latencyMs,
        input.errorCode,
        input.nowMs,
        input.attemptId,
      ).changes !== 1
    )
      throw new Error('EVOLUTION_ATTEMPT_NOT_SENT');
  }

  markInterruptedModelAttempts(workId: string, nowMs: number): number {
    return this.db.run(
      `UPDATE ev_model_attempts SET state = 'UNKNOWN', error_code = 'UNKNOWN_ATTEMPT',
         settled_at_ms = ?
       WHERE work_id = ? AND state IN ('RESERVED', 'SENT')
         AND EXISTS (SELECT 1 FROM ev_work AS work WHERE work.work_id = ev_model_attempts.work_id
           AND (work.state != 'CLAIMED' OR work.lease_until_ms <= ?))`,
      nowMs,
      workId,
      nowMs,
    ).changes;
  }
}
