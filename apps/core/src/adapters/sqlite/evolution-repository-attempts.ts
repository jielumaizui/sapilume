import { SqliteEvolutionRepositoryModelAttempts } from './evolution-repository-model-attempts.js';
import type { EvolutionRepository } from '../../modules/evolution/evolution-persistence-contract.js';

export class SqliteEvolutionRepositoryAttempts extends SqliteEvolutionRepositoryModelAttempts {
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
}
