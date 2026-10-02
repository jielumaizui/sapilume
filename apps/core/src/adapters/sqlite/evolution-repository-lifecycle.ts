import type { EvolutionSlot } from '../../modules/evolution/evolution-slot.js';
import type { EvolutionProgramme } from '../../modules/evolution/evolution-persistence-contract.js';
import type { ContextSelectionPolicy } from '../../modules/context/context-contract.js';
import { BehaviorPolicyBundleSchema, behaviorPolicyDigest } from '../../modules/evolution/behavior-policy.js';
import type { EvolutionConfiguration } from '../../modules/evolution/evolution-configuration.js';
import { SqliteEvolutionRepositoryPolicyState } from './evolution-repository-policy-state.js';

interface ProgrammeRow {
  programme_id: string;
  revision: number;
  command_generation: number;
  scan_se_seq: number;
  scan_grant_digest: string;
  scan_failures: number;
  scan_error_code: string | null;
  last_analysis_day: string | null;
  last_analysis_unit_count: number;
}

function programme(row: ProgrammeRow, settings: ReturnType<EvolutionConfiguration['read']>): EvolutionProgramme {
  return {
    programmeId: row.programme_id,
    canLearn: settings.canLearn,
    canUseValidated: settings.canUseValidated,
    mode: settings.mode,
    revision: row.revision,
    commandGeneration: row.command_generation,
    dailyRemoteAttemptBudget: settings.remoteAttemptBudget,
    scanSeSeq: row.scan_se_seq,
    scanGrantDigest: row.scan_grant_digest,
    scanFailures: row.scan_failures,
    scanErrorCode: row.scan_error_code,
    lastAnalysisDay: row.last_analysis_day,
    lastAnalysisUnitCount: row.last_analysis_unit_count,
  };
}

export class SqliteEvolutionRepositoryLifecycle extends SqliteEvolutionRepositoryPolicyState {
  frozenContextPolicy(
    userId: string,
    candidateId: string,
    evaluationId: string,
    validityGeneration: number,
    payloadDigest: string,
    nowMs: number,
  ): ContextSelectionPolicy | null {
    if (!this.contextPolicyTokenValid(userId, evaluationId, validityGeneration, payloadDigest, nowMs)) return null;
    const row = this.db.get<{ bundle_json: string; payload_digest: string }>(
      `SELECT candidate.bundle_json, candidate.payload_digest FROM ev_candidates AS candidate
       JOIN ev_evaluations AS evaluation ON evaluation.candidate_id = candidate.candidate_id
       WHERE candidate.candidate_id = ? AND evaluation.evaluation_id = ?`,
      candidateId,
      evaluationId,
    );
    if (row === undefined || row.payload_digest !== payloadDigest) return null;
    const bundle = BehaviorPolicyBundleSchema.parse(JSON.parse(row.bundle_json));
    if (behaviorPolicyDigest(bundle) !== payloadDigest) return null;
    return bundle.context;
  }

