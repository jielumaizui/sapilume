import type { EvolutionRepository } from '../../modules/evolution/evolution-persistence-contract.js';
import {
  BASELINE_BEHAVIOR_BUNDLE,
  BehaviorPolicyBundleSchema,
  behaviorPolicyDigest,
  contextQaDigest,
  nextBehaviorPolicyBundle,
} from '../../modules/evolution/behavior-policy.js';
import type { CognitionRequalificationEvidence } from '../../modules/evolution/evolution-renewal-contract.js';
import { SqliteEvolutionRepositoryGuidanceShadow } from './evolution-repository-guidance-shadow.js';
import { EvolutionCapacityExceeded } from './evolution-repository-policy.js';

export class SqliteEvolutionRepositoryRetry extends SqliteEvolutionRepositoryGuidanceShadow {
  protected insertCognitionRequalificationUnits(evaluationId: string, startOrdinal: number, evidence: CognitionRequalificationEvidence): void {
    for (const [index, unit] of evidence.units.entries()) {
      const comparison = unit.comparison;
      this.db.run(
        `INSERT INTO ev_evaluation_units (
           evaluation_id, ordinal, unit_id, group_id, split, refs_json, baseline_result_json, candidate_result_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        evaluationId,
        startOrdinal + index,
        unit.operationId,
        unit.groupId,
        unit.split,
        JSON.stringify({
          consumer: evidence.guidance ? 'CG_GUIDANCE' : 'CG_RETRY',
          originalOperationId: unit.operationId,
          terminalAtMs: unit.terminalAtMs,
          retryComparison: comparison,
        }),
        evidence.guidance || comparison === null
          ? null
          : JSON.stringify({ kind: comparison.kind, attempts: comparison.baselineAttempts, latencyMs: comparison.baselineLatencyMs }),
        evidence.guidance || comparison === null
          ? null
          : JSON.stringify({ kind: comparison.kind, attempts: comparison.candidateAttempts, latencyMs: comparison.candidateLatencyMs }),
      );
    }
    for (const dependency of evidence.dependencies)
      this.db.run(
        `INSERT OR IGNORE INTO ev_dependencies (evaluation_id, owner, ref_kind, ref_id, ref_generation)
         VALUES (?, ?, ?, ?, ?)`,
        evaluationId,
        dependency.owner,
        dependency.refKind,
        dependency.refId,
        dependency.refGeneration,
      );
  }

  freezeCognitionRequalification(input: Parameters<EvolutionRepository['freezeCognitionRequalification']>[0]): void {
    if (
      input.units.length < 12 ||
      input.units.length > 100 ||
      input.dependencies.length > 1_000 ||
      input.validUntilMs <= input.nowMs ||
      (input.retry && input.retryGate?.state !== 'PASS')
    )
      throw new Error('EVOLUTION_COGNITION_REQUALIFICATION_INVALID');
    const candidate = this.db.get<{ bundle_json: string; payload_digest: string }>(
      'SELECT bundle_json, payload_digest FROM ev_candidates WHERE candidate_id = ? AND programme_id = ?',
      input.candidateId,
      input.programmeId,
    );
    if (candidate === undefined) throw new Error('EVOLUTION_COGNITION_REQUALIFICATION_INVALID');
    const bundle = BehaviorPolicyBundleSchema.parse(JSON.parse(candidate.bundle_json));
    if (
      behaviorPolicyDigest(bundle) !== candidate.payload_digest ||
      contextQaDigest(bundle) !== behaviorPolicyDigest(BASELINE_BEHAVIOR_BUNDLE) ||
      (bundle.cognition.guidanceText !== '') !== input.guidance ||
      (bundle.cognition.maxRetryRounds !== null) !== input.retry
    )
      throw new Error('EVOLUTION_COGNITION_REQUALIFICATION_INVALID');
    this.reserveEvaluationSlot();
    const target = input.guidance ? 'COGNITION_GUIDANCE_V1' : 'COGNITION_RETRY_BUDGET_V1';
    this.db.run(
      `INSERT INTO ev_evaluations (
         evaluation_id, programme_id, mode, intent, target, candidate_id, baseline_candidate_id,
         state, result_json, metric_version, valid_until_ms, restore_epoch, activation_precondition_json,
         execution_binding_json, input_validity_json, created_at_ms, updated_at_ms)
       VALUES (?, ?, 'OFFLINE', 'REQUALIFY_SUSPENDED', ?, ?, NULL, ?, ?,
               'COGNITION_REQUALIFICATION_V1', ?, ?, ?, ?, '{}', ?, ?)`,
      input.evaluationId,
      input.programmeId,
      target,
      input.candidateId,
      input.guidance ? 'QUEUED' : 'PASS',
      input.retryGate === null ? null : JSON.stringify(input.retryGate),
      input.validUntilMs,
      input.restoreEpoch,
      JSON.stringify({
        candidateId: null,
        evaluationId: null,
        policyRevision: input.policyRevision,
        suspendedEvaluationId: input.suspendedEvaluationId,
        bundle: BASELINE_BEHAVIOR_BUNDLE,
      }),
      JSON.stringify({
        profileBindingDigest: input.profileBindingDigest,
        userMaxRounds: input.userMaxRounds,
        guidance: input.guidance,
        retry: input.retry,
      }),
      input.nowMs,
      input.nowMs,
    );
    this.insertCognitionRequalificationUnits(input.evaluationId, 0, input);
    if (input.guidance)
      this.db.run(
        `INSERT INTO ev_work (work_id, evaluation_id, kind, state, next_step, next_due_at_ms, created_at_ms)
         VALUES (?, ?, 'EVALUATION', 'PENDING', 'CG_BASELINE', ?, ?)`,
        `evaluation:${input.evaluationId}`,
        input.evaluationId,
        input.nowMs,
        input.nowMs,
      );
    this.advanceCommandGeneration(input.programmeId);
  }

  freezeCognitionRenewal(input: Parameters<EvolutionRepository['freezeCognitionRenewal']>[0]): void {
    if (
      (!input.guidance && !input.retry) ||
      input.units.length < 12 ||
      input.units.length > 100 ||
      new Set(input.units.map((unit) => unit.groupId)).size < 3 ||
      input.dependencies.length > 1_000 ||
      input.validUntilMs <= input.nowMs ||
      (input.retry && input.units.some((unit) => unit.retryFact === null))
    )
      throw new Error('EVOLUTION_COGNITION_RENEWAL_INVALID');
    this.reserveEvaluationSlot();
    const state = input.guidance ? 'QUEUED' : 'AWAITING_JUDGMENT';
    const target = input.guidance ? 'COGNITION_GUIDANCE_V1' : 'COGNITION_RETRY_BUDGET_V1';
    this.db.run(
      `INSERT INTO ev_evaluations (
         evaluation_id, programme_id, mode, intent, target, candidate_id, baseline_candidate_id,
         state, result_json, metric_version, valid_until_ms, restore_epoch, activation_precondition_json,
         execution_binding_json, input_validity_json, created_at_ms, updated_at_ms)
       VALUES (?, ?, 'OFFLINE', 'RENEW_ACTIVE', ?, ?, ?, ?, ?, 'COGNITION_CONTINUATION_V1',
               ?, ?, ?, ?, '{}', ?, ?)`,
      input.evaluationId,
      input.programmeId,
      target,
      input.candidateId,
      input.candidateId,
      state,
      input.guidance ? null : JSON.stringify({ reasonCode: 'RETRY_CONTINUATION_EVIDENCE_READY', retryUnits: input.units.length }),
      input.validUntilMs,
      input.restoreEpoch,
      JSON.stringify({
        candidateId: input.candidateId,
        evaluationId: input.previousEvaluationId,
        policyRevision: input.previousPolicyRevision,
        bundle: input.baselineBundle,
      }),
      JSON.stringify({
        contextQaEvaluationId: input.contextQaEvaluationId,
        profileBindingDigest: input.profileBindingDigest,
        userMaxRounds: input.userMaxRounds,
        guidance: input.guidance,
        retry: input.retry,
      }),
      input.nowMs,
      input.nowMs,
    );
    for (const [ordinal, unit] of input.units.entries())
      this.db.run(
        `INSERT INTO ev_evaluation_units (
           evaluation_id, ordinal, unit_id, group_id, split, refs_json, candidate_result_json)
         VALUES (?, ?, ?, ?, 'VERIFICATION', ?, ?)`,
        input.evaluationId,
        ordinal,
        unit.operationId,
        unit.groupId,
        JSON.stringify({
          consumer: input.guidance ? 'CG_GUIDANCE' : 'CG_RETRY',
          originalOperationId: unit.operationId,
          terminalAtMs: unit.terminalAtMs,
          retryFact: unit.retryFact,
        }),
        input.guidance ? null : JSON.stringify({ content: JSON.stringify(unit.retryFact) }),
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
    if (input.guidance)
      this.db.run(
        `INSERT INTO ev_work (work_id, evaluation_id, kind, state, next_step, next_due_at_ms, created_at_ms)
         VALUES (?, ?, 'EVALUATION', 'PENDING', 'CG_CANDIDATE', ?, ?)`,
        `evaluation:${input.evaluationId}`,
        input.evaluationId,
        input.nowMs,
        input.nowMs,
      );
    this.advanceCommandGeneration(input.programmeId);
  }

  retryShadowSource(userId: string, candidateId: string) {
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
         AND evaluation.target = 'COGNITION_RETRY_BUDGET_V1' AND evaluation.state = 'PASS'
       ORDER BY evaluation.created_at_ms DESC, evaluation.evaluation_id DESC LIMIT 1`,
      userId,
      candidateId,
    );
    if (row === undefined) return null;
    const bundle = BehaviorPolicyBundleSchema.parse(JSON.parse(row.bundleJson));
    if (behaviorPolicyDigest(bundle) !== row.payloadDigest || bundle.cognition.maxRetryRounds === null) return null;
    const precondition = JSON.parse(row.preconditionJson) as { candidateId?: unknown; evaluationId?: unknown; policyRevision?: unknown };
    const binding = JSON.parse(row.bindingJson) as { baselineCap?: unknown; profileBindingDigest?: unknown; userMaxRounds?: unknown };
    if (
      !Number.isInteger(binding.baselineCap) ||
      (binding.baselineCap as number) < 1 ||
      (binding.baselineCap as number) > 3 ||
      Math.abs(bundle.cognition.maxRetryRounds - (binding.baselineCap as number)) !== 1 ||
      typeof binding.profileBindingDigest !== 'string' ||
      !/^[0-9a-f]{64}$/u.test(binding.profileBindingDigest) ||
      !Number.isInteger(binding.userMaxRounds) ||
      (binding.userMaxRounds as number) < 1 ||
      (binding.userMaxRounds as number) > 3 ||
      !Number.isSafeInteger(precondition.policyRevision) ||
      (precondition.policyRevision as number) < 0 ||
      (precondition.candidateId !== null && typeof precondition.candidateId !== 'string') ||
      (precondition.evaluationId !== null && typeof precondition.evaluationId !== 'string')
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

  startRetryShadow(input: Parameters<EvolutionRepository['startRetryShadow']>[0]): void {
    this.reserveEvaluationSlot();
    this.db.run(
      `INSERT INTO ev_evaluations (
         evaluation_id, programme_id, mode, intent, target, candidate_id, baseline_candidate_id,
         state, metric_version, valid_until_ms, restore_epoch, activation_precondition_json,
         execution_binding_json, input_validity_json, created_at_ms, updated_at_ms)
       SELECT ?, programme_id, 'SHADOW', 'NEW_CANDIDATE', 'COGNITION_RETRY_BUDGET_V1', ?, ?,
              'AWAITING_JUDGMENT', 'COGNITION_RETRY_SHADOW_V1', ?, ?, ?,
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

  captureRetryShadowPrepared(input: Parameters<EvolutionRepository['captureRetryShadowPrepared']>[0]): void {
    const observation = this.db.get<{ observationId: string; evaluationId: string; observedCount: number }>(
      `SELECT observation.observation_id AS observationId, observation.evaluation_id AS evaluationId,
              observation.observed_unit_count AS observedCount
       FROM ev_observations AS observation
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = observation.evaluation_id
       JOIN ev_policy_state AS policy ON policy.programme_id = evaluation.programme_id
       WHERE evaluation.programme_id = ? AND evaluation.mode = 'SHADOW'
         AND evaluation.target = 'COGNITION_RETRY_BUDGET_V1' AND evaluation.state = 'AWAITING_JUDGMENT'
         AND observation.kind = 'SHADOW' AND observation.state = 'OBSERVING'
         AND observation.ends_at_ms > ? AND observation.observed_unit_count < 50
         AND policy.revision = observation.baseline_policy_revision
         AND policy.active_candidate_id IS observation.baseline_candidate_id
         AND policy.active_evaluation_id IS observation.baseline_evaluation_id
         AND observation.baseline_candidate_id IS ? AND observation.baseline_evaluation_id IS ?
       LIMIT 1`,
      input.programmeId,
      input.nowMs,
      input.policyCandidateId,
      input.policyEvaluationId,
    );
    if (observation === undefined) return;
    const inserted = this.db.run(
      `INSERT OR IGNORE INTO ev_evaluation_units
         (evaluation_id, ordinal, unit_id, group_id, split, refs_json)
       VALUES (?, ?, ?, ?, 'VERIFICATION', ?)`,
      observation.evaluationId,
      observation.observedCount,
      input.operationId,
      input.operationId,
      JSON.stringify({ operationId: input.operationId }),
    );
    if (inserted.changes === 1)
      this.db.run('UPDATE ev_observations SET observed_unit_count = observed_unit_count + 1 WHERE observation_id = ?', observation.observationId);
  }

  retryShadowState(programmeId: string) {
    const row = this.db.get<{
      shadowId: string;
      baselineCandidateId: string | null;
      baselineEvaluationId: string | null;
      cursor: number;
      candidateId: string;
      bundleJson: string;
      bindingJson: string;
    }>(
      `SELECT observation.observation_id AS shadowId,
              observation.baseline_candidate_id AS baselineCandidateId,
              observation.baseline_evaluation_id AS baselineEvaluationId,
              observation.cg_terminal_cursor AS cursor,
              candidate.candidate_id AS candidateId,
              candidate.bundle_json AS bundleJson, evaluation.execution_binding_json AS bindingJson
       FROM ev_observations AS observation
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = observation.evaluation_id
       JOIN ev_candidates AS candidate ON candidate.candidate_id = observation.candidate_id
       JOIN ev_policy_state AS policy ON policy.programme_id = evaluation.programme_id
       WHERE evaluation.programme_id = ? AND evaluation.target = 'COGNITION_RETRY_BUDGET_V1'
         AND evaluation.mode = 'SHADOW' AND evaluation.state = 'AWAITING_JUDGMENT'
         AND observation.kind = 'SHADOW' AND observation.state = 'OBSERVING'
         AND observation.ends_at_ms > ? AND observation.observed_unit_count < 50
         AND policy.revision = observation.baseline_policy_revision
         AND policy.active_candidate_id IS observation.baseline_candidate_id
         AND policy.active_evaluation_id IS observation.baseline_evaluation_id
       LIMIT 1`,
      programmeId,
      Date.now(),
    );
    if (row === undefined) return null;
    const bundle = BehaviorPolicyBundleSchema.parse(JSON.parse(row.bundleJson));
    const binding = JSON.parse(row.bindingJson) as { baselineCap?: number; profileBindingDigest?: string };
    if (binding.baselineCap === undefined || binding.profileBindingDigest === undefined || bundle.cognition.maxRetryRounds === null) return null;
    return {
      shadowId: row.shadowId,
      baselineCandidateId: row.baselineCandidateId,
      baselineEvaluationId: row.baselineEvaluationId,
      cursor: row.cursor,
      pendingOperationIds: this.db
        .all<{ unit_id: string }>(
          'SELECT unit_id FROM ev_evaluation_units WHERE evaluation_id = ? AND candidate_result_json IS NULL ORDER BY ordinal LIMIT 50',
          row.shadowId,
        )
        .map((unit) => unit.unit_id),
      baselineCap: binding.baselineCap,
      candidateCap: bundle.cognition.maxRetryRounds,
      profileBindingDigest: binding.profileBindingDigest,
      guidanceAssetId: bundle.cognition.guidanceText === '' ? null : this.guidanceAssetId(row.candidateId),
    };
  }

  recordRetryShadowTrace(input: Parameters<EvolutionRepository['recordRetryShadowTrace']>[0]): boolean {
    const row = this.db.get<{ evaluationId: string }>(
      `SELECT observation.evaluation_id AS evaluationId
       FROM ev_observations AS observation JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = observation.evaluation_id
       WHERE observation.observation_id = ? AND observation.kind = 'SHADOW' AND observation.state = 'OBSERVING'
         AND observation.cg_terminal_cursor = ? AND observation.ends_at_ms > ? AND observation.observed_unit_count < 50
         AND evaluation.state = 'AWAITING_JUDGMENT'`,
      input.shadowId,
      input.previousCursor,
      Date.now(),
    );
    if (row === undefined || input.terminalSeq <= input.previousCursor) return false;
    const captured = this.db.get(
      `SELECT 1 FROM ev_evaluation_units WHERE evaluation_id = ? AND unit_id = ? AND candidate_result_json IS NULL`,
      row.evaluationId,
      input.operationId,
    );
    if (captured !== undefined && input.comparison !== null) {
      const dependencies = [...new Map(input.dependencies.map((dependency) => [JSON.stringify(dependency), dependency])).values()];
      const existingDependencies =
        this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_dependencies WHERE evaluation_id = ?', row.evaluationId)?.count ?? 0;
      const missingDependencies = dependencies.filter(
        (dependency) =>
          this.db.get(
            `SELECT 1 FROM ev_dependencies WHERE evaluation_id = ? AND owner = ? AND ref_kind = ? AND ref_id = ? AND ref_generation = ?`,
            row.evaluationId,
            dependency.owner,
            dependency.refKind,
            dependency.refId,
            dependency.refGeneration,
          ) === undefined,
      ).length;
      const withinDependencyLimit = existingDependencies + missingDependencies <= 1_000;
      const result = withinDependencyLimit
        ? input.comparison
        : { kind: 'INPUT_UNAVAILABLE' as const, baselineAttempts: null, candidateAttempts: null, baselineLatencyMs: null, candidateLatencyMs: null };
      this.db.run(
        `UPDATE ev_evaluation_units SET refs_json = ?, baseline_result_json = ?, candidate_result_json = ?
         WHERE evaluation_id = ? AND unit_id = ? AND candidate_result_json IS NULL`,
        JSON.stringify({ operationId: input.operationId, terminalAtMs: input.terminalAtMs }),
        JSON.stringify({ kind: result.kind, attempts: result.baselineAttempts, latencyMs: result.baselineLatencyMs }),
        JSON.stringify({ kind: result.kind, attempts: result.candidateAttempts, latencyMs: result.candidateLatencyMs }),
        row.evaluationId,
        input.operationId,
      );
      for (const dependency of withinDependencyLimit ? dependencies : []) {
        this.db.run(
          `INSERT OR IGNORE INTO ev_dependencies (evaluation_id, owner, ref_kind, ref_id, ref_generation)
           VALUES (?, ?, ?, ?, ?)`,
          row.evaluationId,
          dependency.owner,
          dependency.refKind,
          dependency.refId,
          dependency.refGeneration,
        );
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

  cognitionRetryHistory(programmeId: string) {
    const latest = this.db.get<{ evaluation_id: string }>(
      `SELECT evaluation_id FROM ev_evaluations WHERE programme_id = ? AND mode = 'OFFLINE'
       AND target = 'COGNITION_RETRY_BUDGET_V1' ORDER BY created_at_ms DESC, evaluation_id DESC LIMIT 1`,
      programmeId,
    );
    const rows = this.db.all<{ evaluation_id: string; operation_id: string; split: string }>(
      `SELECT evaluation.evaluation_id, unit.unit_id AS operation_id, unit.split
       FROM ev_evaluation_units AS unit JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = unit.evaluation_id
       WHERE evaluation.programme_id = ? AND evaluation.mode = 'OFFLINE' AND evaluation.target = 'COGNITION_RETRY_BUDGET_V1'
       ORDER BY evaluation.created_at_ms DESC, evaluation.evaluation_id DESC, unit.ordinal`,
      programmeId,
    );
    return {
      latestOperationIds: latest === undefined ? [] : rows.filter((row) => row.evaluation_id === latest.evaluation_id).map((row) => row.operation_id),
      verificationOperationIds: rows.filter((row) => row.split === 'VERIFICATION').map((row) => row.operation_id),
    };
  }

  freezeCognitionRetryEvaluation(input: Parameters<EvolutionRepository['freezeCognitionRetryEvaluation']>[0]): void {
    this.reserveEvaluationSlot();
    if ((this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_candidates')?.count ?? 0) >= 200)
      throw new EvolutionCapacityExceeded('EVOLUTION_CANDIDATE_CAPACITY');
    const bundle = BehaviorPolicyBundleSchema.parse({
      ...nextBehaviorPolicyBundle(input.baselineBundle),
      cognition: { ...input.baselineBundle.cognition, maxRetryRounds: input.candidateCap },
    });
    this.db.run(
      `INSERT INTO ev_candidates (candidate_id, programme_id, parent_candidate_id, target, bundle_json, payload_digest,
         training_evaluation_id, prediction_json, rationale_code, binding_json, producer_version, created_at_ms, proposal_expires_at_ms)
       VALUES (?, ?, ?, 'COGNITION_RETRY_BUDGET_V1', ?, ?, ?, ?, 'OBSERVED_RETRY_PREFIX', ?, 'COGNITION_RETRY_V1', ?, ?)`,
      input.candidateId,
      input.programmeId,
      input.baselineCandidateId,
      JSON.stringify(bundle),
      behaviorPolicyDigest(bundle),
      input.evaluationId,
      JSON.stringify({
        kind: 'OBSERVED',
        baselineAttempts: input.gate.verification.baseline,
        candidateAttempts: input.gate.verification.candidate,
        recoveryGain: input.gate.verification.recoveryGain,
      }),
      JSON.stringify({ profileBindingDigest: input.profileBindingDigest }),
      input.nowMs,
      input.validUntilMs,
    );
    this.db.run(
      `INSERT INTO ev_evaluations (evaluation_id, programme_id, mode, intent, target, candidate_id, baseline_candidate_id,
         state, result_json, metric_version, valid_until_ms, restore_epoch, activation_precondition_json,
         execution_binding_json, input_validity_json, created_at_ms, updated_at_ms)
       VALUES (?, ?, 'OFFLINE', 'NEW_CANDIDATE', 'COGNITION_RETRY_BUDGET_V1', ?, ?,
         'PASS', ?, 'COGNITION_RETRY_V1', ?, ?, ?, ?, '{}', ?, ?)`,
      input.evaluationId,
      input.programmeId,
      input.candidateId,
      input.baselineCandidateId,
      JSON.stringify(input.gate),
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
        baselineCap: input.baselineCap,
        userMaxRounds: input.userMaxRounds,
      }),
      input.nowMs,
      input.nowMs,
    );
    for (const [ordinal, unit] of input.units.entries()) {
      this.db.run(
        `INSERT INTO ev_evaluation_units (evaluation_id, ordinal, unit_id, group_id, split, refs_json,
           baseline_result_json, candidate_result_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        input.evaluationId,
        ordinal,
        unit.operationId,
        unit.groupId,
        unit.split,
        JSON.stringify({ operationId: unit.operationId, terminalAtMs: unit.terminalAtMs }),
        JSON.stringify({ kind: unit.comparison.kind, attempts: unit.comparison.baselineAttempts, latencyMs: unit.comparison.baselineLatencyMs }),
        JSON.stringify({ kind: unit.comparison.kind, attempts: unit.comparison.candidateAttempts, latencyMs: unit.comparison.candidateLatencyMs }),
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
      'UPDATE ev_programme SET last_analysis_day = ?, last_analysis_unit_count = ? WHERE programme_id = ?',
      new Date(input.nowMs).toISOString().slice(0, 10),
      input.units.length,
      input.programmeId,
    );
    this.advanceCommandGeneration(input.programmeId);
  }
}
