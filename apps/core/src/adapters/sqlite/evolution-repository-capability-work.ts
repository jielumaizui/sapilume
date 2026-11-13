import { randomUUID } from 'node:crypto';
import { type CapabilityCaseIdentity, CapabilityCaseIdentitySchema, type CapabilityTrial } from '../../modules/evolution/capability-evaluation-protocol.js';
import type { CapabilityEpisodeFact, CapabilityRevisionCursor } from '../../modules/evolution/capability-gap-discovery.js';
import { canonicalJson } from '../../support/canonical-json.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import { actionStepComputeChargeSql } from './action-computation-sql.js';
import { readActionInputCut } from './action-execution-read.js';
import { readCurrentActionGuardFacts } from './action-guard-read.js';
import { SqliteEvolutionRepositoryCapability } from './evolution-repository-capability.js';
import { problemAssociationCurrent, problemAssociationEvidence } from './problem-episode-associations.js';

/** The existing EV work row dispatches children; it never holds a lane while they execute. */
export abstract class SqliteEvolutionRepositoryCapabilityWork extends SqliteEvolutionRepositoryCapability {
  protected abstract comparisonBudgetCurrent(outerEvaluationId: string, timeoutMs: number): boolean;
  capabilityRevisionCursor(programmeId: string): CapabilityRevisionCursor {
    const row = this.db.get<CapabilityRevisionCursor>(
      `SELECT capability_problem_seq AS problemSeq, capability_problem_id AS problemId,
      capability_action_seq AS actionSeq, capability_action_id AS actionId FROM ev_programme WHERE programme_id = ?`,
      programmeId,
    );
    if (row === undefined) throw new Error('CAPABILITY_PROGRAMME_UNAVAILABLE');
    return row;
  }
  capabilityRevisionChanges(userId: string, cursor: CapabilityRevisionCursor) {
    const problems = this.db.all<{ seq: number; id: string }>(
      `SELECT change_seq AS seq,problem_id AS id FROM cg_problem_threads
      WHERE user_id = ? AND (change_seq,problem_id) > (?,?) ORDER BY change_seq,problem_id LIMIT 26`,
      userId,
      cursor.problemSeq,
      cursor.problemId,
    );
    const actions = this.db.all<{ seq: number; id: string }>(
      `SELECT change_seq AS seq,execution_id AS id FROM ac_executions
      WHERE user_id = ? AND purpose = 'TASK' AND (change_seq,execution_id) > (?,?) ORDER BY change_seq,execution_id LIMIT 26`,
      userId,
      cursor.actionSeq,
      cursor.actionId,
    );
    const problem = problems.slice(0, 25).at(-1),
      action = actions.slice(0, 25).at(-1);
    return {
      changed: problem !== undefined || action !== undefined,
      more: problems.length > 25 || actions.length > 25,
      cursor: {
        problemSeq: problem?.seq ?? cursor.problemSeq,
        problemId: problem?.id ?? cursor.problemId,
        actionSeq: action?.seq ?? cursor.actionSeq,
        actionId: action?.id ?? cursor.actionId,
      },
    };
  }
  advanceCapabilityRevisionCursor(programmeId: string, previous: CapabilityRevisionCursor, next: CapabilityRevisionCursor): void {
    const changed = this.db.run(
      `UPDATE ev_programme SET capability_problem_seq = ?,capability_problem_id = ?,capability_action_seq = ?,capability_action_id = ?
      WHERE programme_id = ? AND capability_problem_seq = ? AND capability_problem_id = ? AND capability_action_seq = ? AND capability_action_id = ?`,
      next.problemSeq,
      next.problemId,
      next.actionSeq,
      next.actionId,
      programmeId,
      previous.problemSeq,
      previous.problemId,
      previous.actionSeq,
      previous.actionId,
    ).changes;
    if (changed !== 1) throw new Error('CAPABILITY_REVISION_CURSOR_CONFLICT');
  }
  capabilityEpisodeFacts(userId: string, problemClass?: 'CHANGE_EXPLANATION_V1', runtimeFingerprint?: string): readonly CapabilityEpisodeFact[] {
    const rows = this.db.all<{
      episodeId: string;
      problemId: string;
      executionId: string | null;
      problemRevision: number;
      executionRevision: number | null;
      episodeRevision: number;
      goalSourceId: string;
      goalRevisionId: string;
      goalSpanId: string;
      inputRefsJson: string;
      inputCutJson: string | null;
      inputCutDigest: string | null;
      rootRevisionDigest: string | null;
      outcomeSourceId: string | null;
      outcomeRevisionId: string | null;
      outcomeSpanId: string | null;
      outcome: CapabilityEpisodeFact['outcome'];
      state: string;
      failureCode: string | null;
      methodRevisionId: string | null;
      evidenceGapId: string | null;
      updatedAtMs: number;
    }>(
      `SELECT episode.episode_id AS episodeId,problem.problem_id AS problemId,execution.execution_id AS executionId,
      problem.revision AS problemRevision,execution.revision AS executionRevision,episode.revision AS
        episodeRevision,problem.goal_source_id AS goalSourceId,
      problem.goal_source_revision_id AS goalRevisionId,problem.goal_evidence_span_id AS goalSpanId,
      json_extract(episode.history_origin_json,'$.inputRefs') AS inputRefsJson,
      execution.input_cut_json AS inputCutJson,execution.input_cut_digest AS inputCutDigest,execution.method_digest AS rootRevisionDigest,
      revision.source_id AS outcomeSourceId,outcome.evidence_source_revision_id AS outcomeRevisionId,outcome.evidence_span_id AS
        outcomeSpanId,
      CASE WHEN outcome.outcome_state = episode.outcome_state AND (outcome.outcome_state = execution.outcome_state
        OR episode.origin_kind = 'HISTORY_EVIDENCE' OR execution.problem_id <> episode.problem_id) THEN
        outcome.outcome_state ELSE 'UNKNOWN' END AS outcome,
      COALESCE(execution.state,'SUCCEEDED') AS state,execution.failure_code AS failureCode,execution.capability_revision_id AS methodRevisionId,
      (SELECT gap_id FROM cg_evidence_gaps WHERE user_evidence_span_id = problem.goal_evidence_span_id AND state IN
        ('OPEN','PARTIALLY_ADDRESSED') LIMIT 1) AS evidenceGapId,
      MAX(problem.updated_at_ms,COALESCE(execution.updated_at_ms,episode.updated_at_ms)) AS updatedAtMs
      FROM cg_problem_episodes AS episode JOIN cg_problem_threads AS problem ON problem.problem_id = episode.problem_id
      LEFT JOIN ac_executions AS execution ON execution.execution_id = episode.execution_id
      LEFT JOIN cg_problem_outcomes AS outcome ON outcome.command_id = (SELECT command_id FROM cg_problem_outcomes WHERE episode_id =
        episode.episode_id AND problem_id = episode.problem_id
        AND association_command_id IS episode.association_command_id ORDER BY accepted_revision DESC LIMIT 1)
      LEFT JOIN se_source_revisions AS revision ON revision.source_revision_id = outcome.evidence_source_revision_id
      WHERE problem.user_id = ? AND ((execution.user_id = ? AND execution.purpose = 'TASK')
        OR (episode.origin_kind = 'HISTORY_EVIDENCE' AND episode.history_origin_json IS NOT NULL))
        AND problem.status <> 'CLOSED' AND episode.association_valid = 1
        AND problem.goal_source_id IS NOT NULL AND problem.goal_source_revision_id IS NOT NULL AND problem.goal_evidence_span_id IS
          NOT NULL
        AND problem.latest_episode_id = episode.episode_id
        AND (? IS NULL OR problem.problem_class = ?)
      ORDER BY MAX(problem.updated_at_ms,COALESCE(execution.updated_at_ms,episode.updated_at_ms)) DESC,episode.episode_id LIMIT 30`,
      userId,
      userId,
      problemClass ?? null,
      problemClass ?? null,
    );
    return rows
      .filter((row) => problemAssociationCurrent(this.db, row.episodeId))
      .map((row) => {
        const cut =
          row.executionId === null || row.inputCutJson === null || row.inputCutDigest === null
            ? null
            : readActionInputCut(this.db, row.executionId, row.inputCutJson, row.inputCutDigest);
        return {
          ...row,
          goal: { sourceId: row.goalSourceId, sourceRevisionId: row.goalRevisionId, evidenceSpanId: row.goalSpanId },
          inputRefs: (cut?.currentRefs ?? (JSON.parse(row.inputRefsJson) as CapabilityEpisodeFact['inputRefs'])).map(
            ({ sourceId, sourceRevisionId, evidenceSpanId }) => ({ sourceId, sourceRevisionId, evidenceSpanId }),
          ),
          associationRef: problemAssociationEvidence(this.db, row.episodeId),
          guardResults:
            row.executionId === null || cut === null || row.rootRevisionDigest === null || runtimeFingerprint === undefined
              ? []
              : readCurrentActionGuardFacts(this.db, {
                  executionId: row.executionId,
                  rootRevisionDigest: row.rootRevisionDigest,
                  inputCutDigest: row.inputCutDigest!,
                  currentCutDigest: cut.currentCutDigest,
                  runtimeFingerprint,
                }),
          outcomeRef:
            row.outcomeSourceId === null || row.outcomeRevisionId === null || row.outcomeSpanId === null
              ? null
              : { sourceId: row.outcomeSourceId, sourceRevisionId: row.outcomeRevisionId, evidenceSpanId: row.outcomeSpanId },
        };
      });
  }
  automaticCapabilityGap(userId: string) {
    const row = this.db.get<{ gap_id: string }>(
      `SELECT gap.gap_id FROM ev_capability_gaps AS gap JOIN ev_programme AS programme ON programme.programme_id = gap.programme_id
      WHERE programme.user_id = ? AND gap.orchestrator_evaluation_id IS NULL
        AND json_extract(gap.diagnosis_json,'$.trigger') = 'EPISODE_FACTS' ORDER BY gap.updated_at_ms
        DESC,gap.gap_id LIMIT 1`,
      userId,
    );
    return row === undefined ? null : this.capabilityGap(userId, row.gap_id);
  }