  observeContextFeedback(input: {
    readonly programmeId: string;
    readonly evaluationId: string;
    readonly candidateId: string;
    readonly unitId: string;
    readonly feedbackRef: string;
    readonly result: 'POSITIVE' | 'NEGATIVE' | 'HARMFUL' | 'UNKNOWN';
    readonly nowMs: number;
    readonly resources: { readonly baselineOrdinaryChars: number; readonly actualOrdinaryChars: number } | null;
  }): 'HARMFUL_FEEDBACK' | 'NEGATIVE_FEEDBACK_THRESHOLD' | null {
    const observation = this.db.get<{ observation_id: string; ends_at_ms: number; state: string }>(
      `SELECT observation.observation_id, observation.ends_at_ms, observation.state
       FROM ev_observations AS observation JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = observation.evaluation_id
       WHERE observation.evaluation_id = ? AND observation.candidate_id = ? AND observation.kind = 'ACTIVE'
         AND evaluation.target = 'CONTEXT_SELECTION_V1'
       ORDER BY started_at_ms DESC LIMIT 1`,
      input.evaluationId,
      input.candidateId,
    );
    if (observation === undefined || observation.state === 'REGRESSED' || observation.state === 'INVALIDATED') return null;
    if (observation.state === 'OBSERVING' && observation.ends_at_ms <= input.nowMs) {
      this.settleContextObservation(observation.observation_id, input.nowMs);
    }
    const existing = this.db.get<{ unit_id: string }>(
      'SELECT unit_id FROM ev_observation_units WHERE observation_id = ? AND unit_id = ?',
      observation.observation_id,
      input.unitId,
    );
    const count =
      this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_observation_units WHERE observation_id = ?', observation.observation_id)?.count ?? 0;
    if (existing !== undefined || count < 50) {
      this.db.run(
        `INSERT INTO ev_observation_units (
           observation_id, unit_id, feedback_ref, result, baseline_ordinary_chars, actual_ordinary_chars, observed_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (observation_id, unit_id) DO UPDATE SET
           feedback_ref = excluded.feedback_ref, result = excluded.result,
           baseline_ordinary_chars = excluded.baseline_ordinary_chars,
           actual_ordinary_chars = excluded.actual_ordinary_chars, observed_at_ms = excluded.observed_at_ms`,
        observation.observation_id,
        input.unitId,
        input.feedbackRef,
        input.result,
        input.resources?.baselineOrdinaryChars ?? null,
        input.resources?.actualOrdinaryChars ?? null,
        input.nowMs,
      );
    }
    const recent = this.db.all<{ result: string }>(
      `SELECT result FROM ev_observation_units WHERE observation_id = ?
       ORDER BY observed_at_ms DESC, unit_id DESC LIMIT 10`,
      observation.observation_id,
    );
    const reasonCode =
      input.result === 'HARMFUL'
        ? 'HARMFUL_FEEDBACK'
        : observation.state === 'OBSERVING' &&
            observation.ends_at_ms > input.nowMs &&
            recent.filter((row) => row.result === 'NEGATIVE' || row.result === 'HARMFUL').length >= 3
          ? 'NEGATIVE_FEEDBACK_THRESHOLD'
          : null;
    if (reasonCode === null) {
      this.settleContextObservation(observation.observation_id, input.nowMs);
      return null;
    }
    this.db.run(
      `UPDATE ev_observations SET state = 'REGRESSED', revision = revision + 1, result_json = ?
       WHERE observation_id = ? AND state IN ('OBSERVING', 'HELPFUL', 'INCONCLUSIVE')`,
      JSON.stringify({ reasonCode, feedbackRef: input.feedbackRef }),
      observation.observation_id,
    );
    this.db.run(
      `UPDATE ev_evaluations SET state = 'INVALIDATED', validity_generation = validity_generation + 1,
         result_json = ?, revision = revision + 1, updated_at_ms = ?
       WHERE evaluation_id = ? AND state = 'PASS'`,
      JSON.stringify({ reasonCode }),
      input.nowMs,
      input.evaluationId,
    );
    return reasonCode;
  }

  settleDueContextObservations(programmeId: string, nowMs: number): number {
    let settled = 0;
    for (const row of this.db.all<{ observation_id: string }>(
      `SELECT observation.observation_id FROM ev_observations AS observation
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = observation.evaluation_id
       WHERE evaluation.programme_id = ? AND evaluation.target = 'CONTEXT_SELECTION_V1'
         AND observation.kind = 'ACTIVE' AND observation.state = 'OBSERVING'
       ORDER BY observation.ends_at_ms, observation.observation_id LIMIT 100`,
      programmeId,
    )) {
      if (this.settleContextObservation(row.observation_id, nowMs)) settled += 1;
    }
    return settled;
  }

  observeCognitionCorrection(input: {
    readonly evaluationId: string;
    readonly candidateId: string;
    readonly operationId: string;
    readonly feedbackRef: string;
    readonly nowMs: number;
  }): 'NEGATIVE_FEEDBACK_THRESHOLD' | null {
    const observation = this.db.get<{ observation_id: string; ends_at_ms: number }>(
      `SELECT observation.observation_id, observation.ends_at_ms FROM ev_observations AS observation
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = observation.evaluation_id
       WHERE observation.evaluation_id = ? AND observation.candidate_id = ? AND observation.kind = 'ACTIVE'
         AND observation.state = 'OBSERVING'
         AND evaluation.target IN ('COGNITION_GUIDANCE_V1', 'COGNITION_RETRY_BUDGET_V1')
       ORDER BY observation.started_at_ms DESC LIMIT 1`,
      input.evaluationId,
      input.candidateId,
    );
    if (observation === undefined || observation.ends_at_ms <= input.nowMs) return null;
    const original = this.db.get<{ operation_id: string }>(
      `SELECT operation_id FROM cg_operations
       WHERE operation_id = ? AND policy_evaluation_id = ? AND policy_candidate_id = ?
         AND state = 'completed'`,
      input.operationId,
      input.evaluationId,
      input.candidateId,
    );
    if (original === undefined) return null;
    const inserted = this.db.run(
      `INSERT OR IGNORE INTO ev_observation_units (observation_id, unit_id, feedback_ref, result, observed_at_ms)
       VALUES (?, ?, ?, 'NEGATIVE', ?)`,
      observation.observation_id,
      input.operationId,
      input.feedbackRef,
      input.nowMs,
    );
    if (inserted.changes === 0) return null;
    const recent = this.db.all<{ result: string }>(
      `SELECT result FROM ev_observation_units WHERE observation_id = ? ORDER BY observed_at_ms DESC, unit_id DESC LIMIT 10`,
      observation.observation_id,
    );
    if (recent.filter((row) => row.result === 'NEGATIVE' || row.result === 'HARMFUL').length < 3) return null;
    const reasonCode = 'NEGATIVE_FEEDBACK_THRESHOLD';
    this.db.run(
      `UPDATE ev_observations SET state = 'REGRESSED', revision = revision + 1, result_json = ?
       WHERE observation_id = ? AND state = 'OBSERVING'`,
      JSON.stringify({ reasonCode, feedbackRef: input.feedbackRef }),
      observation.observation_id,
    );
    this.db.run(
      `UPDATE ev_evaluations SET state = 'INVALIDATED', validity_generation = validity_generation + 1,
         result_json = ?, revision = revision + 1, updated_at_ms = ?
       WHERE evaluation_id = ? AND state = 'PASS'`,
      JSON.stringify({ reasonCode }),
      input.nowMs,
      input.evaluationId,
    );
    return reasonCode;
  }

