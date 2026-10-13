import { problemAssociationEvidence } from '../adapters/sqlite/problem-episode-associations.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { SqliteCognitionProblemStore } from '../adapters/sqlite/cognition-problem-store.js';
import type { SqliteActionExecutionStore } from '../adapters/sqlite/action-execution-store.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { JudgmentReviews } from '../modules/cognition/judgment-reviews.js';
import { reviewQuestionIntent } from '../modules/cognition/review-question-selection.js';
import { explicitProblemOutcome } from '../modules/cognition/explicit-problem-outcome.js';
import { hasCapabilityExecution } from '../modules/context/worker/context-capability-eligibility.js';
import type { ReviewTarget } from '../modules/cognition/review-question-contract.js';

type TaskTarget = Extract<ReviewTarget, { kind: 'EPISODE' | 'EXECUTION' }>;

/** Wire current CG/AC/SE facts into the existing review owner; no copied outcome state. */
export function bindReviewTasks(input: {
  readonly reviews: JudgmentReviews;
  readonly database: SqliteDatabase;
  readonly problems: SqliteCognitionProblemStore;
  readonly actions: SqliteActionExecutionStore;
  readonly sources: SourceEvidence;
  readonly userId: () => string;
}) {
  const current = (target: TaskTarget, evidenceRefs?: readonly string[]): boolean => {
    const problem = input.problems.find(target.problemId, input.userId());
    const episode = input.problems.episode(target.episodeId, target.problemId);
    const execution = input.actions.frozen(target.executionId);
    const association = problemAssociationEvidence(input.database, target.episodeId);
    const associationMatches = association === null || evidenceRefs === undefined || evidenceRefs.includes(association.evidenceSpanId);
    return (
      associationMatches &&
      problem !== null &&
      problem.status !== 'CLOSED' &&
      problem.latestEpisodeId === target.episodeId &&
      episode?.execution_id === target.executionId &&
      execution?.purpose === 'TASK' &&
      execution.state === 'SUCCEEDED' &&
      hasCapabilityExecution(input.database, { ...execution, allowCompleted: true })
    );
  };
  input.reviews.bindTaskPort({
    current,
    knownAnswer: (target) => input.problems.episode(target.episodeId, target.problemId)?.outcome_state !== 'UNKNOWN',
    candidates: () =>
      input.problems.reviewCandidates(input.userId()).flatMap((row) => {
        const target: TaskTarget = {
          kind: row.prior_answer_ref === null ? 'EPISODE' : 'EXECUTION',
          problemId: row.problem_id,
          episodeId: row.episode_id,
          executionId: row.execution_id,
        };
        if (!current(target)) return [];
        const association = problemAssociationEvidence(input.database, row.episode_id);
        // A prior answer belongs to its frozen association, not to a later correction.
        if (row.prior_answer_ref !== null && !current(target, JSON.parse(row.prior_intent_json ?? '{}').evidenceRefs ?? [])) return [];
        const refs = [
          row.goal_evidence_span_id,
          ...(association === null ? [] : [association.evidenceSpanId]),
          ...(row.prior_answer_ref === null ? [] : [row.prior_answer_ref]),
        ];
        const spans = input.sources.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: refs }).spans;
        if (spans.length !== refs.length || spans.some((span) => span.role !== 'USER' || !span.eligibleForCognition)) return [];
        const intent = {
          ...reviewQuestionIntent(target, refs, target.kind === 'EXECUTION'),
          ...(target.kind === 'EXECUTION' && row.goal.length <= 386 ? { targetVariable: `TASK_OUTCOME: ${row.goal}` } : {}),
        };
        const triggerRef = row.prior_answer_ref ?? row.goal_evidence_span_id;
        const trigger = input.sources.evidenceProvenance([triggerRef]).items[0];
        return trigger?.sourceGeneration === undefined
          ? []
          : [
              {
                target,
                intent,
                triggerRef,
                triggerGeneration: trigger.sourceGeneration,
                knownAnswer: false,
                followUpCount: target.kind === 'EXECUTION' ? 1 : 0,
              },
            ];
      }),
    recordAnswer: (target, evidenceSpanId, commandId, nowMs) => {
      if (!current(target)) throw new Error('JUDGMENT_REVIEW_TARGET_INVALID');
      const span = input.sources.read({ mode: 'EXACT_SPANS', purpose: 'EXPLICIT_COMMAND', evidenceSpanIds: [evidenceSpanId] }).spans[0];
      const problem = input.problems.find(target.problemId, input.userId());
      if (span?.role !== 'USER' || !span.eligibleForCognition || problem === null) throw new Error('JUDGMENT_REVIEW_ANSWER_STALE');
      const evidence = { sourceId: span.sourceId, sourceRevisionId: span.sourceRevisionId, evidenceSpanId };
      const outcomeState = explicitProblemOutcome(span.quote);
      input.problems.recordOutcome({ commandId, ...target, expectedProblemRevision: problem.revision, outcomeState, evidence, nowMs });
      // CG owns the corrected association; AC retains the original execution goal.
      if (input.actions.frozen(target.executionId)?.problemId === target.problemId)
        input.actions.recordOutcome(target.executionId, outcomeState, nowMs, evidence);
    },
  });
}