  queueCapabilityEvaluation(evaluationId: string): void {
    this.db.run(
      `INSERT OR IGNORE INTO ev_work (work_id, evaluation_id, kind, state, next_due_at_ms, created_at_ms, next_step)
      SELECT ?, evaluation_id, 'EVALUATION', 'PENDING', ?, ?, 'LOCAL' FROM ev_evaluations
      WHERE evaluation_id = ? AND target = 'TASK_CAPABILITY_V1' AND state = 'QUEUED'`,
      randomUUID(),
      Date.now(),
      Date.now(),
      evaluationId,
    );
  }

  recoverCapabilityEvaluationClaims(nowMs: number): number {
    return this.db.run(
      `UPDATE ev_work SET state = 'PENDING', claim_token = NULL, lease_until_ms = NULL, next_due_at_ms = ?
      WHERE kind = 'EVALUATION' AND state = 'CLAIMED' AND lease_until_ms <= ? AND evaluation_id IN
      (SELECT evaluation_id FROM ev_evaluations WHERE target IN ('TASK_CAPABILITY_V1','LEARNING_METHOD_V1'))`,
      nowMs,
      nowMs,
    ).changes;
  }

  claimCapabilityEvaluation(nowMs: number): OwnerWorkClaim | null {
    if (!this.settings.read().canLearn) return null;
    return this.transact(() => {
      const row = this.db.get<{ work_id: string }>(
        `SELECT work.work_id FROM ev_work AS work
        JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = work.evaluation_id
        WHERE work.kind = 'EVALUATION' AND work.state = 'PENDING' AND work.next_due_at_ms <= ?
          AND evaluation.target IN ('TASK_CAPABILITY_V1','LEARNING_METHOD_V1') AND evaluation.state IN ('QUEUED','RUNNING')
          AND (evaluation.target <> 'LEARNING_METHOD_V1' OR evaluation.valid_until_ms <= ? OR NOT EXISTS (
            SELECT 1 FROM ev_learning_attempts AS learning LEFT JOIN ev_evaluations AS child ON child.evaluation_id = learning.evaluation_id
            WHERE learning.orchestrator_evaluation_id = evaluation.evaluation_id AND
              (learning.state IN ('BUILDING','TRAINING') OR child.state IN ('PROPOSING','QUEUED','RUNNING','AWAITING_JUDGMENT'))))
          AND NOT EXISTS (SELECT 1 FROM ev_capability_trial_results AS trial JOIN ac_executions AS execution ON execution.execution_id
            = trial.execution_id
            WHERE trial.evaluation_id = evaluation.evaluation_id AND execution.state IN ('ACCEPTED','RUNNING','WAITING_OBSERVATION'))
        ORDER BY work.next_due_at_ms, work.work_id LIMIT 1`,
        nowMs,
        nowMs,
      );
      if (row === undefined) return null;
      const token = randomUUID(),
        leaseUntilMs = nowMs + 30000;
      this.db.run(
        "UPDATE ev_work SET state = 'CLAIMED', claim_token = ?, lease_until_ms = ? WHERE work_id = ? AND state = 'PENDING'",
        token,
        leaseUntilMs,
        row.work_id,
      );
      return { ownerId: 'evolution-capability-evaluation', workId: row.work_id, claimToken: token, leaseUntilMs, deadlineMs: leaseUntilMs };
    });
  }

