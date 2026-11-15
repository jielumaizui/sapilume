import { randomUUID } from 'node:crypto';
import { capabilityDigest, decodeExecutableCapabilityRevision } from '../../modules/evolution/capability-revision.js';
import type { EvolutionCapabilityRepository } from '../../modules/evolution/evolution-capability-contract.js';
import { type LearningMethodProtocol, LearningMethodProtocolSchema } from '../../modules/evolution/learning-method-protocol.js';
import { canonicalJson } from '../../support/canonical-json.js';
import { actionStepComputeChargeSql } from './action-computation-sql.js';
import { SqliteEvolutionRepositoryCapabilityWork } from './evolution-repository-capability-work.js';

/** L3 is an ORCHESTRATOR subject of the existing EV evaluation and work owners. */
export class SqliteEvolutionRepositoryLearningMethod extends SqliteEvolutionRepositoryCapabilityWork {
  protected comparisonBudgetCurrent(outerEvaluationId: string, timeoutMs: number): boolean {
    return this.learningMethodBudget(outerEvaluationId, timeoutMs);
  }
  learningMethodProtocol(evaluationId: string): LearningMethodProtocol | null {
    const row = this.db.get<{ execution_binding_json: string }>(
      `SELECT execution_binding_json FROM ev_evaluations
      WHERE evaluation_id = ? AND target = 'LEARNING_METHOD_V1' AND execution_role = 'ORCHESTRATOR'
        AND retention_class = 'MATERIALIZED'`,
      evaluationId,
    );
    if (row === undefined) return null;
    const binding = JSON.parse(row.execution_binding_json) as { learningMethodProtocol?: unknown };
    const result = LearningMethodProtocolSchema.safeParse(binding.learningMethodProtocol);
    return result.success ? result.data : null;
  }
  freezeLearningMethodProtocol(programmeId: string, raw: LearningMethodProtocol): void {
    const protocol = LearningMethodProtocolSchema.parse(raw);
    this.transact(() => {
      if (
        !this.settings.read().canLearn ||
        this.db.get(
          `SELECT 1 FROM ev_evaluations WHERE programme_id = ?
        AND execution_role = 'ORCHESTRATOR' AND state IN ('PROPOSING','QUEUED','RUNNING','AWAITING_JUDGMENT')`,
          programmeId,
        )
      )
        throw new Error('CAPABILITY_LEARNING_BUSY');
      this.reserveEvaluationSlot();
      this.db.run(
        `INSERT INTO ev_evaluations (evaluation_id,programme_id,mode,intent,target,state,metric_version,valid_until_ms,
        restore_epoch,activation_precondition_json,execution_binding_json,input_validity_json,created_at_ms,updated_at_ms,execution_role)
        VALUES (?,?,'OFFLINE','NEW_CANDIDATE','LEARNING_METHOD_V1','PROPOSING','LEARNING_METHOD_PROTOCOL_V1',?,?,'{}',?,'{}',?,?,'ORCHESTRATOR')`,
        protocol.evaluationId,
        programmeId,
        protocol.validUntilMs,
        this.currentRestoreEpoch(),
        canonicalJson({ learningMethodProtocol: protocol }),
        protocol.createdAtMs,
        protocol.createdAtMs,
      );
    });
  }
  queueLearningMethodEvaluation(evaluationId: string): void {
    this.db.run(
      `INSERT OR IGNORE INTO ev_work (work_id,evaluation_id,kind,state,next_due_at_ms,created_at_ms,next_step)
      SELECT ?,evaluation_id,'EVALUATION','PENDING',?,?,'LOCAL' FROM ev_evaluations
      WHERE evaluation_id = ? AND target = 'LEARNING_METHOD_V1' AND execution_role = 'ORCHESTRATOR' AND state = 'QUEUED'`,
      randomUUID(),
      Date.now(),
      Date.now(),
      evaluationId,
    );
  }
  learningMethodCandidate(evaluationId: string): string | null {
    return (
      this.db.get<{ candidate_id: string | null }>(
        'SELECT candidate_id FROM ev_evaluations WHERE evaluation_id = ? AND target = ?',
        evaluationId,
        'LEARNING_METHOD_V1',
      )?.candidate_id ?? null
    );
  }
  learningMethodOutcome(evaluationId: string) {
    return (
      this.db.get<{ state: string; resultJson: string | null; validUntilMs: number }>(
        `SELECT state,result_json AS resultJson,
      valid_until_ms AS validUntilMs FROM ev_evaluations WHERE evaluation_id = ? AND target = 'LEARNING_METHOD_V1'`,
        evaluationId,
      ) ?? null
    );
  }
  learningMethodWaiting(evaluationId: string): boolean {
    return (
      this.db.get(
        `SELECT 1 WHERE EXISTS (SELECT 1 FROM ev_work AS work WHERE work.evaluation_id = ?
        AND work.state = 'PENDING' AND work.wait_reason IS NOT NULL)
        OR EXISTS (SELECT 1 FROM ev_learning_attempts AS learning WHERE learning.orchestrator_evaluation_id = ?
      AND (EXISTS (SELECT 1 FROM ev_work AS work WHERE work.learning_attempt_id = learning.learning_attempt_id
        AND work.state = 'PENDING' AND work.next_due_at_ms > ?)
      OR EXISTS (SELECT 1 FROM ac_executions AS action LEFT JOIN ev_training_permits AS permit
        ON permit.execution_id = action.execution_id LEFT JOIN ev_capability_trial_results AS trial
        ON trial.execution_id = action.execution_id WHERE action.failure_code = 'WAIT_NEXT_DAY'
        AND (permit.learning_attempt_id = learning.learning_attempt_id OR trial.evaluation_id = learning.evaluation_id))))`,
        evaluationId,
        evaluationId,
        Date.now(),
      ) !== undefined
    );
  }
  learningMethodActivationSubject(userId: string, evaluationId: string): ReturnType<EvolutionCapabilityRepository['learningMethodActivationSubject']> {
    const row = this.db.get<{ programmeId: string; manifestJson: string; digest: string; evaluationRevision: number }>(
      `SELECT evaluation.programme_id AS programmeId,body.manifest_json AS manifestJson,body.manifest_digest AS digest,
        evaluation.revision AS evaluationRevision FROM ev_evaluations AS evaluation
       JOIN ev_programme AS programme ON programme.programme_id = evaluation.programme_id
       JOIN ev_capability_bodies AS body ON body.candidate_id = evaluation.candidate_id
       JOIN ev_candidates AS candidate ON candidate.candidate_id = body.candidate_id AND candidate.programme_id = evaluation.programme_id
       JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = candidate.learning_attempt_id
         AND learning.evaluation_id = evaluation.evaluation_id AND learning.output_role = 'LEARNING_METHOD'
       WHERE programme.user_id = ? AND evaluation.evaluation_id = ? AND evaluation.target = 'LEARNING_METHOD_V1'
         AND evaluation.execution_role = 'ORCHESTRATOR' AND evaluation.state = 'PASS'
         AND json_extract(evaluation.result_json,'$.state') = 'QUALIFIED'
         AND json_extract(evaluation.result_json,'$.metrics.completedAttempts') = 24
         AND evaluation.restore_epoch = ? AND evaluation.valid_until_ms > ? AND evaluation.retention_class = 'MATERIALIZED'
         AND candidate.target = 'LEARNING_METHOD_V1' AND body.role = 'LEARNING_METHOD' AND body.content_state = 'AVAILABLE'`,
      userId,
      evaluationId,
      this.currentRestoreEpoch(),
      Date.now(),
    );
    const protocol = this.learningMethodProtocol(evaluationId);
    if (row === undefined || protocol === null) return null;
    const usage = this.learningMethodUsage(evaluationId);
    if (
      usage.tokens === null ||
      usage.modelCalls > protocol.budget.maxModelCalls ||
      usage.reservedTokens > protocol.budget.maxTokens ||
      usage.elapsedMs > protocol.budget.maxElapsedMs
    )
      return null;
    const revision = decodeExecutableCapabilityRevision(JSON.parse(row.manifestJson));
    if (revision === null) return null;
    return revision.role !== 'LEARNING_METHOD' || capabilityDigest(revision) !== row.digest ? null : { ...row, revision, protocol };
  }
  learningMethodLeaves(evaluationId: string, phase: 'TRAINING' | 'VERIFICATION') {
    return this.db.all<{
      learningAttemptId: string;
      ordinal: number;
      evaluationId: string | null;
      state: string;
      criticalFailure: number;
      success: 0 | 1 | null;
    }>(
      `SELECT learning.learning_attempt_id AS learningAttemptId,learning.comparison_ordinal AS ordinal,learning.evaluation_id AS evaluationId,
        CASE WHEN evaluation.state IN ('PROPOSING','QUEUED','RUNNING','AWAITING_JUDGMENT') THEN evaluation.state ELSE learning.state END AS state,
        EXISTS (SELECT 1 FROM ev_capability_trial_results AS trial JOIN ev_learning_attempts AS sibling ON sibling.evaluation_id = trial.evaluation_id
          WHERE sibling.root_learning_attempt_id = learning.root_learning_attempt_id
          AND json_extract(trial.score_json,'$.criticalFailure') = 1) AS criticalFailure,
        CASE WHEN evaluation.state = 'PASS' AND (? = 'TRAINING' OR json_extract(evaluation.result_json,'$.state') = 'QUALIFIED') THEN 1
          WHEN evaluation.state IN ('INSUFFICIENT','INVALIDATED') OR learning.state = 'INTERRUPTED_UNKNOWN' THEN NULL
          ELSE 0 END AS success
       FROM ev_learning_attempts AS learning LEFT JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = learning.evaluation_id
       WHERE learning.orchestrator_evaluation_id = ? AND learning.comparison_phase = ?
         AND NOT EXISTS (SELECT 1 FROM ev_learning_attempts AS next WHERE next.retry_of_learning_attempt_id = learning.learning_attempt_id)
       ORDER BY learning.comparison_ordinal LIMIT 24`,
      phase,
      evaluationId,
      phase,
    );
  }
  learningMethodLeafScope(evaluationId: string) {
    const row = this.db.get<{
      orchestrator_evaluation_id: string | null;
      comparison_phase: 'TRAINING' | 'VERIFICATION' | null;
      comparison_ordinal: number | null;
    }>('SELECT orchestrator_evaluation_id,comparison_phase,comparison_ordinal FROM ev_learning_attempts WHERE evaluation_id = ?', evaluationId);
    return row?.orchestrator_evaluation_id == null || row.comparison_phase === null || row.comparison_ordinal === null
      ? null
      : { outerEvaluationId: row.orchestrator_evaluation_id, phase: row.comparison_phase, ordinal: row.comparison_ordinal };
  }
  comparisonInitialLibrary(outerEvaluationId: string): LearningMethodProtocol['initialLibrary'] {
    // This protected lookup is the sole initial library for every child, including after earlier children succeed.
    const protocol = this.learningMethodProtocol(outerEvaluationId);
    if (protocol === null) throw new Error('LEARNING_METHOD_PROTOCOL_UNAVAILABLE');
    return protocol.initialLibrary;
  }
  learningMethodUsage(evaluationId: string) {
    const model = this.db.all<{ state: string; input_tokens: number | null; output_tokens: number | null; latency_ms: number | null }>(
      `SELECT model.state,model.input_tokens,model.output_tokens,model.latency_ms FROM ev_model_attempts AS model
       WHERE model.work_id IN (SELECT work.work_id FROM ev_work AS work JOIN ev_learning_attempts AS learning
         ON learning.learning_attempt_id = work.learning_attempt_id WHERE learning.evaluation_id = ? OR learning.orchestrator_evaluation_id = ?)
       OR model.action_execution_id IN (SELECT permit.execution_id FROM ev_training_permits AS permit JOIN ev_learning_attempts AS learning
         ON learning.learning_attempt_id = permit.learning_attempt_id WHERE learning.orchestrator_evaluation_id = ?)
       OR model.action_execution_id IN (SELECT trial.execution_id FROM ev_capability_trial_results AS trial JOIN ev_learning_attempts AS learning
         ON learning.evaluation_id = trial.evaluation_id WHERE learning.orchestrator_evaluation_id = ?)`,
      evaluationId,
      evaluationId,
      evaluationId,
      evaluationId,
    );
    const elapsed = this.db.get<{ elapsedMs: number }>(
      `SELECT COALESCE(SUM(${actionStepComputeChargeSql('step')}),0) AS elapsedMs
      FROM ac_execution_steps AS step WHERE step.execution_id IN (
        SELECT permit.execution_id FROM ev_training_permits AS permit JOIN ev_learning_attempts AS learning
          ON learning.learning_attempt_id = permit.learning_attempt_id WHERE learning.orchestrator_evaluation_id = ?
        UNION SELECT trial.execution_id FROM ev_capability_trial_results AS trial JOIN ev_learning_attempts AS learning
          ON learning.evaluation_id = trial.evaluation_id WHERE learning.orchestrator_evaluation_id = ?)`,
      evaluationId,
      evaluationId,
    )!.elapsedMs;
    const limit = this.learningMethodProtocol(evaluationId)?.budget.maxTokensPerCall ?? 0;
    return {
      modelCalls: model.length,
      tokens: model.some((row) => row.state !== 'COMPLETED' || row.input_tokens === null || row.output_tokens === null)
        ? null
        : model.reduce((sum, row) => sum + row.input_tokens! + row.output_tokens!, 0),
      reservedTokens: model.reduce(
        (sum, row) => sum + (row.input_tokens === null || row.output_tokens === null ? limit : row.input_tokens + row.output_tokens),
        0,
      ),
      elapsedMs: elapsed + model.reduce((sum, row) => sum + (row.latency_ms ?? 0), 0),
    };
  }
  learningMethodBudget(evaluationId: string, timeoutMs: number): boolean {
    const protocol = this.learningMethodProtocol(evaluationId);
    if (protocol === null || protocol.validUntilMs <= Date.now()) return false;
    const usage = this.learningMethodUsage(evaluationId);
    return (
      usage.modelCalls + 1 <= protocol.budget.maxModelCalls &&
      usage.reservedTokens + protocol.budget.maxTokensPerCall <= protocol.budget.maxTokens &&
      usage.elapsedMs + timeoutMs <= protocol.budget.maxElapsedMs
    );
  }

