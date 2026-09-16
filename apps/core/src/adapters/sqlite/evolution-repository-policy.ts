import type { EvolutionDependency } from '../../modules/evolution/evolution-persistence-contract.js';
import { BehaviorPolicyBundleSchema, behaviorPolicyDigest } from '../../modules/evolution/behavior-policy.js';
import type { EvolutionConfiguration } from '../../modules/evolution/evolution-configuration.js';
import type { SqliteDatabase } from './database.js';

export class EvolutionCapacityExceeded extends Error {
  constructor(readonly code: 'EVOLUTION_EVALUATION_CAPACITY' | 'EVOLUTION_CANDIDATE_CAPACITY') {
    super(code);
  }
}

export class SqliteEvolutionRepositoryPolicy {
  constructor(
    protected readonly db: SqliteDatabase,
    protected readonly settings: EvolutionConfiguration,
  ) {}

  protected reserveEvaluationSlot(): void {
    const count = this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_evaluations')?.count ?? 0;
    if (count >= 100) throw new EvolutionCapacityExceeded('EVOLUTION_EVALUATION_CAPACITY');
  }

  reclaimEvaluationHistoryQuantum(limit: number): 'SPACE' | 'PROGRESS' | 'BLOCKED' {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('EVOLUTION_CLEANUP_QUANTUM_INVALID');
    if ((this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ev_evaluations')?.count ?? 0) < 100) return 'SPACE';
    const oldest = this.db.get<{ evaluation_id: string; candidate_id: string | null }>(
      `SELECT evaluation.evaluation_id, evaluation.candidate_id FROM ev_evaluations AS evaluation
       WHERE evaluation.state IN ('NO_CANDIDATE', 'PASS', 'FAIL', 'INSUFFICIENT', 'INVALIDATED', 'CANCELLED')
         AND NOT EXISTS (SELECT 1 FROM ev_policy_state AS policy
           WHERE policy.active_evaluation_id = evaluation.evaluation_id OR policy.previous_evaluation_id = evaluation.evaluation_id)
         AND NOT EXISTS (SELECT 1 FROM ar_run_coordination_records AS run
           WHERE run.state = 'OPEN' AND run.policy_evaluation_id = evaluation.evaluation_id)
         AND NOT EXISTS (SELECT 1 FROM ev_observations AS observation
           WHERE (observation.evaluation_id = evaluation.evaluation_id OR observation.source_evaluation_id = evaluation.evaluation_id)
             AND observation.state = 'OBSERVING')
         AND NOT EXISTS (SELECT 1 FROM ev_observations AS observation
           WHERE observation.baseline_evaluation_id = evaluation.evaluation_id OR observation.source_evaluation_id = evaluation.evaluation_id)
         AND NOT EXISTS (SELECT 1 FROM ev_candidates AS candidate
           WHERE candidate.training_evaluation_id = evaluation.evaluation_id AND candidate.candidate_id != evaluation.candidate_id)
         AND (evaluation.candidate_id IS NULL OR (
           NOT EXISTS (SELECT 1 FROM ev_evaluations AS other
             WHERE other.evaluation_id != evaluation.evaluation_id
               AND (other.candidate_id = evaluation.candidate_id OR other.baseline_candidate_id = evaluation.candidate_id))
           AND NOT EXISTS (SELECT 1 FROM ev_candidates AS child WHERE child.parent_candidate_id = evaluation.candidate_id)
           AND NOT EXISTS (SELECT 1 FROM ev_policy_state AS policy
             WHERE policy.active_candidate_id = evaluation.candidate_id OR policy.previous_candidate_id = evaluation.candidate_id)
           AND NOT EXISTS (SELECT 1 FROM ar_run_coordination_records AS run
             WHERE run.state = 'OPEN' AND run.policy_candidate_id = evaluation.candidate_id)
           AND NOT EXISTS (SELECT 1 FROM ev_nudge_presentations AS presentation WHERE presentation.candidate_id = evaluation.candidate_id)
           AND NOT EXISTS (SELECT 1 FROM uc_behavior_approvals AS approval
             WHERE approval.candidate_id = evaluation.candidate_id AND approval.evaluation_id != evaluation.evaluation_id)
           AND NOT EXISTS (SELECT 1 FROM ev_observations AS observation
             WHERE observation.evaluation_id != evaluation.evaluation_id
               AND (observation.candidate_id = evaluation.candidate_id OR observation.baseline_candidate_id = evaluation.candidate_id))
         ))
       ORDER BY evaluation.created_at_ms, evaluation.evaluation_id LIMIT 1`,
    );
    if (oldest === undefined) return 'BLOCKED';
    const evaluationId = oldest.evaluation_id;
    this.db.run(
      `UPDATE ev_evaluations SET state = 'INVALIDATED', validity_generation = validity_generation + 1,
         result_json = '{"reasonCode":"HISTORY_CAPACITY_CLEANUP"}', revision = revision + 1
       WHERE evaluation_id = ? AND state != 'INVALIDATED'`,
      evaluationId,
    );
    let remaining = limit;
    const deleteBatch = (table: string, where: string, ...parameters: (string | null)[]) => {
      if (remaining === 0) return false;
      remaining -= this.db.run(
        `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${where} ORDER BY rowid LIMIT ?)`,
        ...parameters,
        remaining,
      ).changes;
      return this.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table} WHERE ${where}`, ...parameters)?.count === 0;
    };
    if (!deleteBatch('ev_observation_units', 'observation_id IN (SELECT observation_id FROM ev_observations WHERE evaluation_id = ?)', evaluationId))
      return 'PROGRESS';
    if (!deleteBatch('ev_observations', 'evaluation_id = ?', evaluationId)) return 'PROGRESS';
    if (
      !deleteBatch(
        'ev_command_receipts',
        'result_ref IN (?, ?) OR command_id IN (SELECT command_id FROM uc_behavior_approvals WHERE evaluation_id = ?)',
        evaluationId,
        oldest.candidate_id,
        evaluationId,
      )
    )
      return 'PROGRESS';
    if (!deleteBatch('uc_behavior_approvals', 'evaluation_id = ?', evaluationId)) return 'PROGRESS';
    if (!deleteBatch('ev_work', 'evaluation_id = ?', evaluationId)) return 'PROGRESS';
    if (!deleteBatch('ev_dependencies', 'evaluation_id = ?', evaluationId)) return 'PROGRESS';
    if (!deleteBatch('ev_evaluation_units', 'evaluation_id = ?', evaluationId)) return 'PROGRESS';
    if (remaining < (oldest.candidate_id === null ? 1 : 2)) return 'PROGRESS';
    this.db.run('DELETE FROM ev_evaluations WHERE evaluation_id = ?', evaluationId);
    if (oldest.candidate_id !== null) this.db.run('DELETE FROM ev_candidates WHERE candidate_id = ?', oldest.candidate_id);
    return 'SPACE';
  }

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }

  listEvaluations(programmeId: string, after: { readonly createdAtMs: number; readonly evaluationId: string } | null, limit: number, historyOnly: boolean) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 51) throw new Error('EVOLUTION_PAGE_INVALID');
    return this.db.all<{
      evaluationId: string;
      state: string;
      target: string;
      mode: string;
      intent: string;
      candidateId: string | null;
      revision: number;
      createdAtMs: number;
      validUntilMs: number;
      resultJson: string | null;
    }>(
      `SELECT evaluation_id AS evaluationId, state, target, mode, intent,
              candidate_id AS candidateId, revision, created_at_ms AS createdAtMs,
              valid_until_ms AS validUntilMs, result_json AS resultJson
       FROM ev_evaluations WHERE programme_id = ?
         AND (? = 0 OR state IN ('NO_CANDIDATE', 'PASS', 'FAIL', 'INSUFFICIENT', 'INVALIDATED', 'CANCELLED'))
         AND (? IS NULL OR created_at_ms < ? OR (created_at_ms = ? AND evaluation_id < ?))
       ORDER BY created_at_ms DESC, evaluation_id DESC LIMIT ?`,
      programmeId,
      historyOnly ? 1 : 0,
      after?.createdAtMs ?? null,
      after?.createdAtMs ?? null,
      after?.createdAtMs ?? null,
      after?.evaluationId ?? null,
      limit,
    );
  }

  evaluationSummary(userId: string, evaluationId: string) {
    return (
      this.db.get<{
        evaluationId: string;
        state: string;
        mode: string;
        intent: string;
        candidateId: string | null;
        revision: number;
        validityGeneration: number;
        validUntilMs: number;
        createdAtMs: number;
        resultJson: string | null;
        bundleJson: string | null;
        baselineBudgetPercent: number | null;
      }>(
        `SELECT evaluation.evaluation_id AS evaluationId, evaluation.state, evaluation.mode, evaluation.intent,
              evaluation.candidate_id AS candidateId, evaluation.revision,
              evaluation.validity_generation AS validityGeneration,
              evaluation.valid_until_ms AS validUntilMs,
              evaluation.created_at_ms AS createdAtMs, evaluation.result_json AS resultJson,
              candidate.bundle_json AS bundleJson,
              json_extract(evaluation.activation_precondition_json, '$.budgetPercent') AS baselineBudgetPercent
       FROM ev_evaluations AS evaluation
       JOIN ev_programme AS programme ON programme.programme_id = evaluation.programme_id
       LEFT JOIN ev_candidates AS candidate ON candidate.candidate_id = evaluation.candidate_id
       WHERE evaluation.evaluation_id = ? AND programme.user_id = ?`,
        evaluationId,
        userId,
      ) ?? null
    );
  }

  contextActivationCandidate(userId: string, evaluationId: string) {
    if (!this.settings.read().enabled) return null;
    return (
      this.db.get<{
        programmeId: string;
        programmeRevision: number;
        candidateId: string;
        bundleJson: string;
        payloadDigest: string;
        evaluationRevision: number;
        validityGeneration: number;
        validUntilMs: number;
        restoreEpoch: number;
        baselineCandidateId: string | null;
        baselinePolicyRevision: number;
        baselineEvaluationId: string | null;
        suspendedEvaluationId: string | null;
        intent: 'NEW_CANDIDATE' | 'RENEW_ACTIVE' | 'REQUALIFY_SUSPENDED';
      }>(
        `SELECT evaluation.programme_id AS programmeId, programme.revision AS programmeRevision,
              candidate.candidate_id AS candidateId, candidate.bundle_json AS bundleJson,
              candidate.payload_digest AS payloadDigest, evaluation.revision AS evaluationRevision,
              evaluation.validity_generation AS validityGeneration,
              evaluation.valid_until_ms AS validUntilMs, evaluation.restore_epoch AS restoreEpoch,
              evaluation.baseline_candidate_id AS baselineCandidateId,
              json_extract(evaluation.activation_precondition_json, '$.evaluationId') AS baselineEvaluationId,
              json_extract(evaluation.activation_precondition_json, '$.suspendedEvaluationId') AS suspendedEvaluationId,
              json_extract(evaluation.activation_precondition_json, '$.policyRevision') AS baselinePolicyRevision,
              evaluation.intent
       FROM ev_evaluations AS evaluation
       JOIN ev_candidates AS candidate ON candidate.candidate_id = evaluation.candidate_id
       JOIN ev_programme AS programme ON programme.programme_id = evaluation.programme_id
       WHERE evaluation.evaluation_id = ? AND programme.user_id = ?
         AND evaluation.state = 'PASS' AND evaluation.target = 'CONTEXT_SELECTION_V1'`,
        evaluationId,
        userId,
      ) ?? null
    );
  }

  contextShadowSource(userId: string, candidateId: string) {
    const row = this.db.get<{
      evaluationId: string;
      programmeId: string;
      validUntilMs: number;
      restoreEpoch: number;
      payloadDigest: string;
      bundleJson: string;
    }>(
      `SELECT evaluation.evaluation_id AS evaluationId, evaluation.programme_id AS programmeId,
              evaluation.valid_until_ms AS validUntilMs, evaluation.restore_epoch AS restoreEpoch,
              candidate.payload_digest AS payloadDigest, candidate.bundle_json AS bundleJson
       FROM ev_evaluations AS evaluation
       JOIN ev_candidates AS candidate ON candidate.candidate_id = evaluation.candidate_id
       JOIN ev_programme AS programme ON programme.programme_id = evaluation.programme_id
       WHERE programme.user_id = ? AND candidate.candidate_id = ? AND evaluation.mode = 'OFFLINE'
         AND evaluation.state IN ('AWAITING_JUDGMENT', 'PASS')
       ORDER BY evaluation.created_at_ms DESC, evaluation.evaluation_id DESC LIMIT 1`,
      userId,
      candidateId,
    );
    if (row === undefined) return null;
    const bundle = BehaviorPolicyBundleSchema.parse(JSON.parse(row.bundleJson));
    if (behaviorPolicyDigest(bundle) !== row.payloadDigest || (bundle.context.optionalBudgetPercent !== 75 && bundle.context.optionalBudgetPercent !== 50))
      return null;
    return {
      evaluationId: row.evaluationId,
      programmeId: row.programmeId,
      validUntilMs: row.validUntilMs,
      restoreEpoch: row.restoreEpoch,
      payloadDigest: row.payloadDigest,
      candidateBudgetPercent: bundle.context.optionalBudgetPercent,
    };
  }

  currentShadow(programmeId: string) {
    return (
      this.db.get<{
        shadowId: string;
        evaluationId: string;
        candidateId: string;
        baselineCandidateId: string | null;
        baselineEvaluationId: string | null;
        baselinePolicyRevision: number;
        observedUnitCount: number;
        startedAtMs: number;
        endsAtMs: number;
        state: string;
        revision: number;
      }>(
        `SELECT observation.observation_id AS shadowId, evaluation.evaluation_id AS evaluationId,
              evaluation.candidate_id AS candidateId,
              observation.baseline_candidate_id AS baselineCandidateId,
              observation.baseline_evaluation_id AS baselineEvaluationId,
              observation.baseline_policy_revision AS baselinePolicyRevision,
              observation.observed_unit_count AS observedUnitCount,
              observation.started_at_ms AS startedAtMs, observation.ends_at_ms AS endsAtMs,
              observation.state, observation.revision
       FROM ev_observations AS observation
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = observation.evaluation_id
       WHERE evaluation.programme_id = ? AND observation.kind = 'SHADOW'
         AND evaluation.mode = 'SHADOW' AND evaluation.state = 'AWAITING_JUDGMENT'
         AND observation.state = 'OBSERVING'
       LIMIT 1`,
        programmeId,
      ) ?? null
    );
  }

  shadowEvaluationIdentity(evaluationId: string) {
    const row = this.db.get<{
      programmeId: string;
      bundleJson: string;
      payloadDigest: string;
      baselineBudgetPercent: 100 | 75 | 50;
    }>(
      `SELECT evaluation.programme_id AS programmeId, candidate.bundle_json AS bundleJson,
              candidate.payload_digest AS payloadDigest,
              json_extract(evaluation.activation_precondition_json, '$.budgetPercent') AS baselineBudgetPercent
       FROM ev_evaluations AS evaluation
       JOIN ev_candidates AS candidate ON candidate.candidate_id = evaluation.candidate_id
       WHERE evaluation.evaluation_id = ? AND evaluation.mode = 'SHADOW'
         AND evaluation.state = 'AWAITING_JUDGMENT'`,
      evaluationId,
    );
    if (row === undefined) return null;
    const bundle = BehaviorPolicyBundleSchema.parse(JSON.parse(row.bundleJson));
    if (behaviorPolicyDigest(bundle) !== row.payloadDigest || (bundle.context.optionalBudgetPercent !== 75 && bundle.context.optionalBudgetPercent !== 50))
      return null;
    return {
      programmeId: row.programmeId,
      candidateBudgetPercent: bundle.context.optionalBudgetPercent,
      baselineBudgetPercent: row.baselineBudgetPercent,
    };
  }

  startContextShadow(input: {
    readonly shadowId: string;
    readonly programmeId: string;
    readonly candidateId: string;
    readonly sourceEvaluationId: string;
    readonly baselineCandidateId: string | null;
    readonly baselineEvaluationId: string | null;
    readonly baselinePolicyRevision: number;
    readonly baselineBudgetPercent: 100 | 75 | 50;
    readonly nowMs: number;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
  }): void {
    this.reserveEvaluationSlot();
    const binding = JSON.stringify({
      candidateId: input.baselineCandidateId,
      evaluationId: input.baselineEvaluationId,
      budgetPercent: input.baselineBudgetPercent,
      policyRevision: input.baselinePolicyRevision,
    });
    this.db.run(
      `INSERT INTO ev_evaluations (
         evaluation_id, programme_id, mode, intent, target, candidate_id, baseline_candidate_id,
         state, metric_version, valid_until_ms, restore_epoch, activation_precondition_json,
         execution_binding_json, input_validity_json, created_at_ms, updated_at_ms
       ) VALUES (?, ?, 'SHADOW', 'NEW_CANDIDATE', 'CONTEXT_SELECTION_V1', ?, ?,
                 'AWAITING_JUDGMENT', 'CONTEXT_SHADOW_V1', ?, ?, ?, ?, '{}', ?, ?)`,
      input.shadowId,
      input.programmeId,
      input.candidateId,
      input.baselineCandidateId,
      input.validUntilMs,
      input.restoreEpoch,
      binding,
      JSON.stringify({ sourceEvaluationId: input.sourceEvaluationId }),
      input.nowMs,
      input.nowMs,
    );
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
         source_evaluation_id, started_at_ms, ends_at_ms
       ) VALUES (?, ?, ?, 'SHADOW', 'OBSERVING', ?, ?, ?, ?, ?, ?)`,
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

  captureContextShadowFrame(input: {
    readonly programmeId: string;
    readonly runId: string;
    readonly packId: string;
    readonly baselineCandidateId: string | null;
    readonly baselineEvaluationId: string | null;
    readonly nowMs: number;
  }): void {
    if (!this.settings.read().enabled) return;
    const shadow = this.currentShadow(input.programmeId);
    if (shadow === null) return;
    const policy = this.policyState(input.programmeId);
    if (
      policy.revision !== shadow.baselinePolicyRevision ||
      policy.activeCandidateId !== shadow.baselineCandidateId ||
      policy.activeEvaluationId !== shadow.baselineEvaluationId
    ) {
      this.cancelContextShadow({ programmeId: input.programmeId, shadowId: shadow.shadowId, reasonCode: 'BASELINE_CHANGED', nowMs: input.nowMs });
      return;
    }
    if (
      input.nowMs >= shadow.endsAtMs ||
      shadow.observedUnitCount >= 50 ||
      input.baselineCandidateId !== shadow.baselineCandidateId ||
      input.baselineEvaluationId !== shadow.baselineEvaluationId
    )
      return;
    const inserted = this.db.run(
      `INSERT OR IGNORE INTO ev_evaluation_units (
         evaluation_id, ordinal, unit_id, group_id, split, refs_json
       ) VALUES (?, ?, ?, ?, 'VERIFICATION', ?)`,
      shadow.evaluationId,
      shadow.observedUnitCount,
      input.runId,
      input.runId,
      JSON.stringify({ feedbackRefs: [], runIds: [input.runId], packId: input.packId }),
    );
    if (inserted.changes !== 1) return;
    this.db.run(
      `UPDATE ev_observations SET observed_unit_count = observed_unit_count + 1,
         revision = revision + 1 WHERE observation_id = ? AND observed_unit_count < 50`,
      shadow.shadowId,
    );
    this.db.run(
      `INSERT OR IGNORE INTO ev_dependencies (evaluation_id, owner, ref_kind, ref_id, ref_generation)
       VALUES (?, 'AR', 'RUN', ?, '1')`,
      shadow.evaluationId,
      input.runId,
    );
    this.db.run(
      `INSERT INTO ev_work (work_id, evaluation_id, kind, state, next_due_at_ms, created_at_ms)
       VALUES (?, ?, 'EVALUATION', 'PENDING', ?, ?)
       ON CONFLICT (work_id) DO UPDATE SET state = 'PENDING', next_due_at_ms = excluded.next_due_at_ms
       WHERE ev_work.state = 'COMPLETED'`,
      `evaluation:${shadow.evaluationId}`,
      shadow.evaluationId,
      input.nowMs,
      input.nowMs,
    );
  }

  shadowPendingUnits(evaluationId: string) {
    return this.db.all<{ ordinal: number; unitId: string; runId: string; packId: string }>(
      `SELECT ordinal, unit_id AS unitId,
              json_extract(refs_json, '$.runIds[0]') AS runId,
              json_extract(refs_json, '$.packId') AS packId
       FROM ev_evaluation_units WHERE evaluation_id = ? AND candidate_result_json IS NULL
         AND invalidation_reason IS NULL ORDER BY ordinal LIMIT 50`,
      evaluationId,
    );
  }

  finishShadowBatch(workId: string, claimToken: string, nowMs: number): boolean {
    const changed = this.db.run(
      `UPDATE ev_work SET state = 'COMPLETED', claim_token = NULL, lease_until_ms = NULL
       WHERE work_id = ? AND state = 'CLAIMED' AND claim_token = ? AND lease_until_ms > ?`,
      workId,
      claimToken,
      nowMs,
    );
    return changed.changes === 1;
  }

  cancelContextShadow(input: { readonly programmeId: string; readonly shadowId: string; readonly reasonCode: string; readonly nowMs: number }): boolean {
    const state = input.reasonCode === 'USER_CANCELLED' ? 'CANCELLED' : 'INVALIDATED';
    const changed = this.db.run(
      `UPDATE ev_evaluations SET state = ?, revision = revision + 1,
         result_json = ?, updated_at_ms = ?
       WHERE evaluation_id = ? AND programme_id = ? AND mode = 'SHADOW' AND state = 'AWAITING_JUDGMENT'`,
      state,
      JSON.stringify({ reasonCode: input.reasonCode }),
      input.nowMs,
      input.shadowId,
      input.programmeId,
    );
    if (changed.changes !== 1) return false;
    this.db.run(
      `UPDATE ev_observations SET state = 'INVALIDATED', revision = revision + 1,
         result_json = ? WHERE observation_id = ? AND kind = 'SHADOW'`,
      JSON.stringify({ reasonCode: input.reasonCode }),
      input.shadowId,
    );
    this.db.run(
      `UPDATE ev_work SET state = 'CANCELLED', claim_token = NULL, lease_until_ms = NULL
       WHERE evaluation_id = ? AND state IN ('PENDING', 'CLAIMED')`,
      input.shadowId,
    );
    return true;
  }

  settleDueContextShadows(programmeId: string, nowMs: number): number {
    let settled = 0;
    for (const row of this.db.all<{ evaluation_id: string; observation_id: string }>(
      `SELECT evaluation.evaluation_id, observation.observation_id
       FROM ev_evaluations AS evaluation
       JOIN ev_observations AS observation ON observation.evaluation_id = evaluation.evaluation_id
       WHERE evaluation.programme_id = ? AND evaluation.mode = 'SHADOW'
         AND evaluation.state = 'AWAITING_JUDGMENT' AND observation.state = 'OBSERVING'
         AND (observation.ends_at_ms <= ? OR observation.observed_unit_count >= 50)
         AND NOT EXISTS (SELECT 1 FROM ev_work WHERE evaluation_id = evaluation.evaluation_id
           AND state IN ('PENDING', 'CLAIMED')) LIMIT 100`,
      programmeId,
      nowMs,
    )) {
      const facts = this.db.get<{ total: number; ready: number; unknown: number }>(
        `SELECT COUNT(*) AS total, COALESCE(SUM(candidate_result_json IS NOT NULL), 0) AS ready,
                COALESCE(SUM(candidate_result_json IS NULL), 0) AS unknown
         FROM ev_evaluation_units WHERE evaluation_id = ?`,
        row.evaluation_id,
      );
      this.db.run(
        `UPDATE ev_evaluations SET state = 'INSUFFICIENT', revision = revision + 1,
           result_json = ?, updated_at_ms = ? WHERE evaluation_id = ?`,
        JSON.stringify({ reasonCode: 'SHADOW_OBSERVATION_ONLY', ...facts }),
        nowMs,
        row.evaluation_id,
      );
      this.db.run(
        `UPDATE ev_observations SET state = 'INCONCLUSIVE', revision = revision + 1,
           result_json = ? WHERE observation_id = ?`,
        JSON.stringify({ reasonCode: 'SHADOW_OBSERVATION_ONLY', ...facts }),
        row.observation_id,
      );
      settled += 1;
    }
    return settled;
  }

  evaluationDependencies(evaluationId: string): readonly EvolutionDependency[] {
    const rows = this.db.all<{
      owner: EvolutionDependency['owner'];
      ref_kind: EvolutionDependency['refKind'];
      ref_id: string;
      ref_generation: string;
    }>(
      `SELECT owner, ref_kind, ref_id, ref_generation FROM ev_dependencies
       WHERE evaluation_id = ? ORDER BY owner, ref_kind, ref_id LIMIT 1001`,
      evaluationId,
    );
    if (rows.length > 1_000) throw new Error('EVOLUTION_DEPENDENCY_LIMIT');
    return rows.map((row) => ({
      owner: row.owner,
      refKind: row.ref_kind,
      refId: row.ref_id,
      refGeneration: row.ref_generation,
    }));
  }

  policyState(programmeId: string) {
    const row = this.db.get<{
      revision: number;
      state: 'BASELINE' | 'ACTIVE' | 'SUSPENDED';
      active_candidate_id: string | null;
      active_evaluation_id: string | null;
      active_approval_id: string | null;
      previous_candidate_id: string | null;
      previous_evaluation_id: string | null;
      previous_approval_id: string | null;
      observation_state: string | null;
      reason_code: string | null;
      updated_at_ms: number;
    }>(
      `SELECT policy.*,
              (SELECT observation.state FROM ev_observations AS observation
               WHERE observation.evaluation_id = policy.active_evaluation_id
               ORDER BY observation.started_at_ms DESC LIMIT 1) AS observation_state
         FROM ev_policy_state AS policy WHERE policy.programme_id = ?`,
      programmeId,
    );
    if (row === undefined) throw new Error('EVOLUTION_POLICY_STATE_MISSING');
    return {
      revision: row.revision,
      state: row.state,
      activeCandidateId: row.active_candidate_id,
      activeEvaluationId: row.active_evaluation_id,
      activeApprovalId: row.active_approval_id,
      previousCandidateId: row.previous_candidate_id,
      previousEvaluationId: row.previous_evaluation_id,
      previousApprovalId: row.previous_approval_id,
      observationState: row.observation_state,
      reasonCode: row.reason_code,
      updatedAtMs: row.updated_at_ms,
    };
  }

  activateContextPolicy(input: {
    readonly programmeId: string;
    readonly expectedPolicyRevision: number;
    readonly candidateId: string;
    readonly evaluationId: string;
    readonly approvalId: string;
    readonly nowMs: number;
  }): number {
    const prior = this.policyState(input.programmeId);
    if (prior.revision !== input.expectedPolicyRevision) throw new Error('EVOLUTION_POLICY_CONFLICT');
    const changed = this.db.run(
      `UPDATE ev_policy_state SET revision = revision + 1, state = 'ACTIVE',
         active_candidate_id = ?, active_evaluation_id = ?, active_approval_id = ?,
         previous_candidate_id = ?, previous_evaluation_id = ?, previous_approval_id = ?,
         owner_commit_refs_json = ?, reason_code = NULL, updated_at_ms = ?
       WHERE programme_id = ? AND revision = ?`,
      input.candidateId,
      input.evaluationId,
      input.approvalId,
      prior.state === 'ACTIVE' ? prior.activeCandidateId : null,
      prior.state === 'ACTIVE' ? prior.activeEvaluationId : null,
      prior.state === 'ACTIVE' ? prior.activeApprovalId : null,
      JSON.stringify({ contextEvaluationId: input.evaluationId }),
      input.nowMs,
      input.programmeId,
      input.expectedPolicyRevision,
    );
    if (changed.changes !== 1) throw new Error('EVOLUTION_POLICY_CONFLICT');
    this.db.run(
      `INSERT INTO ev_observations (
         observation_id, evaluation_id, candidate_id, kind, state, started_at_ms, ends_at_ms
       ) VALUES (?, ?, ?, 'ACTIVE', 'OBSERVING', ?, ?)`,
      input.approvalId,
      input.evaluationId,
      input.candidateId,
      input.nowMs,
      input.nowMs + 14 * 86_400_000,
    );
    return prior.revision + 1;
  }

  renewContextPolicy(input: {
    readonly programmeId: string;
    readonly expectedPolicyRevision: number;
    readonly candidateId: string;
    readonly baselineEvaluationId: string;
    readonly evaluationId: string;
    readonly approvalId: string;
    readonly nowMs: number;
  }): number {
    const changed = this.db.run(
      `UPDATE ev_policy_state SET revision = revision + 1,
         active_evaluation_id = ?, active_approval_id = ?, owner_commit_refs_json = ?,
         reason_code = NULL, updated_at_ms = ?
       WHERE programme_id = ? AND revision = ? AND state = 'ACTIVE'
         AND active_candidate_id = ? AND active_evaluation_id = ?`,
      input.evaluationId,
      input.approvalId,
      JSON.stringify({ contextEvaluationId: input.evaluationId }),
      input.nowMs,
      input.programmeId,
      input.expectedPolicyRevision,
      input.candidateId,
      input.baselineEvaluationId,
    );
    if (changed.changes !== 1) throw new Error('EVOLUTION_POLICY_CONFLICT');
    this.db.run(
      `INSERT INTO ev_observations (
         observation_id, evaluation_id, candidate_id, kind, state, started_at_ms, ends_at_ms
       ) VALUES (?, ?, ?, 'ACTIVE', 'OBSERVING', ?, ?)`,
      input.approvalId,
      input.evaluationId,
      input.candidateId,
      input.nowMs,
      input.nowMs + 14 * 86_400_000,
    );
    return input.expectedPolicyRevision + 1;
  }

  activeContextPolicy(userId: string, nowMs: number) {
    if (!this.settings.read().enabled) return null;
    const row = this.db.get<{
      candidateId: string;
      evaluationId: string;
      validityGeneration: number;
      payloadDigest: string;
      validUntilMs: number;
      bundleJson: string;
    }>(
      `SELECT candidate.candidate_id AS candidateId, evaluation.evaluation_id AS evaluationId,
              evaluation.validity_generation AS validityGeneration,
              candidate.payload_digest AS payloadDigest, evaluation.valid_until_ms AS validUntilMs,
              candidate.bundle_json AS bundleJson
       FROM ev_policy_state AS policy
       JOIN ev_programme AS programme ON programme.programme_id = policy.programme_id
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = policy.active_evaluation_id
       JOIN ev_candidates AS candidate ON candidate.candidate_id = policy.active_candidate_id
       JOIN sl_schema_metadata AS schema ON schema.metadata_id = 1
       WHERE programme.user_id = ? AND policy.state = 'ACTIVE'
         AND evaluation.state = 'PASS' AND evaluation.restore_epoch = schema.restore_epoch
         AND evaluation.valid_until_ms > ?`,
      userId,
      nowMs,
    );
    if (row === undefined) return null;
    const bundle = BehaviorPolicyBundleSchema.parse(JSON.parse(row.bundleJson));
    if (behaviorPolicyDigest(bundle) !== row.payloadDigest || (bundle.context.optionalBudgetPercent !== 75 && bundle.context.optionalBudgetPercent !== 50)) {
      throw new Error('EVOLUTION_ACTIVE_POLICY_CORRUPT');
    }
    return {
      candidateId: row.candidateId,
      evaluationId: row.evaluationId,
      validityGeneration: row.validityGeneration,
      payloadDigest: row.payloadDigest,
      validUntilMs: row.validUntilMs,
      optionalBudgetPercent: bundle.context.optionalBudgetPercent,
    };
  }

  contextPolicyTokenValid(userId: string, evaluationId: string, validityGeneration: number, payloadDigest: string, nowMs: number): boolean {
    if (!this.settings.read().enabled) return false;
    return (
      this.db.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM ev_evaluations AS evaluation
       JOIN ev_candidates AS candidate ON candidate.candidate_id = evaluation.candidate_id
       JOIN ev_programme AS programme ON programme.programme_id = evaluation.programme_id
       JOIN ev_policy_state AS policy ON policy.programme_id = programme.programme_id
       JOIN sl_schema_metadata AS schema ON schema.metadata_id = 1
       WHERE programme.user_id = ? AND policy.state = 'ACTIVE'
         AND evaluation.evaluation_id = ? AND evaluation.state = 'PASS'
         AND evaluation.validity_generation = ? AND candidate.payload_digest = ?
         AND evaluation.restore_epoch = schema.restore_epoch AND evaluation.valid_until_ms > ?`,
        userId,
        evaluationId,
        validityGeneration,
        payloadDigest,
        nowMs,
      )?.count === 1
    );
  }
}
