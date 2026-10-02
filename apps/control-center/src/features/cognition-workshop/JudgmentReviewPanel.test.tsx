// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { JudgmentReviewPanel } from './JudgmentReviewPanel';

const client = vi.hoisted(() => ({
  reviews: vi.fn(),
  reviewFindings: vi.fn(),
  prepareReview: vi.fn(),
  confirmReviewRender: vi.fn(),
  answerReview: vi.fn(),
  snoozeReview: vi.fn(),
  dismissReview: vi.fn(),
  settings: vi.fn(),
  configure: vi.fn(),
}));
vi.mock('../../api/judgment-client', () => ({ judgmentClient: client }));

const pending = {
  opportunityId: 'review-1',
  target: { kind: 'JUDGMENT_REVISION', judgmentRevisionId: 'revision-1' },
  triggerRef: 'span-1',
  state: 'PENDING',
  reason: null,
  generation: 1,
  notBeforeMs: 1,
  expiresAtMs: Date.now() + 1_000_000,
  nextEligibleAtMs: null,
  presentationRef: null,
  answerEvidenceSpanId: null,
  normativeText: 'Check maintenance history before choosing a dependency.',
  question: { zh: '这个条件现在是否仍成立？可以回答不知道。', en: 'Does this condition still hold? You may answer “I do not know”.' },
} as const;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  client.reviews.mockResolvedValue([pending]);
  client.reviewFindings.mockResolvedValue([]);
  client.prepareReview.mockResolvedValue({
    ...pending,
    state: 'DELIVERY_UNCONFIRMED',
    reason: 'PRESENTATION_UNKNOWN',
    generation: 3,
    presentationRef: 'presentation-1',
  });
  client.confirmReviewRender.mockResolvedValue({ ...pending, state: 'OFFERED', generation: 4, presentationRef: 'presentation-1' });
  client.answerReview.mockResolvedValue({ ...pending, state: 'ANSWERED', generation: 5, presentationRef: 'presentation-1', answerEvidenceSpanId: 'answer-1' });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

it('prepares before mounting the card, confirms only after render, and saves an ordinary text answer', async () => {
  await act(async () => root.render(<JudgmentReviewPanel locale="en" />));
  expect(client.prepareReview).toHaveBeenCalledWith('review-1', 1, true);
  expect(client.confirmReviewRender).toHaveBeenCalledWith('review-1', 3, 'presentation-1');
  expect(container.textContent).toContain(pending.normativeText);
  expect(container.querySelector('h2')?.textContent).toBe(pending.question.en);
  const input = container.querySelector('textarea');
  const submit = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Save answer');
  if (input === null || submit === undefined) throw new Error('review answer controls missing');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, 'Missing: Independent counterexample');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => submit.click());
  expect(client.answerReview).toHaveBeenCalledWith('review-1', expect.objectContaining({ expectedGeneration: 4, text: 'Missing: Independent counterexample' }));
  expect(container.textContent).toContain('Answer saved');
});

it('leaves ordinary Workshop untouched when the optional background review read fails', async () => {
  client.reviews.mockRejectedValue(new Error('review read unavailable'));
  await act(async () => root.render(<JudgmentReviewPanel locale="en" />));
  expect(client.prepareReview).not.toHaveBeenCalled();
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.textContent).toBe('');
});

it('shows a canonical completed finding without interpreting the answer in the browser', async () => {
  client.reviews.mockResolvedValue([]);
  client.reviewFindings.mockResolvedValue([
    {
      findingId: 'finding-1',
      opportunityId: 'review-1',
      items: [
        { kind: 'MISSING', requirementDescription: 'Independent counterexample' },
        { kind: 'SUPPORT', requirementDescription: null },
        { kind: 'CHALLENGE', requirementDescription: null },
        { kind: 'NO_CHANGE', requirementDescription: null },
      ],
      reason: null,
    },
  ]);
  await act(async () => root.render(<JudgmentReviewPanel locale="en" />));
  expect(container.textContent).toContain('Missing evidence: Independent counterexample');
  expect(container.textContent).toContain('Supporting evidence');
  expect(container.textContent).toContain('Challenging evidence');
  expect(container.textContent).toContain('No change to the standard');
  expect(container.textContent).not.toContain('NO_CHANGE');
  expect(client.prepareReview).not.toHaveBeenCalled();
});

it('waits for the Workshop interaction to settle before preparing a review', async () => {
  await act(async () => root.render(<JudgmentReviewPanel locale="en" interactionBusy />));
  expect(client.reviews).not.toHaveBeenCalled();
  await act(async () => root.render(<JudgmentReviewPanel locale="en" interactionBusy={false} />));
  expect(client.prepareReview).toHaveBeenCalledWith('review-1', 1, true);
});

it('defers an eligible review without a presentation when the Workshop window is not safe', async () => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  client.prepareReview.mockResolvedValue({
    ...pending,
    state: 'DEFERRED',
    reason: 'WAITING_SAFE_BOUNDARY',
    generation: 2,
    nextEligibleAtMs: Date.now() + 300_000,
  });
  await act(async () => root.render(<JudgmentReviewPanel locale="en" />));
  expect(client.prepareReview).toHaveBeenCalledWith('review-1', 1, false);
  expect(client.confirmReviewRender).not.toHaveBeenCalled();
  expect(container.textContent).toBe('');
});

it('lets the user snooze an offered review without submitting an answer', async () => {
  client.snoozeReview.mockResolvedValue({ ...pending, state: 'DEFERRED', generation: 5 });
  await act(async () => root.render(<JudgmentReviewPanel locale="en" />));
  const later = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Later');
  if (later === undefined) throw new Error('snooze control missing');
  await act(async () => later.click());
  expect(client.snoozeReview).toHaveBeenCalledWith('review-1', 4);
  expect(client.answerReview).not.toHaveBeenCalled();
  expect(container.textContent).toBe('');
});

it('preserves the visible card when dismiss fails so the user can retry', async () => {
  client.dismissReview.mockRejectedValueOnce(new Error('synthetic dismiss failure'));
  await act(async () => root.render(<JudgmentReviewPanel locale="en" />));
  const dismiss = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Dismiss');
  if (dismiss === undefined) throw new Error('dismiss control missing');
  await act(async () => dismiss.click());
  expect(client.dismissReview).toHaveBeenCalledWith('review-1', 4);
  expect(container.textContent).toContain(pending.normativeText);
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  expect(dismiss.disabled).toBe(false);
});

it('keeps the exact draft and command identity after an answer failure', async () => {
  client.answerReview.mockRejectedValueOnce(new Error('synthetic answer failure'));
  await act(async () => root.render(<JudgmentReviewPanel locale="en" />));
  const input = container.querySelector('textarea');
  const submit = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Save answer');
  if (input === null || submit === undefined) throw new Error('review answer controls missing');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, 'The exact user answer');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => submit.click());
  expect(input.value).toBe('The exact user answer');
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  const firstCommand = client.answerReview.mock.calls[0]?.[1]?.commandId;
  await act(async () => submit.click());
  expect(client.answerReview).toHaveBeenCalledTimes(2);
  expect(client.answerReview.mock.calls[1]?.[1]?.commandId).toBe(firstCommand);
  expect(container.textContent).toContain('Answer saved');
});