  learningMethodResourceWait(protocol: LearningMethodProtocol, requiredSlots: number, estimatedCalls: number) {
    const now = Date.now(),
      today = new Date(now).toISOString().slice(0, 10),
      daily = this.settings.read().remoteAttemptBudget,
      envelope = this.settings.autonomy.readEffective().envelope;
    const programme = this.db.get<{
      budget_day: string | null;
      budget_attempts: number;
      budget_tokens: number | null;
    }>(
      `SELECT programme.budget_day,programme.budget_attempts,programme.budget_tokens FROM ev_programme AS programme
        JOIN ev_evaluations AS evaluation ON evaluation.programme_id = programme.programme_id WHERE evaluation.evaluation_id = ?`,
      protocol.evaluationId,
    )!;
    const wait = (reason: 'WAIT_NEXT_DAY' | 'BUDGET_CONFIGURATION_REQUIRED', due: number) => ({ reason, nextDueAtMs: Math.min(due, protocol.validUntilMs) });
    if (daily === 0 || envelope?.dailyTokens === 0 || this.availableEvaluationSlots() < requiredSlots)
      return wait('BUDGET_CONFIGURATION_REQUIRED', now + 60_000);
    const modelDay = programme.budget_day !== null && programme.budget_day >= today ? programme.budget_day : today,
      calls = programme.budget_day === modelDay ? programme.budget_attempts : 0,
      tokens = programme.budget_day === modelDay ? programme.budget_tokens : 0,
      nextModelDay = Date.parse(`${modelDay}T00:00:00.000Z`) + 86_400_000;
    const modelExhausted = calls >= daily || (envelope?.dailyTokens !== undefined && (tokens === null || tokens >= envelope.dailyTokens));
    if (modelExhausted) return wait('WAIT_NEXT_DAY', nextModelDay);
    // Forecast only the remaining experiment; physical sends and compute still reserve in their original owners.
    const futureBuckets = Math.max(0, Math.ceil((protocol.validUntilMs - nextModelDay) / 86_400_000));
    return estimatedCalls > Math.max(0, daily - calls) + futureBuckets * daily ? wait('BUDGET_CONFIGURATION_REQUIRED', now + 60_000) : null;
  }

