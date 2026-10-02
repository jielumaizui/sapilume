import { type BehaviorPolicyBundle, BehaviorPolicyBundleSchema, behaviorPolicyDigest } from '../../modules/evolution/behavior-policy.js';
import type { EvolutionConfiguration } from '../../modules/evolution/evolution-configuration.js';
import type { EvolutionDependency } from '../../modules/evolution/evolution-persistence-contract.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { capabilityContentPinnedSql } from './capability-content-pins.js';
import { clearCapabilityEvaluationContent } from './capability-evaluation-content.js';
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
    protected readonly capabilityEvidence: SourceEvidence | null = null,
  ) {}

  reserveCandidateSlot(): void {
    const count =
      this.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ev_candidates AS candidate
      LEFT JOIN ev_capability_bodies AS body ON body.candidate_id = candidate.candidate_id
      WHERE candidate.target != 'TASK_CAPABILITY_V1' OR body.content_state = 'AVAILABLE'
        OR json_extract(candidate.bundle_json,'$.kind') = 'PRODUCT_CHANGE_V1'`)?.count ?? 0;
    if (count >= 200) throw new EvolutionCapacityExceeded('EVOLUTION_CANDIDATE_CAPACITY');
  }

  protected reserveEvaluationSlot(): void {
    if (this.availableEvaluationSlots() === 0) throw new EvolutionCapacityExceeded('EVOLUTION_EVALUATION_CAPACITY');
  }

  availableEvaluationSlots(): number {
    const count = this.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM ev_evaluations WHERE retention_class = 'MATERIALIZED'")!.count;
    return Math.max(0, 100 - count);
  }

  protected advanceCommandGeneration(programmeId: string): void {
    this.db.run('UPDATE ev_programme SET command_generation = command_generation + 1 WHERE programme_id = ?', programmeId);
  }

  reclaimEvaluationHistoryQuantum(limit: number, userRequested = false): 'SPACE' | 'PROGRESS' | 'BLOCKED' {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('EVOLUTION_CLEANUP_QUANTUM_INVALID');
    return this.transact(() => {
      const count = this.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM ev_evaluations WHERE retention_class = 'MATERIALIZED'")?.count ?? 0;
      if (count === 0 || (!userRequested && count < 100)) return 'SPACE';
      const oldest = this.db.get<{ evaluation_id: string; candidate_id: string | null }>(
        `SELECT evaluation.evaluation_id, evaluation.candidate_id FROM ev_evaluations AS evaluation
       WHERE evaluation.retention_class = 'MATERIALIZED' AND evaluation.state IN ('NO_CANDIDATE', 'PASS', 'FAIL', 'INSUFFICIENT', 'INVALIDATED', 'CANCELLED')
         AND NOT EXISTS (SELECT 1 FROM ev_policy_state AS policy
           WHERE policy.active_evaluation_id = evaluation.evaluation_id OR policy.previous_evaluation_id = evaluation.evaluation_id)
         AND NOT (${capabilityContentPinnedSql('evaluation.candidate_id')})
         AND NOT EXISTS (SELECT 1 FROM ar_run_coordination_records AS run
           WHERE run.state = 'OPEN' AND run.policy_evaluation_id = evaluation.evaluation_id)
         AND NOT EXISTS (SELECT 1 FROM ev_observations AS observation
           WHERE (observation.evaluation_id = evaluation.evaluation_id OR observation.source_evaluation_id = evaluation.evaluation_id)
             AND observation.state = 'OBSERVING')
         AND NOT EXISTS (SELECT 1 FROM ev_observations AS observation
           WHERE observation.baseline_evaluation_id = evaluation.evaluation_id OR observation.source_evaluation_id = evaluation.evaluation_id)
         AND NOT EXISTS (SELECT 1 FROM ev_candidates AS candidate
           WHERE candidate.training_evaluation_id = evaluation.evaluation_id AND candidate.candidate_id != evaluation.candidate_id)
         AND NOT EXISTS (SELECT 1 FROM ev_evaluations AS child
           WHERE child.evaluation_id != evaluation.evaluation_id
             AND json_extract(child.execution_binding_json, '$.contextQaEvaluationId') = evaluation.evaluation_id)
         AND (evaluation.candidate_id IS NULL OR (
           NOT EXISTS (SELECT 1 FROM ev_evaluations AS other
             WHERE other.evaluation_id != evaluation.evaluation_id
               AND (other.candidate_id = evaluation.candidate_id OR other.baseline_candidate_id = evaluation.candidate_id)
               AND (evaluation.target != 'TASK_CAPABILITY_V1' OR other.state IN ('PROPOSING','QUEUED','RUNNING','AWAITING_JUDGMENT')))
           AND NOT EXISTS (SELECT 1 FROM ev_candidates AS child WHERE child.parent_candidate_id = evaluation.candidate_id
             AND evaluation.target != 'TASK_CAPABILITY_V1')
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
        const deleted = this.db.run(
          `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${where} ORDER BY rowid LIMIT ?)`,
          ...parameters,
          remaining,
        ).changes;
        remaining -= deleted;
        if (table === 'ev_command_receipts' && deleted > 0) {
          const programmeId = this.db.get<{ programme_id: string }>(
            'SELECT programme_id FROM ev_evaluations WHERE evaluation_id = ?',
            evaluationId,
          )?.programme_id;
          if (programmeId !== undefined) this.advanceCommandGeneration(programmeId);
        }
        return this.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table} WHERE ${where}`, ...parameters)?.count === 0;
      };
      if (!deleteBatch('ev_observation_units', 'observation_id IN (SELECT observation_id FROM ev_observations WHERE evaluation_id = ?)', evaluationId))
        return 'PROGRESS';
      if (!deleteBatch('ev_observations', 'evaluation_id = ?', evaluationId)) return 'PROGRESS';
      if (
        !deleteBatch(
          'ev_command_receipts',
          `(result_ref IN (?, ?) OR command_id IN (SELECT command_id FROM uc_behavior_approvals WHERE evaluation_id = ?)
          OR CASE WHEN kind = 'EVALUATION_CREATE' THEN json_extract(result_ref, '$.evaluationId') = ? ELSE 0 END)`,
          evaluationId,
          oldest.candidate_id,
          evaluationId,
          evaluationId,
        )
      )
        return 'PROGRESS';
      if (!deleteBatch('uc_behavior_activation_authorizations', 'evaluation_id = ?', evaluationId)) return 'PROGRESS';
      if (!deleteBatch('uc_behavior_approvals', 'evaluation_id = ?', evaluationId)) return 'PROGRESS';
      if (!deleteBatch('ev_work', 'evaluation_id = ?', evaluationId)) return 'PROGRESS';
      if (!deleteBatch('ev_dependencies', 'evaluation_id = ?', evaluationId)) return 'PROGRESS';
      if (!deleteBatch('ev_evaluation_units', 'evaluation_id = ?', evaluationId)) return 'PROGRESS';
      const protocol = this.db.get('SELECT 1 FROM ev_capability_protocols WHERE evaluation_id = ?', evaluationId);
      if (protocol !== undefined) {
        if (remaining === 0) return 'PROGRESS';
        const cleanup = clearCapabilityEvaluationContent(this.db, evaluationId, 'HISTORY_CAPACITY_CLEANUP', remaining);
        if (!cleanup.done) return 'PROGRESS';
        remaining = cleanup.remaining;
        if (remaining < (oldest.candidate_id === null ? 2 : 4)) return 'PROGRESS';
        if (oldest.candidate_id !== null) {
          this.db.run(
            "UPDATE ev_capability_bodies SET manifest_json = NULL, content_state = 'CLEARED' WHERE candidate_id = ? AND content_state = 'AVAILABLE'",
            oldest.candidate_id,
          );
          this.db.run(
            "UPDATE ev_learning_attempts SET explanation = NULL, state = 'INVALIDATED', reason_code = 'HISTORY_CAPACITY_CLEANUP' WHERE candidate_id = ?",
            oldest.candidate_id,
          );
        }
        this.db.run(
          `UPDATE ev_evaluations SET retention_class = 'IDENTITY_ONLY', state = 'INVALIDATED', candidate_id = NULL,
           baseline_candidate_id = NULL, result_json = NULL, activation_precondition_json = '{}',
           execution_binding_json = '{}', input_validity_json = '{}' WHERE evaluation_id = ?`,
          evaluationId,
        );
        return 'SPACE';
      }
      if (remaining < (oldest.candidate_id === null ? 1 : 2)) return 'PROGRESS';
      this.db.run('DELETE FROM ev_evaluations WHERE evaluation_id = ?', evaluationId);
      if (oldest.candidate_id !== null) this.db.run('DELETE FROM ev_candidates WHERE candidate_id = ?', oldest.candidate_id);
      return 'SPACE';
    });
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
    }>(
      `SELECT evaluation_id AS evaluationId, state, target, mode, intent,
              candidate_id AS candidateId, revision, created_at_ms AS createdAtMs,
              valid_until_ms AS validUntilMs
       FROM ev_evaluations WHERE programme_id = ? AND retention_class = 'MATERIALIZED'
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

  evaluationCounts(programmeId: string) {
    return (
      this.db.get<{ total: number; inProgress: number; awaitingJudgment: number; passed: number }>(
        `SELECT COUNT(*) AS total,
              COALESCE(SUM(state IN ('PROPOSING', 'QUEUED', 'RUNNING')), 0) AS inProgress,
              COALESCE(SUM(state = 'AWAITING_JUDGMENT'), 0) AS awaitingJudgment,
              COALESCE(SUM(state = 'PASS'), 0) AS passed
       FROM ev_evaluations WHERE programme_id = ? AND retention_class = 'MATERIALIZED'`,
        programmeId,
      ) ?? { total: 0, inProgress: 0, awaitingJudgment: 0, passed: 0 }
    );
  }

  latestEvaluationState(programmeId: string) {
    return (
      this.db.get<{ evaluationId: string; state: string; revision: number; reasonCode: string | null }>(
        `SELECT evaluation_id AS evaluationId, state, revision,
              json_extract(result_json, '$.reasonCode') AS reasonCode
       FROM ev_evaluations WHERE programme_id = ? AND mode = 'OFFLINE' AND retention_class = 'MATERIALIZED'
       ORDER BY created_at_ms DESC, evaluation_id DESC LIMIT 1`,
        programmeId,
      ) ?? null
    );
  }

  evaluationSummary(userId: string, evaluationId: string) {
    return (
      this.db.get<{
        evaluationId: string;
        state: string;
        target: string;
        mode: string;
        intent: string;
        candidateId: string | null;
        baselineCandidateId: string | null;
        revision: number;
        validityGeneration: number;
        validUntilMs: number;
        createdAtMs: number;
        resultJson: string | null;
        bundleJson: string | null;
        baselineBundleJson: string | null;
        baselineBudgetPercent: number | null;
      }>(
        `SELECT evaluation.evaluation_id AS evaluationId, evaluation.state, evaluation.target, evaluation.mode, evaluation.intent,
              evaluation.candidate_id AS candidateId, evaluation.baseline_candidate_id AS baselineCandidateId, evaluation.revision,
              evaluation.validity_generation AS validityGeneration,
              evaluation.valid_until_ms AS validUntilMs,
              evaluation.created_at_ms AS createdAtMs, evaluation.result_json AS resultJson,
              candidate.bundle_json AS bundleJson, baseline.bundle_json AS baselineBundleJson,
              json_extract(evaluation.activation_precondition_json, '$.budgetPercent') AS baselineBudgetPercent
       FROM ev_evaluations AS evaluation
       JOIN ev_programme AS programme ON programme.programme_id = evaluation.programme_id
       LEFT JOIN ev_candidates AS candidate ON candidate.candidate_id = evaluation.candidate_id
       LEFT JOIN ev_candidates AS baseline ON baseline.candidate_id = evaluation.baseline_candidate_id
       WHERE evaluation.evaluation_id = ? AND programme.user_id = ?`,
        evaluationId,
        userId,
      ) ?? null
    );
  }

  evaluationUsage(evaluationId: string) {
    const capability = this.db.get("SELECT 1 FROM ev_evaluations WHERE evaluation_id = ? AND target = 'TASK_CAPABILITY_V1'", evaluationId) !== undefined;
    const binding = capability
      ? `work.evaluation_id = ? OR work.learning_attempt_id IN
           (SELECT learning_attempt_id FROM ev_learning_attempts WHERE evaluation_id = ?)
           OR attempt.action_execution_id IN (SELECT execution_id FROM ev_capability_trial_results WHERE evaluation_id = ?)`
      : 'work.evaluation_id = ?';
    return (
      this.db.get<{ attempts: number; knownInputTokens: number; knownOutputTokens: number; unknownUsage: number }>(
        `SELECT COUNT(*) AS attempts,
              COALESCE(SUM(COALESCE(attempt.input_tokens, 0)), 0) AS knownInputTokens,
              COALESCE(SUM(COALESCE(attempt.output_tokens, 0)), 0) AS knownOutputTokens,
              COALESCE(SUM(attempt.input_tokens IS NULL OR attempt.output_tokens IS NULL), 0) AS unknownUsage
       FROM ev_model_attempts AS attempt LEFT JOIN ev_work AS work ON work.work_id = attempt.work_id
       WHERE (${binding}) AND attempt.state != 'RESERVED'`,
        ...(capability ? [evaluationId, evaluationId, evaluationId] : [evaluationId]),
      ) ?? { attempts: 0, knownInputTokens: 0, knownOutputTokens: 0, unknownUsage: 0 }
    );
  }

  evaluationUnitCounts(evaluationId: string) {
    if (this.db.get("SELECT 1 FROM ev_evaluations WHERE evaluation_id = ? AND target = 'TASK_CAPABILITY_V1'", evaluationId) !== undefined) {
      return this.db.get<{ training: number; verification: number; unavailableOutput: number }>(
        `SELECT COALESCE(SUM(split = 'TRAINING'),0) AS training,
          COALESCE(SUM(split = 'VERIFICATION'),0) AS verification,
          COALESCE(SUM(split = 'VERIFICATION' AND content_state = 'CLEARED'),0) AS unavailableOutput
         FROM ev_capability_cases WHERE evaluation_id = ?`,
        evaluationId,
      )!;
    }
    return (
      this.db.get<{ training: number; verification: number; unavailableOutput: number }>(
        `SELECT COALESCE(SUM(split = 'TRAINING'), 0) AS training,
              COALESCE(SUM(split = 'VERIFICATION'), 0) AS verification,
              COALESCE(SUM(split = 'VERIFICATION' AND (invalidation_reason IS NOT NULL OR candidate_result_json IS NULL)), 0) AS unavailableOutput
       FROM ev_evaluation_units WHERE evaluation_id = ?`,
        evaluationId,
      ) ?? { training: 0, verification: 0, unavailableOutput: 0 }
    );
  }

  activationCandidate(userId: string, evaluationId: string) {
    if (!this.settings.read().canUseValidated) return null;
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
        target:
          | 'CONTEXT_SELECTION_V1'
          | 'COGNITION_GUIDANCE_V1'
          | 'COGNITION_RETRY_BUDGET_V1'
          | 'SAPILUME_LLM_ROUTE_V1'
          | 'IMPROVEMENT_NUDGE_V1'
          | 'DECISION_SUPPORT_DELIVERY_V1';
        profileBindingDigest: string | null;
        cognitionUserMaxRounds: number | null;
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
              evaluation.intent, evaluation.target,
              json_extract(evaluation.execution_binding_json, '$.profileBindingDigest') AS profileBindingDigest,
              json_extract(evaluation.execution_binding_json, '$.userMaxRounds') AS cognitionUserMaxRounds
       FROM ev_evaluations AS evaluation
       JOIN ev_candidates AS candidate ON candidate.candidate_id = evaluation.candidate_id
       JOIN ev_programme AS programme ON programme.programme_id = evaluation.programme_id
       WHERE evaluation.evaluation_id = ? AND programme.user_id = ?
         AND evaluation.state = 'PASS'`,
        evaluationId,
        userId,
      ) ?? null
    );
  }

  contextQaEvaluationId(evaluationId: string): string | null {
    const row = this.db.get<{ target: string; bindingJson: string }>(
      'SELECT target, execution_binding_json AS bindingJson FROM ev_evaluations WHERE evaluation_id = ?',
      evaluationId,
    );
    if (row === undefined) return null;
    if (row.target === 'CONTEXT_SELECTION_V1' || row.target === 'SAPILUME_LLM_ROUTE_V1') return evaluationId;
    const binding = JSON.parse(row.bindingJson) as { contextQaEvaluationId?: unknown };
    return typeof binding.contextQaEvaluationId === 'string' ? binding.contextQaEvaluationId : null;
  }

  guidanceAssetId(candidateId: string): string | null {
    return (
      this.db.get<{ candidate_id: string }>(
        `WITH RECURSIVE lineage(candidate_id, parent_candidate_id, target, depth) AS (
         SELECT candidate_id, parent_candidate_id, target, 0 FROM ev_candidates WHERE candidate_id = ?
         UNION ALL
         SELECT parent.candidate_id, parent.parent_candidate_id, parent.target, lineage.depth + 1
         FROM ev_candidates AS parent JOIN lineage ON parent.candidate_id = lineage.parent_candidate_id
         WHERE lineage.depth < 200
       )
       SELECT candidate_id FROM lineage WHERE target = 'COGNITION_GUIDANCE_V1' ORDER BY depth LIMIT 1`,
        candidateId,
      )?.candidate_id ?? null
    );
  }

  contextAssetId(candidateId: string): string | null {
    return (
      this.db.get<{ candidate_id: string }>(
        `WITH RECURSIVE lineage(candidate_id, parent_candidate_id, target, depth) AS (
         SELECT candidate_id, parent_candidate_id, target, 0 FROM ev_candidates WHERE candidate_id = ?
         UNION ALL
         SELECT parent.candidate_id, parent.parent_candidate_id, parent.target, lineage.depth + 1
         FROM ev_candidates AS parent JOIN lineage ON parent.candidate_id = lineage.parent_candidate_id
         WHERE lineage.depth < 200
       )
       SELECT candidate_id FROM lineage WHERE target = 'CONTEXT_SELECTION_V1' ORDER BY depth LIMIT 1`,
        candidateId,
      )?.candidate_id ?? null
    );
  }

  candidateBundle(candidateId: string): BehaviorPolicyBundle | null {
    const row = this.db.get<{ bundle_json: string; payload_digest: string }>(
      'SELECT bundle_json, payload_digest FROM ev_candidates WHERE candidate_id = ?',
      candidateId,
    );
    if (row === undefined) return null;
    const bundle = BehaviorPolicyBundleSchema.parse(JSON.parse(row.bundle_json));
    return behaviorPolicyDigest(bundle) === row.payload_digest ? bundle : null;
  }

  cognitionSupportEvaluations(candidateId: string): { readonly guidance: string | null; readonly retry: string | null } {
    const lineage = this.db.all<{ target: string; evaluationId: string }>(
      `WITH RECURSIVE lineage(candidate_id, parent_candidate_id, target, training_evaluation_id, depth) AS (
         SELECT candidate_id, parent_candidate_id, target, training_evaluation_id, 0
         FROM ev_candidates WHERE candidate_id = ?
         UNION ALL
         SELECT parent.candidate_id, parent.parent_candidate_id, parent.target, parent.training_evaluation_id, lineage.depth + 1
         FROM ev_candidates AS parent JOIN lineage ON parent.candidate_id = lineage.parent_candidate_id
         WHERE lineage.depth < 200
       )
       SELECT target, training_evaluation_id AS evaluationId FROM lineage
       WHERE target IN ('COGNITION_GUIDANCE_V1', 'COGNITION_RETRY_BUDGET_V1') ORDER BY depth`,
      candidateId,
    );
    return {
      guidance: lineage.find((entry) => entry.target === 'COGNITION_GUIDANCE_V1')?.evaluationId ?? null,
      retry: lineage.find((entry) => entry.target === 'COGNITION_RETRY_BUDGET_V1')?.evaluationId ?? null,
    };
  }

  contextShadowSource(userId: string, candidateId: string) {
    const row = this.db.get<{
      evaluationId: string;
      programmeId: string;
      validUntilMs: number;
      restoreEpoch: number;
      payloadDigest: string;
      bundleJson: string;
      bindingJson: string;
      preconditionJson: string;
    }>(
      `SELECT evaluation.evaluation_id AS evaluationId, evaluation.programme_id AS programmeId,
              evaluation.valid_until_ms AS validUntilMs, evaluation.restore_epoch AS restoreEpoch,
              candidate.payload_digest AS payloadDigest, candidate.bundle_json AS bundleJson,
              candidate.binding_json AS bindingJson,
              evaluation.activation_precondition_json AS preconditionJson
       FROM ev_evaluations AS evaluation
       JOIN ev_candidates AS candidate ON candidate.candidate_id = evaluation.candidate_id
       JOIN ev_programme AS programme ON programme.programme_id = evaluation.programme_id
       WHERE programme.user_id = ? AND candidate.candidate_id = ? AND evaluation.mode = 'OFFLINE'
         AND evaluation.intent = 'NEW_CANDIDATE'
         AND evaluation.target = 'CONTEXT_SELECTION_V1'
         AND evaluation.state IN ('AWAITING_JUDGMENT', 'PASS')
       ORDER BY evaluation.created_at_ms DESC, evaluation.evaluation_id DESC LIMIT 1`,
      userId,
      candidateId,
    );
    if (row === undefined) return null;
    const bundle = BehaviorPolicyBundleSchema.parse(JSON.parse(row.bundleJson));
    if (behaviorPolicyDigest(bundle) !== row.payloadDigest) return null;
    const binding = JSON.parse(row.bindingJson) as { kind?: string };
    const precondition = JSON.parse(row.preconditionJson) as { candidateId?: string | null; evaluationId?: string | null; policyRevision?: number };
    return {
      evaluationId: row.evaluationId,
      programmeId: row.programmeId,
      validUntilMs: row.validUntilMs,
      restoreEpoch: row.restoreEpoch,
      payloadDigest: row.payloadDigest,
      baselineCandidateId: precondition.candidateId ?? null,
      baselineEvaluationId: precondition.evaluationId ?? null,
      baselinePolicyRevision: precondition.policyRevision ?? null,
      candidateBudgetPercent: bundle.context.optionalBudgetPercent,
      remote: binding.kind === 'CONTEXT_REMOTE_PREVIEW',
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
      bindingJson: string;
    }>(
      `SELECT evaluation.programme_id AS programmeId, candidate.bundle_json AS bundleJson,
              candidate.payload_digest AS payloadDigest, candidate.binding_json AS bindingJson,
              json_extract(evaluation.activation_precondition_json, '$.budgetPercent') AS baselineBudgetPercent
       FROM ev_evaluations AS evaluation
       JOIN ev_candidates AS candidate ON candidate.candidate_id = evaluation.candidate_id
       WHERE evaluation.evaluation_id = ? AND evaluation.mode = 'SHADOW'
         AND evaluation.state = 'AWAITING_JUDGMENT'`,
      evaluationId,
    );
    if (row === undefined) return null;
    const bundle = BehaviorPolicyBundleSchema.parse(JSON.parse(row.bundleJson));
    if (behaviorPolicyDigest(bundle) !== row.payloadDigest) return null;
    const binding = JSON.parse(row.bindingJson) as { kind?: string };
    return {
      programmeId: row.programmeId,
      candidateBudgetPercent: bundle.context.optionalBudgetPercent,
      baselineBudgetPercent: row.baselineBudgetPercent,
      remote: binding.kind === 'CONTEXT_REMOTE_PREVIEW',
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
    readonly baselineContextPolicy: BehaviorPolicyBundle['context'];
    readonly remote: boolean;
    readonly nowMs: number;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
  }): void {
    this.reserveEvaluationSlot();
    const binding = JSON.stringify({
      candidateId: input.baselineCandidateId,
      evaluationId: input.baselineEvaluationId,
      budgetPercent: input.baselineBudgetPercent,
      contextPolicy: input.baselineContextPolicy,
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
      JSON.stringify({ sourceEvaluationId: input.sourceEvaluationId, remote: input.remote }),
      input.nowMs,
      input.nowMs,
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
    return this.db.transaction(() => {
      const work = this.db.get<{ evaluation_id: string }>(
        `SELECT evaluation_id FROM ev_work WHERE work_id = ? AND state = 'CLAIMED'
         AND claim_token = ? AND lease_until_ms > ?`,
        workId,
        claimToken,
        nowMs,
      );
      if (work === undefined) return false;
      const identity = this.shadowEvaluationIdentity(work.evaluation_id);
      if (identity === null) return false;
      const pending = this.shadowPendingUnits(work.evaluation_id)[0];
      return (
        this.db.run(
          `UPDATE ev_work SET state = ?, claim_token = NULL, lease_until_ms = NULL,
             next_step = ?, current_unit_ordinal = ?, next_due_at_ms = ?
           WHERE work_id = ? AND state = 'CLAIMED' AND claim_token = ?`,
          pending === undefined ? 'COMPLETED' : 'PENDING',
          identity.remote ? 'SELECT' : 'LOCAL',
          pending?.ordinal ?? 0,
          nowMs,
          workId,
          claimToken,
        ).changes === 1
      );
    });
  }

  cancelShadow(input: { readonly programmeId: string; readonly shadowId: string; readonly reasonCode: string; readonly nowMs: number }): boolean {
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

  settleDueShadows(programmeId: string, nowMs: number): number {
    for (const work of this.db.all<{ work_id: string }>(
      `SELECT work.work_id FROM ev_work AS work
       JOIN ev_observations AS observation ON observation.evaluation_id = work.evaluation_id
       JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = work.evaluation_id
       WHERE evaluation.programme_id = ? AND observation.kind = 'SHADOW' AND observation.state = 'OBSERVING'
         AND (observation.ends_at_ms <= ? OR observation.observed_unit_count >= 50)
         AND work.state IN ('PENDING', 'CLAIMED')
       ORDER BY work.work_id LIMIT 100`,
      programmeId,
      nowMs,
    )) {
      this.db.run(
        `UPDATE ev_model_attempts SET state = 'UNKNOWN', error_code = 'UNKNOWN_ATTEMPT', settled_at_ms = ?
         WHERE work_id = ? AND state IN ('RESERVED', 'SENT')`,
        nowMs,
        work.work_id,
      );
      this.db.run(
        `UPDATE ev_work SET state = 'CANCELLED', claim_token = NULL, lease_until_ms = NULL
         WHERE work_id = ? AND state IN ('PENDING', 'CLAIMED')`,
        work.work_id,
      );
    }
    let settled = 0;
    for (const row of this.db.all<{ evaluation_id: string; observation_id: string; target: string }>(
      `SELECT evaluation.evaluation_id, observation.observation_id, evaluation.target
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
      const facts = this.db.get<{ total: number; evaluable: number; technicalViolations: number; unknown: number; unjudged: number }>(
        row.target === 'COGNITION_RETRY_BUDGET_V1'
          ? `SELECT COUNT(*) AS total,
                COALESCE(SUM(json_extract(candidate_result_json, '$.kind') NOT IN ('INPUT_UNAVAILABLE', 'CENSORED')), 0) AS evaluable,
                COALESCE(SUM(json_extract(candidate_result_json, '$.kind') = 'RECOVERY_LOSS'), 0) AS technicalViolations,
                COALESCE(SUM(candidate_result_json IS NULL OR
                  json_extract(candidate_result_json, '$.kind') IN ('INPUT_UNAVAILABLE', 'CENSORED')), 0) AS unknown,
                0 AS unjudged
         FROM ev_evaluation_units WHERE evaluation_id = ?`
          : row.target === 'COGNITION_GUIDANCE_V1'
            ? `SELECT COUNT(*) AS total,
                COALESCE(SUM(baseline_result_json IS NOT NULL AND candidate_result_json IS NOT NULL
                  AND invalidation_reason IS NULL), 0) AS evaluable,
                COALESCE(SUM(json_extract(candidate_result_json, '$.failureCode') IS NOT NULL), 0) AS technicalViolations,
                COALESCE(SUM(candidate_result_json IS NULL OR invalidation_reason IS NOT NULL), 0) AS unknown,
                COALESCE(SUM(judgment_ref IS NULL), 0) AS unjudged
         FROM ev_evaluation_units WHERE evaluation_id = ?`
            : `SELECT COUNT(*) AS total,
                COALESCE(SUM(baseline_result_json IS NOT NULL AND candidate_result_json IS NOT NULL AND invalidation_reason IS NULL), 0) AS evaluable,
                COALESCE(SUM(invalidation_reason IN ('NEEDED_CONTEXT_MISSING', 'QA_MODEL_FAILURE', 'QA_OUTPUT_BUDGET')), 0) AS technicalViolations,
                COALESCE(SUM(candidate_result_json IS NULL AND (invalidation_reason IS NULL OR invalidation_reason NOT IN
                  ('NEEDED_CONTEXT_MISSING', 'QA_MODEL_FAILURE', 'QA_OUTPUT_BUDGET'))), 0) AS unknown,
                COALESCE(SUM(judgment_ref IS NULL), 0) AS unjudged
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
}