  settleDueCognitionObservations(programmeId: string, nowMs: number): number {
    let settled = 0;
    for (const row of this.db.all<{ observation_id: string; evaluation_id: string; ends_at_ms: number; started_at_ms: number }>(
      `SELECT observation.observation_id, observation.evaluation_id, observation.ends_at_ms, observation.started_at_ms
       FROM ev_observations AS observation JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = observation.evaluation_id
       WHERE evaluation.programme_id = ?
         AND evaluation.target IN ('COGNITION_GUIDANCE_V1', 'COGNITION_RETRY_BUDGET_V1')
         AND observation.kind = 'ACTIVE' AND observation.state = 'OBSERVING'
       ORDER BY observation.ends_at_ms, observation.observation_id LIMIT 100`,
      programmeId,
    )) {
      const operations =
        this.db.get<{ count: number }>(
          `SELECT COUNT(*) AS count FROM (SELECT operation_id FROM cg_operations
         WHERE policy_evaluation_id = ? AND terminal_at_ms IS NOT NULL
           AND created_at_ms >= ? AND created_at_ms <= ? LIMIT 50)`,
          row.evaluation_id,
          row.started_at_ms,
          Math.min(nowMs, row.ends_at_ms),
        )?.count ?? 0;
      if (nowMs < row.ends_at_ms && operations < 50) continue;
      const feedbackCount =
        this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_observation_units WHERE observation_id = ?', row.observation_id)?.count ?? 0;
      this.db.run(
        `UPDATE ev_observations SET state = 'INCONCLUSIVE', revision = revision + 1, result_json = ?
         WHERE observation_id = ? AND state = 'OBSERVING'`,
        JSON.stringify({ operations, feedbackCount, reasonCode: 'OBSERVATION_INCONCLUSIVE' }),
        row.observation_id,
      );
      settled += 1;
    }
    return settled;
  }

  activeCognitionRetryObservation(programmeId: string) {
    const row = this.db.get<{
      observationId: string;
      evaluationId: string;
      candidateId: string;
      cursor: number;
      bundleJson: string;
      bindingJson: string;
    }>(
      `SELECT observation.observation_id AS observationId, observation.evaluation_id AS evaluationId,
              observation.candidate_id AS candidateId, observation.cg_terminal_cursor AS cursor,
              candidate.bundle_json AS bundleJson, evaluation.execution_binding_json AS bindingJson
       FROM ev_observations AS observation
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = observation.evaluation_id
       JOIN ev_candidates AS candidate ON candidate.candidate_id = observation.candidate_id
       JOIN ev_policy_state AS policy ON policy.slot_kind = 'BEHAVIOR_POLICY' AND policy.slot_id = 'default' AND policy.programme_id =
         evaluation.programme_id
       WHERE evaluation.programme_id = ? AND evaluation.target = 'COGNITION_RETRY_BUDGET_V1'
         AND observation.kind = 'ACTIVE' AND observation.state IN ('OBSERVING', 'INCONCLUSIVE', 'HELPFUL')
         AND policy.state = 'ACTIVE' AND policy.active_evaluation_id = observation.evaluation_id
       ORDER BY observation.started_at_ms DESC LIMIT 1`,
      programmeId,
    );
    if (row === undefined) return null;
    const bundle = BehaviorPolicyBundleSchema.parse(JSON.parse(row.bundleJson));
    const binding = JSON.parse(row.bindingJson) as { baselineCap?: unknown; profileBindingDigest?: unknown };
    const baselineCap = binding.baselineCap;
    const candidateCap = bundle.cognition.maxRetryRounds;
    if (
      typeof baselineCap !== 'number' ||
      !Number.isInteger(baselineCap) ||
      baselineCap < 1 ||
      baselineCap > 3 ||
      candidateCap === null ||
      Math.abs(candidateCap - baselineCap) !== 1 ||
      typeof binding.profileBindingDigest !== 'string' ||
      !/^[0-9a-f]{64}$/.test(binding.profileBindingDigest)
    )
      return null;
    const guidanceAssetId = bundle.cognition.guidanceText === '' ? null : this.guidanceAssetId(row.candidateId);
    if (bundle.cognition.guidanceText !== '' && guidanceAssetId === null) return null;
    return {
      observationId: row.observationId,
      evaluationId: row.evaluationId,
      candidateId: row.candidateId,
      cursor: row.cursor,
      baselineCap,
      candidateCap,
      profileBindingDigest: binding.profileBindingDigest,
      guidanceAssetId,
    };
  }