  deferLearningMethodRetry(evaluationId: string): boolean {
    const scope = this.learningMethodLeafScope(evaluationId);
    const outer = scope === null ? null : this.learningMethodOutcome(scope.outerEvaluationId);
    if (scope === null || outer === null || !['QUEUED', 'RUNNING'].includes(outer.state) || outer.validUntilMs <= Date.now()) return false;
    this.db.run(
      `UPDATE ev_work SET next_due_at_ms = ?, wait_reason = 'BUDGET_CONFIGURATION_REQUIRED'
      WHERE evaluation_id = ? AND kind = 'EVALUATION' AND state = 'PENDING'`,
      Math.min(Date.now() + 60_000, outer.validUntilMs),
      scope.outerEvaluationId,
    );
    return true;
  }
  learningComputationRemaining(executionId: string): number | null {
    const row = this.db.get<{ outerId: string | null }>(
      `SELECT COALESCE(learning.orchestrator_evaluation_id,
      (SELECT child.orchestrator_evaluation_id FROM ev_learning_attempts AS child WHERE child.evaluation_id = trial.evaluation_id)) AS outerId
      FROM ac_executions AS execution LEFT JOIN ev_training_permits AS permit ON permit.execution_id = execution.execution_id
      LEFT JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = permit.learning_attempt_id
      LEFT JOIN ev_capability_trial_results AS trial ON trial.execution_id = execution.execution_id WHERE execution.execution_id = ?`,
      executionId,
    );
    if (row?.outerId == null) return null;
    const protocol = this.learningMethodProtocol(row.outerId);
    const current = this.db.get("SELECT 1 FROM ev_evaluations WHERE evaluation_id = ? AND state IN ('QUEUED','RUNNING')", row.outerId);
    return protocol === null || protocol.validUntilMs <= Date.now() || current === undefined
      ? 0
      : Math.max(0, Math.floor(protocol.budget.maxElapsedMs - this.learningMethodUsage(row.outerId).elapsedMs));
  }
  markComparisonGap(gapId: string, outerId: string): void {
    if (
      this.db.run('UPDATE ev_capability_gaps SET orchestrator_evaluation_id = ? WHERE gap_id = ? AND orchestrator_evaluation_id IS NULL', outerId, gapId)
        .changes !== 1
    )
      throw new Error('LEARNING_METHOD_GAP_SCOPE_INVALID');
  }
  isLearningMethodTrainingLeaf(evaluationId: string): boolean {
    return this.learningMethodLeafScope(evaluationId)?.phase === 'TRAINING';
  }
  learningMethodRework(rootId: string): number {
    return Math.max(
      0,
      this.db.get<{ count: number }>(
        `SELECT count(*) AS count FROM ev_candidates AS candidate
      JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = candidate.learning_attempt_id
      WHERE learning.root_learning_attempt_id = ? AND candidate.target = 'TASK_CAPABILITY_V1'`,
        rootId,
      )!.count - 1,
    );
  }
}
