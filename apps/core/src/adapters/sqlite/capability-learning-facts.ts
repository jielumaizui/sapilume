import { type LearningMethodFact, LearningMethodFactSchema } from '../../modules/evolution/learning-method-facts.js';
import { actionStepComputeChargeSql } from './action-computation-sql.js';
import { SqliteCapabilityLearningExecutions } from './capability-learning-executions.js';

/** Summaries come from settled learning, Action and model owners, once per independent root. */
export abstract class SqliteCapabilityLearningFacts extends SqliteCapabilityLearningExecutions {
  learningMethodFacts(userId: string): readonly LearningMethodFact[] {
    const rows = this.db.all<{ learning_attempt_id: string }>(
      `SELECT learning.learning_attempt_id
      FROM ev_learning_attempts AS learning
      LEFT JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = learning.evaluation_id
      WHERE learning.user_id = ? AND learning.output_role = 'TASK_METHOD' AND learning.orchestrator_evaluation_id IS NULL
        AND learning.state IN ('PREVIEW_READY','FAILED','REJECTED')
        AND (evaluation.state IS NULL OR evaluation.state NOT IN ('PROPOSING','QUEUED','RUNNING','AWAITING_JUDGMENT'))
        AND NOT EXISTS (SELECT 1 FROM ev_learning_attempts AS next
          WHERE next.retry_of_learning_attempt_id = learning.learning_attempt_id)
        AND learning.created_at_ms > COALESCE((SELECT MAX(created_at_ms) FROM ev_learning_attempts
          WHERE user_id = learning.user_id AND output_role = 'LEARNING_METHOD'),0)
      ORDER BY learning.updated_at_ms DESC,learning.learning_attempt_id LIMIT 6`,
      userId,
    );
    const facts: LearningMethodFact[] = [],
      goals = new Set<string>();
    for (const row of rows) {
      const attempt = this.find(row.learning_attempt_id)!;
      const goal = attempt.inputCut.refs[0]?.evidenceSpanId;
      if (goal === undefined || goals.has(goal) || attempt.lineageRefs.length === 0) continue;
      goals.add(goal);
      const candidates = this.db.get<{ count: number }>(
        `SELECT count(*) AS count FROM ev_candidates AS candidate
        JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = candidate.learning_attempt_id
        WHERE learning.root_learning_attempt_id = ?`,
        attempt.rootLearningAttemptId,
      )!.count;
      const usage = this.learningRootUsage(attempt.rootLearningAttemptId);
      const errors = this.db.all<{ family: 'TIME_ALIGNMENT' | 'UNIT_CONVERSION'; failureCode: string }>(
        `SELECT cases.family,COALESCE(json_extract(trial.score_json,'$.failureCode'),'TRAINING_RESULT_MISMATCH') AS failureCode
         FROM ev_capability_trial_results AS trial JOIN ev_capability_cases AS cases ON cases.case_id = trial.case_id
         JOIN ev_learning_attempts AS learning ON learning.evaluation_id = trial.evaluation_id
         WHERE learning.root_learning_attempt_id = ? AND cases.split = 'TRAINING'
           AND cases.family IN ('TIME_ALIGNMENT','UNIT_CONVERSION')
           AND (json_extract(trial.score_json,'$.score') = 0 OR json_extract(trial.score_json,'$.criticalFailure') = 1)
         ORDER BY trial.case_id LIMIT 12`,
        attempt.rootLearningAttemptId,
      );
      const evaluation =
        attempt.evaluationId === null
          ? undefined
          : this.db.get<{ state: string; result_json: string | null }>(
              'SELECT state,result_json FROM ev_evaluations WHERE evaluation_id = ?',
              attempt.evaluationId,
            );
      facts.push(
        LearningMethodFactSchema.parse({
          rootLearningAttemptId: attempt.rootLearningAttemptId,
          learningAttemptId: attempt.learningAttemptId,
          sourceRefs: attempt.lineageRefs,
          finalState: attempt.state,
          failureCode: attempt.reasonCode,
          inputInsufficiency: attempt.reasonCode === 'INSUFFICIENT_INPUT' ? attempt.explanation : null,
          trainingErrors: errors,
          candidates,
          rework: Math.max(0, candidates - 1),
          ...usage,
          costMicrousd: null,
          success:
            evaluation?.state === 'PASS' && evaluation.result_json !== null && (JSON.parse(evaluation.result_json) as { state?: string }).state === 'QUALIFIED'
              ? 1
              : evaluation?.state === 'INSUFFICIENT'
                ? null
                : 0,
          settledAtMs: attempt.updatedAtMs,
        }),
      );
    }
    return facts;
  }

  learningRootUsage(rootId: string): { modelCalls: number; tokens: number | null; elapsedMs: number } {
    const usage = this.db.get<{ modelCalls: number; tokens: number | null; elapsedMs: number }>(
      `SELECT count(*) AS modelCalls,
        CASE WHEN count(*) <> count(model.input_tokens+model.output_tokens) OR
          SUM(CASE WHEN model.state <> 'COMPLETED' THEN 1 ELSE 0 END) > 0 THEN NULL
          ELSE COALESCE(SUM(model.input_tokens+model.output_tokens),0) END AS tokens,
        COALESCE(SUM(model.latency_ms),0) AS elapsedMs
       FROM ev_model_attempts AS model
       WHERE model.work_id IN (SELECT work.work_id FROM ev_work AS work JOIN ev_learning_attempts AS learning
         ON learning.learning_attempt_id = work.learning_attempt_id WHERE learning.root_learning_attempt_id = ?)
       OR model.action_execution_id IN (SELECT permit.execution_id FROM ev_training_permits AS permit
         JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = permit.learning_attempt_id
         WHERE learning.root_learning_attempt_id = ?
         UNION SELECT trial.execution_id FROM ev_capability_trial_results AS trial JOIN ev_learning_attempts AS learning
         ON learning.evaluation_id = trial.evaluation_id WHERE learning.root_learning_attempt_id = ?)`,
      rootId,
      rootId,
      rootId,
    )!;
    const compute = this.db.get<{ elapsedMs: number }>(
      `SELECT COALESCE(SUM(${actionStepComputeChargeSql('step')}),0) AS elapsedMs
      FROM ac_execution_steps AS step WHERE step.execution_id IN (
        SELECT permit.execution_id FROM ev_training_permits AS permit JOIN ev_learning_attempts AS learning
          ON learning.learning_attempt_id = permit.learning_attempt_id WHERE learning.root_learning_attempt_id = ?
        UNION SELECT trial.execution_id FROM ev_capability_trial_results AS trial JOIN ev_learning_attempts AS learning
          ON learning.evaluation_id = trial.evaluation_id WHERE learning.root_learning_attempt_id = ?)`,
      rootId,
      rootId,
    )!.elapsedMs;
    return { ...usage, elapsedMs: usage.elapsedMs + compute };
  }
}