  advanceCognitionRetryObservation(observationId: string, previousCursor: number, nextCursor: number): boolean {
    return (
      this.db.run(
        `UPDATE ev_observations SET cg_terminal_cursor = ?
         WHERE observation_id = ? AND kind = 'ACTIVE' AND state IN ('OBSERVING', 'INCONCLUSIVE', 'HELPFUL')
           AND cg_terminal_cursor = ? AND ? > cg_terminal_cursor`,
        nextCursor,
        observationId,
        previousCursor,
        nextCursor,
      ).changes === 1
    );
  }

  regressCognitionRetryObservation(observationId: string, operationId: string, nowMs: number): string | null {
    const row = this.db.get<{ evaluationId: string }>(
      `SELECT observation.evaluation_id AS evaluationId FROM ev_observations AS observation
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = observation.evaluation_id
       JOIN ev_policy_state AS policy ON policy.slot_kind = 'BEHAVIOR_POLICY' AND policy.slot_id = 'default' AND policy.programme_id =
         evaluation.programme_id
       WHERE observation.observation_id = ? AND observation.kind = 'ACTIVE'
         AND observation.state IN ('OBSERVING', 'INCONCLUSIVE', 'HELPFUL')
         AND evaluation.target = 'COGNITION_RETRY_BUDGET_V1' AND evaluation.state = 'PASS'
         AND policy.state = 'ACTIVE' AND policy.active_evaluation_id = observation.evaluation_id`,
      observationId,
    );
    if (row === undefined) return null;
    const reasonCode = 'RETRY_RECOVERY_LOSS';
    this.db.run(
      `UPDATE ev_observations SET state = 'REGRESSED', revision = revision + 1, result_json = ?
       WHERE observation_id = ? AND state IN ('OBSERVING', 'INCONCLUSIVE', 'HELPFUL')`,
      JSON.stringify({ reasonCode, operationId }),
      observationId,
    );
    this.db.run(
      `UPDATE ev_evaluations SET state = 'INVALIDATED', validity_generation = validity_generation + 1,
         result_json = ?, revision = revision + 1, updated_at_ms = ?
       WHERE evaluation_id = ? AND state = 'PASS'`,
      JSON.stringify({ reasonCode, operationId }),
      nowMs,
      row.evaluationId,
    );
    return row.evaluationId;
  }

