import type { SqliteDatabase } from './database.js';

/** Read-only projection of physical costs in their original EV and Action owners. */
export function readAutonomyUsage(db: SqliteDatabase, userId: string, nowMs: number) {
  const day = new Date(nowMs).toISOString().slice(0, 10),
    start = Date.parse(`${day}T00:00:00Z`),
    end = start + 86400000;
  const programme = db.get<{
    programme_id: string;
    budget_day: string | null;
    budget_attempts: number;
    budget_tokens: number | null;
    compute_budget_day: string | null;
    budget_compute_ms: number;
  }>('SELECT programme_id,budget_day,budget_attempts,budget_tokens,compute_budget_day,budget_compute_ms FROM ev_programme WHERE user_id = ?', userId);
  const calls = programme?.budget_day === day ? programme.budget_attempts : 0;
  const learning =
    programme === undefined
      ? undefined
      : db.get<{ count: number; known: number; tokens: number | null }>(
          `SELECT COUNT(*) AS count,COUNT(attempt.input_tokens + attempt.output_tokens) AS known,
       SUM(attempt.input_tokens + attempt.output_tokens) AS tokens FROM ev_model_attempts AS attempt
     LEFT JOIN ev_work AS work ON work.work_id = attempt.work_id
     LEFT JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = work.learning_attempt_id
     LEFT JOIN ev_capability_trial_results AS trial ON trial.execution_id = attempt.action_execution_id
     LEFT JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = COALESCE(work.evaluation_id,trial.evaluation_id)
     WHERE COALESCE(learning.programme_id,evaluation.programme_id) = ? AND attempt.budget_day = ?`,
          programme.programme_id,
          day,
        );
  const tasks = db.get<{ calls: number; known: number; tokens: number | null }>(
    `SELECT COUNT(*) AS calls,COUNT(json_extract(attempt.usage_json,'$.inputTokens')+json_extract(attempt.usage_json,'$.outputTokens')) AS known,
       SUM(json_extract(attempt.usage_json,'$.inputTokens')+json_extract(attempt.usage_json,'$.outputTokens')) AS tokens
     FROM ac_model_attempts AS attempt JOIN ac_executions AS execution ON execution.execution_id = attempt.execution_id
     WHERE execution.user_id = ? AND execution.purpose = 'TASK' AND attempt.sent_at_ms >= ? AND attempt.sent_at_ms < ?`,
    userId,
    start,
    end,
  )!;
  const taskCompute = db.get<{ count: number; known: number; elapsed: number | null }>(
    `SELECT COUNT(*) AS count,COUNT(step.compute_elapsed_ms) AS known,SUM(step.compute_elapsed_ms) AS elapsed
     FROM ac_execution_steps AS step JOIN ac_executions AS execution ON execution.execution_id = step.execution_id
     WHERE execution.user_id = ? AND execution.purpose = 'TASK' AND step.compute_budget_day = ? AND step.reserved_compute_ms IS NOT NULL`,
    userId,
    day,
  )!;
  const guardCompute = db.get<{ elapsed: number; unknown: number }>(
    `SELECT COALESCE(SUM(CASE WHEN json_extract(cost.value,'$.day')=? THEN json_extract(cost.value,'$.knownMs') ELSE 0 END),0) AS elapsed,
      COALESCE(MAX(CASE WHEN (step.guard_reservation_token IS NOT NULL AND step.guard_budget_day=?)
        OR (json_extract(cost.value,'$.day')=? AND json_extract(cost.value,'$.unknown')=1) THEN 1 ELSE 0 END),0) AS unknown
     FROM ac_execution_steps AS step JOIN ac_executions AS execution ON execution.execution_id=step.execution_id
     LEFT JOIN json_each(step.guard_receipt_json,'$.days') AS cost
     WHERE execution.user_id=? AND execution.purpose='TASK'`,
    day,
    day,
    day,
    userId,
  )!;
  return {
    day,
    learning: {
      calls,
      reservedTokens: programme?.budget_day === day ? programme.budget_tokens : 0,
      actualTokens: calls === 0 ? 0 : learning?.count === calls && learning.known === calls ? learning.tokens : null,
      computeMs: programme?.compute_budget_day === day ? programme.budget_compute_ms : 0,
    },
    tasks: {
      calls: tasks.calls,
      actualTokens: tasks.calls === 0 ? 0 : tasks.known === tasks.calls ? tasks.tokens : null,
      computeMs: guardCompute.unknown === 0 && taskCompute.known === taskCompute.count ? (taskCompute.elapsed ?? 0) + guardCompute.elapsed : null,
    },
  };
}