  capabilityEvaluationForClaim(claim: OwnerWorkClaim): string | null {
    return (
      this.db.get<{ evaluation_id: string }>(
        `SELECT work.evaluation_id FROM ev_work AS work
      JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = work.evaluation_id
      WHERE work.work_id = ? AND work.state = 'CLAIMED' AND work.claim_token = ? AND work.lease_until_ms > ?
        AND evaluation.target IN ('TASK_CAPABILITY_V1','LEARNING_METHOD_V1') AND evaluation.state IN ('QUEUED','RUNNING')`,
        claim.workId,
        claim.claimToken,
        Date.now(),
      )?.evaluation_id ?? null
    );
  }

  releaseCapabilityEvaluation(claim: OwnerWorkClaim, wait?: { nextDueAtMs: number; reason: 'WAIT_NEXT_DAY' | 'BUDGET_CONFIGURATION_REQUIRED' }): void {
    if (wait !== undefined && (!Number.isSafeInteger(wait.nextDueAtMs) || wait.nextDueAtMs < 0)) throw new Error('CAPABILITY_EVALUATION_WAIT_INVALID');
    this.db.run(
      `UPDATE ev_work SET state = 'PENDING', claim_token = NULL, lease_until_ms = NULL, next_due_at_ms = ?, wait_reason = ?
       WHERE work_id = ? AND state = 'CLAIMED' AND claim_token = ? AND lease_until_ms > ?`,
      wait?.nextDueAtMs ?? Date.now(),
      wait?.reason ?? null,
      claim.workId,
      claim.claimToken,
      Date.now(),
    );
  }

