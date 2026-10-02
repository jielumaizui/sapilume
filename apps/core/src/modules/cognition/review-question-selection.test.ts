import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { localReviewQuestion, reviewQuestionIntent, selectReviewQuestion } from './review-question-selection.js';
import { explicitProblemOutcome } from './explicit-problem-outcome.js';

const target = { kind: 'EPISODE' as const, problemId: randomUUID(), episodeId: randomUUID(), executionId: randomUUID() };
const intent = reviewQuestionIntent(target, ['exact-user-goal']);

it('asks only an observable, unanswered variable that changes a branch, with at most one necessary follow-up', () => {
  const candidate = { target, intent, knownAnswer: false, followUpCount: 0 };
  expect(selectReviewQuestion([candidate])).toBe(candidate);
  expect(selectReviewQuestion([{ ...candidate, knownAnswer: true }])).toBeNull();
  expect(selectReviewQuestion([{ ...candidate, intent: { ...intent, answerability: 'UNOBSERVABLE' } }])).toBeNull();
  expect(
    selectReviewQuestion([
      { ...candidate, intent: { ...intent, answerBranches: intent.answerBranches.map((branch) => ({ ...branch, action: 'KEEP_UNKNOWN' })) } },
    ]),
  ).toBeNull();
  expect(selectReviewQuestion([{ ...candidate, followUpCount: 1 }])).not.toBeNull();
  expect(selectReviewQuestion([{ ...candidate, followUpCount: 2 }])).toBeNull();
});

it('orders important decisions before follow-ups, then uses burden, without a fabricated information score', () => {
  const followup = { target, intent: { ...intent, impact: 'FOLLOW_UP' as const }, knownAnswer: false, followUpCount: 1 };
  const expensive = { ...followup, intent: { ...intent, burden: 'HIGH' as const } };
  const direct = { ...followup, intent };
  expect(selectReviewQuestion([followup, expensive, direct])).toBe(direct);
});

it('keeps a local neutral question and never clips a long goal or its final negation', () => {
  expect(localReviewQuestion(intent)?.zh).toContain('不知道');
  const constrained = { ...intent, targetVariable: `TASK_OUTCOME: ${'先检查原始记录。'.repeat(30)}不要包含取消订单。` };
  expect(localReviewQuestion(constrained)).toBeNull();
  expect(constrained.targetVariable).toMatch(/不要包含取消订单。$/u);
});

it('keeps silence, neither and ambiguous natural answers unknown; only explicit task outcomes change state', () => {
  for (const text of ['', '不知道', '均不符合', '应该解决了吧', 'not always solved', 'The agent says solved'])
    expect(explicitProblemOutcome(text)).toBe('UNKNOWN');
  expect(explicitProblemOutcome('没有解决')).toBe('UNSATISFIED');
  expect(explicitProblemOutcome('已解决')).toBe('SATISFIED');
});