  private settleContextObservation(observationId: string, nowMs: number): boolean {
    const observation = this.db.get<{ evaluation_id: string; started_at_ms: number; ends_at_ms: number; state: string }>(
      'SELECT evaluation_id, started_at_ms, ends_at_ms, state FROM ev_observations WHERE observation_id = ?',
      observationId,
    );
    if (observation === undefined || observation.state !== 'OBSERVING') return false;
    const deliveredRuns =
      this.db.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM (
         SELECT DISTINCT run.run_id FROM ar_run_coordination_records AS run
         JOIN ar_context_delivery_results AS exposure ON exposure.run_id = run.run_id
         WHERE run.policy_evaluation_id = ? AND exposure.status = 'SETTLED'
           AND exposure.outcome IN ('PREPARED', 'EMPTY')
           AND exposure.settled_at_ms >= ? AND exposure.settled_at_ms <= ?
         LIMIT 50
       )`,
        observation.evaluation_id,
        observation.started_at_ms,
        Math.min(nowMs, observation.ends_at_ms),
      )?.count ?? 0;
    if (nowMs < observation.ends_at_ms && deliveredRuns < 50) return false;
    const facts = this.db.get<{
      feedbackCount: number;
      positiveCount: number;
      negativeCount: number;
      unknownResources: number;
      baselineChars: number;
      actualChars: number;
    }>(
      `SELECT COUNT(*) AS feedbackCount,
              COALESCE(SUM(result = 'POSITIVE'), 0) AS positiveCount,
              COALESCE(SUM(result = 'NEGATIVE'), 0) AS negativeCount,
              COALESCE(SUM(baseline_ordinary_chars IS NULL OR actual_ordinary_chars IS NULL), 0) AS unknownResources,
              COALESCE(SUM(baseline_ordinary_chars), 0) AS baselineChars,
              COALESCE(SUM(actual_ordinary_chars), 0) AS actualChars
       FROM ev_observation_units WHERE observation_id = ?`,
      observationId,
    );
    if (facts === undefined) throw new Error('EVOLUTION_OBSERVATION_UNAVAILABLE');
    const helpful =
      facts.feedbackCount >= 10 &&
      facts.feedbackCount * 2 >= deliveredRuns &&
      facts.positiveCount >= 10 &&
      facts.negativeCount === 0 &&
      facts.unknownResources === 0 &&
      facts.baselineChars > 0 &&
      facts.actualChars * 10 <= facts.baselineChars * 9;
    this.db.run(
      `UPDATE ev_observations SET state = ?, revision = revision + 1, result_json = ?
       WHERE observation_id = ? AND state = 'OBSERVING'`,
      helpful ? 'HELPFUL' : 'INCONCLUSIVE',
      JSON.stringify({ deliveredRuns, ...facts, reasonCode: helpful ? 'OBSERVED_TARGET_MET' : 'OBSERVATION_INCONCLUSIVE' }),
      observationId,
    );
    return true;
  }

  rollbackPolicy(input: {
    readonly slot: EvolutionSlot;
    readonly problemClass?: string;
    readonly programmeId: string;
    readonly expectedEvaluationId: string;
    readonly previous: {
      readonly candidateId: string;
      readonly evaluationId: string;
      readonly approvalId: string | null;
      readonly authorizationId: string | null;
    } | null;
    readonly modelRoute?: { readonly profileId: string; readonly generation: number; readonly activationRevision: number };
    readonly reasonCode: string;
    readonly nowMs: number;
  }): 'PREVIOUS' | 'BASELINE' | 'STALE' {
    const prior = this.policyState(input.programmeId, input.slot);
    if (!['ACTIVE', 'SUSPENDED'].includes(prior.state) || prior.activeEvaluationId !== input.expectedEvaluationId) return 'STALE';
    const changed = this.db.run(
      `UPDATE ev_policy_state SET state = ?, active_candidate_id = ?, active_evaluation_id = ?,
         active_approval_id = ?, active_authorization_id = ?, previous_candidate_id = NULL, previous_evaluation_id = NULL,
         previous_approval_id = NULL, previous_authorization_id = NULL, owner_commit_refs_json = ?, reason_code = ?,
         revision = revision + 1, updated_at_ms = ?
       WHERE slot_kind = ? AND slot_id = ? AND programme_id = ? AND revision = ?
         AND active_evaluation_id = ? AND state IN ('ACTIVE', 'SUSPENDED')`,
      input.previous === null ? 'BASELINE' : 'ACTIVE',
      input.previous?.candidateId ?? null,
      input.previous?.evaluationId ?? null,
      input.previous?.approvalId ?? null,
      input.previous?.authorizationId ?? null,
      JSON.stringify(
        input.slot.kind === 'TASK_CAPABILITY'
          ? { problemClass: input.problemClass, capabilityEvaluationId: input.previous?.evaluationId ?? null }
          : input.slot.kind === 'LEARNING_METHOD'
            ? { learningMethodEvaluationId: input.previous?.evaluationId ?? null }
            : input.previous === null
              ? {}
              : { contextEvaluationId: input.previous.evaluationId, ...(input.modelRoute === undefined ? {} : { modelRoute: input.modelRoute }) },
      ),
      input.reasonCode,
      input.nowMs,
      input.slot.kind,
      input.slot.id,
      input.programmeId,
      prior.revision,
      input.expectedEvaluationId,
    );
    if (changed.changes !== 1) throw new Error('EVOLUTION_POLICY_CONFLICT');
    return input.previous === null ? 'BASELINE' : 'PREVIOUS';
  }

  invalidateContextEvaluation(evaluationId: string, reasonCode: string, nowMs: number): void {
    const changed = this.db.run(
      `UPDATE ev_evaluations SET state = 'INVALIDATED', validity_generation = validity_generation + 1,
         result_json = ?, revision = revision + 1, updated_at_ms = ?
       WHERE evaluation_id = ? AND state = 'PASS'`,
      JSON.stringify({ reasonCode }),
      nowMs,
      evaluationId,
    );
    if (changed.changes !== 1) throw new Error('EVOLUTION_EVALUATION_CONFLICT');
    this.db.run(
      `UPDATE ev_observations SET state = 'INVALIDATED', revision = revision + 1, result_json = ?
       WHERE evaluation_id = ? AND kind = 'ACTIVE' AND state = 'OBSERVING'`,
      JSON.stringify({ reasonCode }),
      evaluationId,
    );
  }

  findProgramme(userId: string): EvolutionProgramme | null {
    const row = this.db.get<ProgrammeRow>(
      `SELECT programme_id, revision, command_generation,
              scan_se_seq, scan_grant_digest, scan_failures, scan_error_code,
              last_analysis_day, last_analysis_unit_count
       FROM ev_programme WHERE user_id = ?`,
      userId,
    );
    return row === undefined ? null : programme(row, this.settings.read());
  }

  currentRestoreEpoch(): number {
    const row = this.db.get<{ restore_epoch: number }>('SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1');
    if (row === undefined) throw new Error('EVOLUTION_RESTORE_EPOCH_MISSING');
    return row.restore_epoch;
  }

  pairedJudgmentTarget(userId: string, evaluationId: string, unitId: string) {
    const row = this.db.get<{
      programme_id: string;
      revision: number;
      validity_generation: number;
      valid_until_ms: number;
      restore_epoch: number;
      ordinal: number;
      blind_left_arm: 'BASELINE' | 'CANDIDATE' | null;
      judgment_ref: string | null;
    }>(
      `SELECT evaluation.programme_id, evaluation.revision,
              evaluation.validity_generation, evaluation.valid_until_ms, evaluation.restore_epoch,
              unit.ordinal, unit.blind_left_arm, unit.judgment_ref
       FROM ev_evaluation_units AS unit
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = unit.evaluation_id
       JOIN ev_programme AS programme ON programme.programme_id = evaluation.programme_id
       WHERE unit.evaluation_id = ? AND unit.unit_id = ? AND programme.user_id = ?
         AND evaluation.state = 'AWAITING_JUDGMENT' AND evaluation.intent != 'RENEW_ACTIVE'
         AND unit.baseline_result_json IS NOT NULL AND unit.candidate_result_json IS NOT NULL`,
      evaluationId,
      unitId,
      userId,
    );
    return row === undefined || row.blind_left_arm === null
      ? null
      : {
          programmeId: row.programme_id,
          canLearn: this.settings.read().canLearn,
          evaluationRevision: row.revision,
          validityGeneration: row.validity_generation,
          validUntilMs: row.valid_until_ms,
          restoreEpoch: row.restore_epoch,
          ordinal: row.ordinal,
          leftArm: row.blind_left_arm,
          judgmentRef: row.judgment_ref,
        };
  }

  acceptabilityJudgmentTarget(userId: string, evaluationId: string, unitId: string) {
    const row = this.db.get<{
      programme_id: string;
      revision: number;
      validity_generation: number;
      valid_until_ms: number;
      restore_epoch: number;
      ordinal: number;
      judgment_ref: string | null;
    }>(
      `SELECT evaluation.programme_id, evaluation.revision,
              evaluation.validity_generation, evaluation.valid_until_ms, evaluation.restore_epoch,
              unit.ordinal, unit.judgment_ref
       FROM ev_evaluation_units AS unit
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = unit.evaluation_id
       JOIN ev_programme AS programme ON programme.programme_id = evaluation.programme_id
       WHERE unit.evaluation_id = ? AND unit.unit_id = ? AND programme.user_id = ?
         AND evaluation.state = 'AWAITING_JUDGMENT' AND evaluation.intent = 'RENEW_ACTIVE'
         AND unit.split = 'VERIFICATION' AND unit.candidate_result_json IS NOT NULL
         AND json_extract(unit.refs_json, '$.consumer') IS NOT 'NUDGE'`,
      evaluationId,
      unitId,
      userId,
    );
    return row === undefined
      ? null
      : {
          programmeId: row.programme_id,
          canLearn: this.settings.read().canLearn,
          evaluationRevision: row.revision,
          validityGeneration: row.validity_generation,
          validUntilMs: row.valid_until_ms,
          restoreEpoch: row.restore_epoch,
          ordinal: row.ordinal,
          judgmentRef: row.judgment_ref,
        };
  }

  evaluationState(userId: string, evaluationId: string): string | null {
    return (
      this.db.get<{ state: string }>(
        `SELECT evaluation.state FROM ev_evaluations AS evaluation
       JOIN ev_programme AS programme ON programme.programme_id = evaluation.programme_id
       WHERE evaluation.evaluation_id = ? AND programme.user_id = ?`,
        evaluationId,
        userId,
      )?.state ?? null
    );
  }

  cancelOfflineEvaluation(input: {
    readonly userId: string;
    readonly evaluationId: string;
    readonly expectedRevision: number;
    readonly nowMs: number;
  }): boolean {
    const changed = this.db.run(
      `UPDATE ev_evaluations SET state = 'CANCELLED', validity_generation = validity_generation + 1,
         result_json = '{"reasonCode":"USER_CANCELLED"}', revision = revision + 1, updated_at_ms = ?
       WHERE evaluation_id = ? AND revision = ? AND mode = 'OFFLINE'
         AND state IN ('PROPOSING', 'QUEUED', 'RUNNING', 'AWAITING_JUDGMENT')
         AND programme_id IN (SELECT programme_id FROM ev_programme WHERE user_id = ?)`,
      input.nowMs,
      input.evaluationId,
      input.expectedRevision,
      input.userId,
    ).changes;
    if (changed !== 1) return false;
    this.db.run(
      `UPDATE ev_work SET state = 'CANCELLED', claim_token = NULL, lease_until_ms = NULL
       WHERE evaluation_id = ? AND state IN ('PENDING', 'CLAIMED')`,
      input.evaluationId,
    );
    this.db.run(
      `UPDATE ev_model_attempts SET state = 'UNKNOWN', error_code = 'UNKNOWN_ATTEMPT', settled_at_ms = ?
       WHERE work_id IN (SELECT work_id FROM ev_work WHERE evaluation_id = ?) AND state = 'RESERVED'`,
      input.nowMs,
      input.evaluationId,
    );
    return true;
  }

  attachPairedJudgment(input: {
    readonly evaluationId: string;
    readonly ordinal: number;
    readonly expectedEvaluationRevision: number;
    readonly sourceId: string;
    readonly sourceRevisionId: string;
    readonly grantId: string;
    readonly grantGeneration: number;
    readonly nowMs: number;
  }): void {
    this.attachJudgment(input, 'PAIRED_COMPARISON_V1');
  }

  attachAcceptabilityJudgment(input: {
    readonly evaluationId: string;
    readonly ordinal: number;
    readonly expectedEvaluationRevision: number;
    readonly sourceId: string;
    readonly sourceRevisionId: string;
    readonly grantId: string;
    readonly grantGeneration: number;
    readonly nowMs: number;
  }): void {
    this.attachJudgment(input, 'ACCEPTABILITY_V1');
  }

  private attachJudgment(
    input: {
      readonly evaluationId: string;
      readonly ordinal: number;
      readonly expectedEvaluationRevision: number;
      readonly sourceId: string;
      readonly sourceRevisionId: string;
      readonly grantId: string;
      readonly grantGeneration: number;
      readonly nowMs: number;
    },
    kind: 'PAIRED_COMPARISON_V1' | 'ACCEPTABILITY_V1',
  ): void {
    const changed = this.db.run(
      `UPDATE ev_evaluations SET revision = revision + 1, updated_at_ms = ?
       WHERE evaluation_id = ? AND state = 'AWAITING_JUDGMENT' AND revision = ?`,
      input.nowMs,
      input.evaluationId,
      input.expectedEvaluationRevision,
    );
    if (changed.changes !== 1) throw new Error('EVOLUTION_EVALUATION_CONFLICT');
    const unit = this.db.run(
      `UPDATE ev_evaluation_units SET judgment_ref = ?, judgment_kind = ?
       WHERE evaluation_id = ? AND ordinal = ? AND
         ((? = 'PAIRED_COMPARISON_V1' AND blind_left_arm IS NOT NULL) OR
          (? = 'ACCEPTABILITY_V1' AND candidate_result_json IS NOT NULL))`,
      input.sourceRevisionId,
      kind,
      input.evaluationId,
      input.ordinal,
      kind,
      kind,
    );
    if (unit.changes !== 1) throw new Error('EVOLUTION_JUDGMENT_TARGET_STALE');
    this.db.run(
      `DELETE FROM ev_dependencies WHERE evaluation_id = ? AND owner = 'SE'
       AND ref_kind = 'SOURCE' AND ref_id = ?`,
      input.evaluationId,
      input.sourceId,
    );
    this.db.run(
      `INSERT OR IGNORE INTO ev_dependencies (evaluation_id, owner, ref_kind, ref_id, ref_generation)
       VALUES (?, 'SE', 'SOURCE', ?, ?)`,
      input.evaluationId,
      input.sourceId,
      input.sourceRevisionId,
    );
    this.db.run(
      `INSERT OR IGNORE INTO ev_dependencies (evaluation_id, owner, ref_kind, ref_id, ref_generation)
       VALUES (?, 'DL', 'GRANT', ?, ?)`,
      input.evaluationId,
      input.grantId,
      String(input.grantGeneration),
    );
  }

  evaluationJudgmentRows(evaluationId: string, afterOrdinal = -1, limit = 100) {
    if (!Number.isSafeInteger(afterOrdinal) || afterOrdinal < -1 || afterOrdinal > 99 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error('EVOLUTION_UNIT_PAGE_INVALID');
    return this.db.all<{
      ordinal: number;
      unitId: string;
      groupId: string;
      split: 'TRAINING' | 'VERIFICATION';
      leftArm: 'BASELINE' | 'CANDIDATE' | null;
      baselineResultJson: string | null;
      candidateResultJson: string | null;
      judgmentRef: string | null;
      nudgeFeedbackRef: string | null;
      nudgePresentedAtMs: number | null;
      consumer: 'CONTEXT' | 'CG_GUIDANCE' | 'CG_RETRY' | 'MODEL_ROUTE_INTERPRETATION' | 'MODEL_ROUTE_CONSOLIDATION' | 'MODEL_ROUTE_QA' | 'NUDGE';
    }>(
      `SELECT ordinal, unit_id AS unitId, group_id AS groupId, split, blind_left_arm AS leftArm,
              COALESCE(json_extract(refs_json, '$.consumer'),
                CASE WHEN (SELECT target FROM ev_evaluations WHERE evaluation_id = ev_evaluation_units.evaluation_id)
                  = 'CONTEXT_SELECTION_V1' THEN 'CONTEXT'
                WHEN (SELECT target FROM ev_evaluations WHERE evaluation_id = ev_evaluation_units.evaluation_id)
                  = 'SAPILUME_LLM_ROUTE_V1' THEN 'MODEL_ROUTE_QA'
                ELSE 'CG_GUIDANCE' END) AS consumer,
              json_extract(refs_json, '$.feedbackRef') AS nudgeFeedbackRef,
              (SELECT presented_at_ms FROM ev_nudge_presentations WHERE presentation_id = ev_evaluation_units.unit_id) AS nudgePresentedAtMs,
              baseline_result_json AS baselineResultJson,
              candidate_result_json AS candidateResultJson, judgment_ref AS judgmentRef
       FROM ev_evaluation_units WHERE evaluation_id = ? AND ordinal > ? ORDER BY ordinal LIMIT ?`,
      evaluationId,
      afterOrdinal,
      limit,
    );
  }

  contextCandidateQaRows(evaluationId: string) {
    return this.db.all<{
      split: 'TRAINING' | 'VERIFICATION';
      present: number;
      kind: string | null;
      mode: string | null;
      bindingDigest: string | null;
      providerFingerprint: string | null;
      providerFingerprintPresent: number;
    }>(
      `SELECT split, candidate_result_json IS NOT NULL AS present,
              json_extract(candidate_result_json, '$.kind') AS kind,
              json_extract(candidate_result_json, '$.qaMode') AS mode,
              json_extract(candidate_result_json, '$.qaBindingDigest') AS bindingDigest,
              json_extract(candidate_result_json, '$.qaProviderFingerprint') AS providerFingerprint,
              json_type(candidate_result_json, '$.qaProviderFingerprint') IS NOT NULL AS providerFingerprintPresent
       FROM ev_evaluation_units WHERE evaluation_id = ?
         AND (json_extract(refs_json, '$.consumer') IS NULL OR
           json_extract(refs_json, '$.consumer') = 'MODEL_ROUTE_QA') ORDER BY ordinal LIMIT 100`,
      evaluationId,
    );
  }

  settleEvaluationJudgments(evaluationId: string, state: 'PASS' | 'FAIL' | 'INSUFFICIENT', resultJson: string, nowMs: number): void {
    const changed = this.db.run(
      `UPDATE ev_evaluations SET state = ?, result_json = ?, revision = revision + 1, updated_at_ms = ?
       WHERE evaluation_id = ? AND state = 'AWAITING_JUDGMENT'`,
      state,
      resultJson,
      nowMs,
      evaluationId,
    );
    if (changed.changes !== 1) throw new Error('EVOLUTION_EVALUATION_CONFLICT');
  }

  openOfflineEvaluation(programmeId: string): string | null {
    return (
      this.db.get<{ evaluation_id: string }>(
        `SELECT evaluation_id FROM ev_evaluations WHERE programme_id = ? AND mode = 'OFFLINE' AND execution_role = 'LEAF'
       AND state IN ('PROPOSING', 'QUEUED', 'RUNNING', 'AWAITING_JUDGMENT') LIMIT 1`,
        programmeId,
      )?.evaluation_id ?? null
    );
  }
}