  capabilityCaseIdentities(evaluationId: string): readonly CapabilityCaseIdentity[] {
    return this.db
      .all<Record<string, unknown>>(
        `SELECT case_id AS caseId, dataset_id AS datasetId, root_group_id AS rootGroupId,
      family, condition_key AS condition, split FROM ev_capability_cases WHERE evaluation_id = ? ORDER BY root_group_id`,
        evaluationId,
      )
      .map((row) => CapabilityCaseIdentitySchema.parse(row));
  }

  capabilityTrials(evaluationId: string): readonly CapabilityTrial[] {
    const ended = this.db.all<{ execution_id: string; failure_code: string | null; state: string }>(
      `SELECT execution.execution_id, execution.failure_code, execution.state
      FROM ev_capability_trial_results AS trial JOIN ac_executions AS execution ON execution.execution_id = trial.execution_id
      WHERE trial.evaluation_id = ? AND trial.score_json IS NULL AND execution.state IN
        ('FAILED','CANCELLED','INVALIDATED','INTERRUPTED_UNKNOWN') LIMIT 25`,
      evaluationId,
    );
    for (const execution of ended)
      this.failCapabilityTrial(
        execution.execution_id,
        execution.state === 'INTERRUPTED_UNKNOWN' ? 'SENT_RESULT_UNKNOWN' : (execution.failure_code ?? execution.state),
      );
    return this.db
      .all<{ case_id: string; arm: CapabilityTrial['arm']; repeat_index: number; score_json: string }>(
        'SELECT case_id, arm, repeat_index, score_json FROM ev_capability_trial_results WHERE evaluation_id = ? AND score_json IS NOT NULL',
        evaluationId,
      )
      .map((row) => ({
        caseId: row.case_id,
        arm: row.arm,
        repeatIndex: row.repeat_index,
        ...(JSON.parse(row.score_json) as Omit<CapabilityTrial, 'caseId' | 'arm' | 'repeatIndex'>),
      }));
  }

