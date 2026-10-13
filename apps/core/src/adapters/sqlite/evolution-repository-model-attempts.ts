import { EvolutionBudgetUnavailable, evolutionBudgetWaitReason } from '../../modules/evolution/evolution-model-attempt-persistence-contract.js';
import type { EvolutionAttemptIdentity } from '../../modules/evolution/evolution-persistence-contract.js';
import { autonomyModelSelected } from '../../modules/user-control/autonomy-envelope.js';
import { ModelDestinationPolicySchema } from '../../modules/user-control/user-control-contract.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import { SqliteEvolutionRepositoryEvaluation } from './evolution-repository-evaluation.js';

function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export class SqliteEvolutionRepositoryModelAttempts extends SqliteEvolutionRepositoryEvaluation {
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
         JOIN ev_work AS work
         LEFT JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = work.evaluation_id
         LEFT JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = work.learning_attempt_id
         WHERE work.work_id = ? AND programme.programme_id = COALESCE(evaluation.programme_id, learning.programme_id)`,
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
      const wait = evolutionBudgetWaitReason(errorCode);
      if (wait !== null) {
        this.deferModelStep(workId, claimToken, wait, nowMs);
        return;
      }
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
    const programme = this.db.get<{ budget_day: string | null; budget_attempts: number; budget_tokens: number | null }>(
      ownerKind === 'ACTION_EXECUTION'
        ? `SELECT programme.budget_day, programme.budget_attempts, programme.budget_tokens FROM ac_executions AS execution
         LEFT JOIN ev_capability_trial_results AS trial ON trial.execution_id = execution.execution_id
         LEFT JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = trial.evaluation_id
         LEFT JOIN ev_training_permits AS permit ON permit.execution_id = execution.execution_id
         LEFT JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = permit.learning_attempt_id
         JOIN ev_programme AS programme ON programme.programme_id = COALESCE(evaluation.programme_id,learning.programme_id) WHERE execution.execution_id = ?`
        : `SELECT programme.budget_day, programme.budget_attempts, programme.budget_tokens FROM ev_work AS work
       LEFT JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = work.evaluation_id
       LEFT JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = work.learning_attempt_id
       JOIN ev_programme AS programme ON programme.programme_id = COALESCE(evaluation.programme_id, learning.programme_id)
       WHERE work.work_id = ?`,
      workId,
    );
    if (programme === undefined) return 'CLAIM_STALE';
    const today = utcDay(nowMs);
    const used = programme.budget_day !== null && programme.budget_day >= today ? programme.budget_attempts : 0;
    const tokenLimit = this.settings.autonomy.readEffective().envelope?.dailyTokens;
    const usedTokens = programme.budget_day !== null && programme.budget_day >= today ? programme.budget_tokens : 0;
    if (tokenLimit === 0) return 'BUDGET_CONFIGURATION_REQUIRED';
    if (tokenLimit !== undefined && (usedTokens === null || usedTokens >= tokenLimit)) return 'WAIT_NEXT_DAY';
    return used + maxAttempts <= limit ? 'READY' : 'WAIT_NEXT_DAY';
  }

  private modelClaimCurrent(ownerKind: EvolutionAttemptIdentity['ownerKind'], id: string, claimToken: string, nowMs: number): boolean {
    if (!this.settings.read().canLearn) return false;
    if (ownerKind === 'EV_WORK') return this.workClaimCurrent(id, claimToken, nowMs);
    return (
      this.db.get(
        `SELECT 1 FROM ac_executions AS execution
      LEFT JOIN ev_capability_trial_results AS trial ON trial.execution_id = execution.execution_id AND trial.permit_id = execution.experiment_permit_id
      LEFT JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = trial.evaluation_id
      LEFT JOIN ev_training_permits AS permit ON permit.execution_id = execution.execution_id AND permit.permit_id = execution.training_permit_id
      LEFT JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = permit.learning_attempt_id
      LEFT JOIN ev_capability_bodies AS method ON method.revision_id = permit.capability_revision_id
      LEFT JOIN ev_evaluations AS learning_evaluation ON learning_evaluation.evaluation_id = learning.evaluation_id
      WHERE execution.execution_id = ? AND execution.state = 'RUNNING' AND execution.claim_token = ? AND execution.lease_until_ms > ?
        AND execution.restore_epoch = (SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1)
        AND ((execution.purpose IN ('TRAIN','EVALUATE') AND trial.score_json IS NULL AND evaluation.state = 'RUNNING' AND evaluation.valid_until_ms > ?)
          OR (execution.purpose = 'TRAIN' AND learning.state = 'TRAINING'
            AND method.content_state = 'AVAILABLE' AND method.manifest_digest = execution.method_digest
            AND method.revision_id = execution.capability_revision_id
            AND ((permit.permit_kind = 'LEARNER' AND learning.execution_id = execution.execution_id AND method.role = 'LEARNING_METHOD'
              AND json_extract(learning.method_ref_json,'$.capabilityRevisionId') = method.revision_id
              AND json_extract(learning.method_ref_json,'$.digest') = method.manifest_digest)
              OR (permit.permit_kind <> 'LEARNER' AND method.role = 'TASK_METHOD'))
            AND (learning.evaluation_id IS NULL OR (learning_evaluation.state IN ('PROPOSING','QUEUED','RUNNING')
              AND (permit.permit_kind <> 'LEARNER' OR learning_evaluation.state = 'PROPOSING')
              AND learning_evaluation.valid_until_ms > ?))))`,
        id,
        claimToken,
        nowMs,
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
      const envelope = this.settings.autonomy.readEffective().envelope;
      const purpose =
        input.callKind === 'CAPABILITY_BUILD'
          ? 'CAPABILITY_BUILD'
          : input.callKind === 'PROBLEM_ANALYSIS'
            ? 'PROBLEM_ANALYSIS'
            : input.callKind === 'GUIDANCE_PROPOSAL'
              ? 'EVOLUTION_PROPOSAL'
              : 'EVOLUTION_EVALUATION';
      if (envelope !== null && !autonomyModelSelected(envelope, input.profileId, input.profileGeneration, purpose))
        throw new Error('EVOLUTION_ATTEMPT_SCOPE_REQUIRED');
      if (configuration.budgetRevision !== input.budgetRevision) throw new Error('EVOLUTION_ATTEMPT_BUDGET_CHANGED');
      const limit = configuration.remoteAttemptBudget;
      const row = this.db.get<{
        programme_id: string;
        evaluation_id: string | null;
        learning_attempt_id: string | null;
        budget_day: string | null;
        budget_attempts: number;
        budget_tokens: number | null;
      }>(
        input.ownerKind === 'ACTION_EXECUTION'
          ? `SELECT programme.programme_id, COALESCE(evaluation.evaluation_id,learning.evaluation_id) AS evaluation_id, learning.learning_attempt_id,
             programme.budget_day, programme.budget_attempts, programme.budget_tokens
           FROM ac_executions AS execution LEFT JOIN ev_capability_trial_results AS trial ON trial.execution_id = execution.execution_id
           LEFT JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = trial.evaluation_id
           LEFT JOIN ev_training_permits AS permit ON permit.execution_id = execution.execution_id
           LEFT JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = permit.learning_attempt_id
           JOIN ev_programme AS programme ON programme.programme_id = COALESCE(evaluation.programme_id,learning.programme_id) WHERE execution.execution_id = ?`
          : `SELECT programme.programme_id, COALESCE(evaluation.evaluation_id, learning.evaluation_id) AS evaluation_id, learning.learning_attempt_id,
             programme.budget_day, programme.budget_attempts, programme.budget_tokens
         FROM ev_work AS work
         LEFT JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = work.evaluation_id
         LEFT JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = work.learning_attempt_id
         JOIN ev_programme AS programme ON programme.programme_id = COALESCE(evaluation.programme_id, learning.programme_id)
         WHERE work.work_id = ?`,
        input.workId,
      );
      if (row === undefined) throw new Error('EVOLUTION_ATTEMPT_CLAIM_STALE');
      if (limit === 0) throw new EvolutionBudgetUnavailable('BUDGET_CONFIGURATION_REQUIRED');
      const today = utcDay(nowMs);
      const day = row.budget_day !== null && row.budget_day > today ? row.budget_day : today;
      const used = row.budget_day === day ? row.budget_attempts : 0;
      const usedTokens = row.budget_day === day ? row.budget_tokens : 0;
      const tokenLimit = this.settings.autonomy.readEffective().envelope?.dailyTokens;
      if (input.reservedTokens !== undefined && (!Number.isSafeInteger(input.reservedTokens) || input.reservedTokens < 1))
        throw new Error('EVOLUTION_TOKEN_RESERVATION_INVALID');
      if (tokenLimit !== undefined) {
        if (input.reservedTokens === undefined || input.reservedTokens > tokenLimit) throw new EvolutionBudgetUnavailable('BUDGET_CONFIGURATION_REQUIRED');
        if (usedTokens === null || usedTokens + input.reservedTokens > tokenLimit) throw new EvolutionBudgetUnavailable('WAIT_NEXT_DAY');
      }
      if (used >= limit) throw new EvolutionBudgetUnavailable('WAIT_NEXT_DAY');
      this.db.run(
        `UPDATE ev_programme SET budget_day = ?, budget_attempts = ?, budget_tokens = ?, updated_at_ms = ?
         WHERE programme_id = ?`,
        day,
        used + 1,
        usedTokens === null || input.reservedTokens === undefined ? null : usedTokens + input.reservedTokens,
        nowMs,
        row.programme_id,
      );
      this.db.run(
        `INSERT INTO ev_model_attempts (
           attempt_id, work_id, action_execution_id, unit_key, arm, call_kind, round_no, ordinal,
           profile_id, profile_generation, destination_fingerprint, budget_revision, budget_day,
           state, reserved_at_ms, reserved_tokens
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RESERVED', ?, ?)`,
        input.attemptId,
        input.ownerKind === 'EV_WORK' ? input.workId : null,
        input.ownerKind === 'ACTION_EXECUTION' ? input.workId : null,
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
        input.reservedTokens ?? null,
      );
      if (row.evaluation_id !== null) {
        for (const permission of input.inputPermissions ?? [{ permissionId: input.permissionId, permissionGeneration: input.permissionGeneration }])
          this.db.run(
            `INSERT OR IGNORE INTO ev_dependencies (evaluation_id, owner, ref_kind, ref_id, ref_generation)
         VALUES (?, 'DL', 'GRANT', ?, ?)`,
            row.evaluation_id,
            permission.permissionId,
            String(permission.permissionGeneration),
          );
      }
      if (row.learning_attempt_id !== null)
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
          attempt.action_execution_id === null ? 'EV_WORK' : 'ACTION_EXECUTION',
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
    this.db.transaction(() => {
      const attempt = this.db.get<{ budget_day: string; reserved_tokens: number | null; programme_id: string }>(
        `SELECT attempt.budget_day, attempt.reserved_tokens, COALESCE(evaluation.programme_id, learning.programme_id) AS programme_id
         FROM ev_model_attempts AS attempt LEFT JOIN ev_work AS work ON work.work_id = attempt.work_id
         LEFT JOIN ev_training_permits AS permit ON permit.execution_id = attempt.action_execution_id
         LEFT JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = COALESCE(work.learning_attempt_id,permit.learning_attempt_id)
         LEFT JOIN ev_capability_trial_results AS trial ON trial.execution_id = attempt.action_execution_id
         LEFT JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = COALESCE(work.evaluation_id, trial.evaluation_id)
         WHERE attempt.attempt_id = ? AND (attempt.state = 'SENT' OR
           (attempt.state = 'UNKNOWN' AND attempt.sent_at_ms IS NOT NULL AND attempt.latency_ms IS NULL))`,
        input.attemptId,
      );
      if (attempt === undefined) throw new Error('EVOLUTION_ATTEMPT_NOT_SENT');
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
      if (attempt.reserved_tokens !== null && input.inputTokens !== null && input.outputTokens !== null)
        this.db.run(
          `UPDATE ev_programme SET budget_tokens = MAX(0, budget_tokens + ?)
          WHERE programme_id = ? AND budget_day = ? AND budget_tokens IS NOT NULL`,
          input.inputTokens + input.outputTokens - attempt.reserved_tokens,
          attempt.programme_id,
          attempt.budget_day,
        );
    });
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
