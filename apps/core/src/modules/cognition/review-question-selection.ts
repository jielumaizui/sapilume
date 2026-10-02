import { REVIEW_QUESTION_VERSION, type QuestionIntent, type ReviewQuestion, type ReviewTarget } from './review-question-contract.js';

export interface ReviewQuestionCandidate {
  readonly target: ReviewTarget;
  readonly intent: QuestionIntent;
  readonly knownAnswer: boolean;
  readonly followUpCount: number;
}

/** No numerical information-gain score: keep only answerable, action-changing variables. */
export function selectReviewQuestion(candidates: readonly ReviewQuestionCandidate[]): ReviewQuestionCandidate | null {
  const rank = { LOW: 0, MEDIUM: 1, HIGH: 2 };
  return (
    candidates
      .filter(
        (candidate) =>
          !candidate.knownAnswer &&
          candidate.followUpCount <= 1 &&
          candidate.intent.answerability === 'OBSERVABLE' &&
          new Set(candidate.intent.answerBranches.map((branch) => branch.action)).size >= 2,
      )
      .sort(
        (left, right) =>
          Number(left.intent.impact === 'FOLLOW_UP') - Number(right.intent.impact === 'FOLLOW_UP') || rank[left.intent.burden] - rank[right.intent.burden],
      )[0] ?? null
  );
}

export function localReviewQuestion(intent: QuestionIntent): ReviewQuestion | null {
  const variable = intent.targetVariable;
  if (variable === 'TASK_OUTCOME')
    return {
      zh: '这次任务是否已经解决？请用自己的话回答；也可以回答“不知道”或“均不符合”。',
      en: 'Has this task been solved? Answer in your own words; “I do not know” or “neither” is also an answer.',
    };
  if (variable === 'STANDARD_APPLICABILITY')
    return {
      zh: '这条判断在当前条件下还适用吗？可自由回答，也可以回答“不知道”或“均不符合”。',
      en: 'Does this judgment still hold under its current conditions? Answer freely, including “I do not know” or “neither”.',
    };
  if (variable.startsWith('TASK_OUTCOME: ')) {
    const goal = variable.slice('TASK_OUTCOME: '.length);
    const question = {
      zh: `这个目标是否已经达到：「${goal}」？可自由回答，也可以回答“不知道”或“均不符合”。`,
      en: `Has this goal been met: “${goal}”? Answer freely, including “I do not know” or “neither”.`,
    };
    return question.zh.length <= 160 && question.en.length <= 240 ? question : null;
  }
  const question = {
    zh: `关于「${variable}」，你能提供什么观察？也可以回答“不知道”或“均不符合”。`,
    en: `What can you observe about “${variable}”? You can also answer “I do not know” or “neither”.`,
  };
  return question.zh.length <= 160 && question.en.length <= 240 ? question : null;
}

export function reviewQuestionIntent(target: ReviewTarget, evidenceRefs: readonly string[], followUp = false): QuestionIntent {
  const task = target.kind === 'EPISODE' || target.kind === 'EXECUTION';
  return {
    version: REVIEW_QUESTION_VERSION,
    targetVariable: task ? 'TASK_OUTCOME' : 'STANDARD_APPLICABILITY',
    missingReason: task
      ? 'No exact USER answer establishes whether the task goal was met.'
      : 'The current applicability has not been confirmed for this review trigger.',
    answerBranches: task
      ? [
          { condition: 'The USER explicitly reports the task outcome.', action: 'RECORD_TASK_OUTCOME' },
          { condition: 'The answer does not establish a task outcome.', action: 'KEEP_UNKNOWN' },
        ]
      : [
          { condition: 'The USER confirms applicability.', action: 'KEEP_STANDARD' },
          { condition: 'The USER challenges applicability.', action: 'REVIEW_STANDARD' },
          { condition: 'The answer is unknown.', action: 'KEEP_UNKNOWN' },
        ],
    answerability: 'OBSERVABLE',
    burden: 'LOW',
    impact: followUp ? 'FOLLOW_UP' : 'DECISION',
    evidenceRefs: [...new Set(evidenceRefs)],
  };
}