  capabilityProtocolUsage(evaluationId: string) {
    const attempts = this.db.all<{ state: string; input_tokens: number | null; output_tokens: number | null; latency_ms: number | null }>(
      `SELECT attempt.state, attempt.input_tokens, attempt.output_tokens, attempt.latency_ms
      FROM ev_model_attempts AS attempt WHERE attempt.action_execution_id IN (SELECT execution_id FROM ev_capability_trial_results
        WHERE evaluation_id = ? UNION SELECT permit.execution_id FROM ev_training_permits AS permit
          JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = permit.learning_attempt_id WHERE learning.evaluation_id = ?)
        OR attempt.work_id IN (SELECT work.work_id FROM ev_work AS work JOIN ev_learning_attempts AS learning ON
          learning.learning_attempt_id = work.learning_attempt_id WHERE learning.evaluation_id = ?)`,
      evaluationId,
      evaluationId,
      evaluationId,
    );
    const compute = this.db.get<{ elapsed: number }>(
      `SELECT COALESCE(SUM(${actionStepComputeChargeSql('step')}),0) AS elapsed
       FROM ac_execution_steps AS step WHERE step.execution_id IN (
         SELECT execution_id FROM ev_capability_trial_results WHERE evaluation_id = ?
         UNION SELECT execution_id FROM ev_learning_attempts WHERE evaluation_id = ?
         UNION SELECT permit.execution_id FROM ev_training_permits AS permit JOIN ev_learning_attempts AS learning
           ON learning.learning_attempt_id = permit.learning_attempt_id WHERE learning.evaluation_id = ?
       )`,
      evaluationId,
      evaluationId,
      evaluationId,
    )!.elapsed;
    const maximum = this.capabilityProtocol(evaluationId)?.budget.maxTokensPerCall ?? 0;
    const reservedTokens = attempts.reduce(
      (total, row) => total + (row.input_tokens !== null && row.output_tokens !== null ? row.input_tokens + row.output_tokens : maximum),
      0,
    );
    return {
      modelCalls: attempts.length,
      reservedTokens,
      tokens: attempts.some((row) => row.state !== 'COMPLETED' || row.input_tokens === null || row.output_tokens === null)
        ? null
        : attempts.reduce((total, row) => total + row.input_tokens! + row.output_tokens!, 0),
      elapsedMs: compute + attempts.reduce((total, row) => total + (row.latency_ms ?? 0), 0),
    };
  }

  capabilityModelBudget(evaluationId: string, timeoutMs: number): boolean {
    const protocol = this.capabilityProtocol(evaluationId);
    if (protocol === null || protocol.validUntilMs <= Date.now()) return false;
    if (protocol.comparison !== undefined && !this.comparisonBudgetCurrent(protocol.comparison.outerEvaluationId, timeoutMs)) return false;
    const usage = this.capabilityProtocolUsage(evaluationId);
    return (
      usage.modelCalls + 1 <= protocol.budget.maxModelCalls &&
      usage.reservedTokens + protocol.budget.maxTokensPerCall <= protocol.budget.maxTokens &&
      usage.elapsedMs + timeoutMs <= protocol.budget.maxElapsedMs
    );
  }

  settleCapabilityProtocol(claim: OwnerWorkClaim, state: 'PASS' | 'FAIL' | 'INSUFFICIENT' | 'INVALIDATED', result: unknown): void {
    const evaluationId = this.capabilityEvaluationForClaim(claim);
    if (evaluationId === null) throw new Error('CAPABILITY_EVALUATION_CLAIM_STALE');
    const encoded = canonicalJson(result);
    if (Buffer.byteLength(encoded) > 16384) throw new Error('CAPABILITY_EVALUATION_RESULT_TOO_LARGE');
    this.db.run(
      `UPDATE ev_evaluations SET state = ?, result_json = ?, revision = revision + 1, updated_at_ms = ? WHERE evaluation_id = ?`,
      state,
      encoded,
      Date.now(),
      evaluationId,
    );
    this.db.run(
      `UPDATE ev_learning_attempts SET state = ?,reason_code = ?,revision = revision+1,updated_at_ms = ?
      WHERE evaluation_id = ? AND output_role = 'LEARNING_METHOD' AND state IN ('BUILDING','TRAINING')`,
      state === 'PASS' ? 'PREVIEW_READY' : state === 'INVALIDATED' ? 'INVALIDATED' : 'REJECTED',
      state === 'PASS' ? null : 'LEARNING_METHOD_COMPARISON_NOT_QUALIFIED',
      Date.now(),
      evaluationId,
    );
    this.db.run(
      `UPDATE ev_work SET next_due_at_ms = ? WHERE kind = 'EVALUATION' AND state = 'PENDING'
      AND evaluation_id IN (SELECT orchestrator_evaluation_id FROM ev_learning_attempts WHERE evaluation_id = ?)`,
      Date.now(),
      evaluationId,
    );
    if (state === 'FAIL' && typeof result === 'object' && result !== null && 'reasonCode' in result && result.reasonCode === 'TRAINING_FAILED')
      this.db.run(
        `UPDATE ev_learning_attempts SET state = 'FAILED', reason_code = 'TRAINING_FAILED', revision = revision + 1, updated_at_ms = ?
        WHERE evaluation_id = ? AND state = 'PREVIEW_READY'`,
        Date.now(),
        evaluationId,
      );
    this.db.run(
      "UPDATE ev_work SET state = 'COMPLETED', claim_token = NULL, lease_until_ms = NULL WHERE work_id = ? AND claim_token = ?",
      claim.workId,
      claim.claimToken,
    );
  }
}
