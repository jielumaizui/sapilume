// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { evolutionClient } from '../api/evolution-client';
import { sessionFixture } from '../test-support/session-fixture';
import ImprovementsPage from './ImprovementsPage';

vi.mock('react-router', () => ({ useLocation: () => ({ search: '' }) }));
vi.mock('../session/SessionProvider', () => ({ useSession: () => ({ session: sessionFixture(), refresh: async () => undefined }) }));
vi.mock('./ImprovementEvaluationCreationActions', () => ({ EvaluationCreationActions: () => null }));
vi.mock('./ImprovementGrantControls', () => ({ ImprovementGrantControls: () => null }));
vi.mock('./LearningMethodPanel', () => ({ LearningMethodPanel: () => null }));

it('keeps programme commands disabled until the post-command overview revision arrives', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const initial = {
    mode: 'ARRANGE_ONLY',
    canLearn: false,
    canUseValidated: true,
    programmeId: 'programme',
    revision: 9,
    evaluationCounts: { total: 0, inProgress: 0, awaitingJudgment: 0, passed: 0 },
    policy: null,
    nudge: null,
    nudgeLimit: 'NORMAL',
    remoteAttemptBudget: 0,
    scanErrorCode: null,
  };
  let finishRefresh: ((value: unknown) => void) | undefined;
  vi.spyOn(evolutionClient, 'overview')
    .mockResolvedValueOnce(initial as never)
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRefresh = resolve as (value: unknown) => void;
        }) as never,
    )
    .mockResolvedValue({ ...initial, mode: 'LEARNING_PAUSED', revision: 11 } as never);
  const configure = vi.spyOn(evolutionClient, 'configure').mockResolvedValue({ ...initial, mode: 'BOUNDED_AUTO', revision: 10 } as never);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(<ImprovementsPage eyebrow="Improve" title="Improvements" displayTitle="Improvements" gardenPath="/" dataPrivacyPath="/data-privacy" />),
    );
    const mode = container.querySelector<HTMLSelectElement>('section[aria-labelledby="improvement-programme"] select:has(option[value="BOUNDED_AUTO"])');
    if (mode === null) throw new Error('programme mode control missing');
    await act(async () => {
      mode.value = 'BOUNDED_AUTO';
      mode.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(configure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode: 'BOUNDED_AUTO', expectedRevision: 9 }));
    expect(finishRefresh).toBeDefined();
    expect(mode.disabled).toBe(true);
    await act(async () => finishRefresh?.({ ...initial, mode: 'BOUNDED_AUTO', revision: 10 }));
    expect(mode.disabled).toBe(false);
    expect(mode.value).toBe('BOUNDED_AUTO');
    await act(async () => {
      mode.value = 'LEARNING_PAUSED';
      mode.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(configure).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'LEARNING_PAUSED', expectedRevision: 10 }));
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  }
});

it('keeps the judgment editor mounted and focused while the same evaluation refreshes', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const overview = vi.spyOn(evolutionClient, 'overview').mockResolvedValue({
    mode: 'BOUNDED_AUTO' as const,
    canLearn: true,
    canUseValidated: true,
    programmeId: 'programme',
    evaluationCounts: { total: 1, inProgress: 1, awaitingJudgment: 1, passed: 0 },
    policy: null,
    nudge: null,
    nudgeLimit: 'NORMAL',
    remoteAttemptBudget: 0,
    scanErrorCode: null,
  } as never);
  vi.spyOn(evolutionClient, 'listEvaluations').mockResolvedValue({
    items: [
      { evaluationId: 'evaluation-1', state: 'AWAITING_JUDGMENT', createdAtMs: 2 },
      { evaluationId: 'evaluation-2', state: 'AWAITING_JUDGMENT', createdAtMs: 1 },
    ],
    nextCursor: null,
  } as never);
  const detailValue = {
    capability: null,
    evaluation: {
      evaluationId: 'evaluation-1',
      target: 'CONTEXT_SELECTION_V1',
      state: 'AWAITING_JUDGMENT',
      mode: 'OFFLINE',
      intent: 'NEW_CANDIDATE',
      candidateId: 'candidate-1',
      baselineCandidateId: null,
      revision: 1,
      validityGeneration: 1,
      validUntilMs: Date.now() + 86_400_000,
      createdAtMs: 1,
      result: null,
      bundle: null,
      baselineBundle: null,
      baselineBudgetPercent: 100,
      usage: { attempts: 0, knownInputTokens: 0, knownOutputTokens: 0, unknownUsage: 0 },
      unitCounts: { training: 0, verification: 1, unavailableOutput: 0 },
    },
    units: [
      {
        ordinal: 0,
        unitId: 'unit-1',
        split: 'VERIFICATION',
        consumer: 'CONTEXT',
        retryComparison: null,
        leftContent: 'Baseline answer',
        rightContent: 'Candidate answer',
        judgmentId: null,
        judgmentRevision: 0,
        choice: null,
        acceptabilityChoice: null,
        nudgeRating: null,
        nudgePresentedAtMs: null,
        candidateSide: 'RIGHT',
      },
    ],
    nextOrdinal: null,
    reliability: { state: 'INSUFFICIENT', sampleCount: 0, bins: null },
  } as const;
  const detail = vi.spyOn(evolutionClient, 'evaluationDetail').mockResolvedValue(detailValue as never);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(<ImprovementsPage eyebrow="Improve" title="Improvements" displayTitle="Improvements" gardenPath="/" dataPrivacyPath="/data-privacy" />),
    );
    const evaluations = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Candidates and evaluations');
    if (evaluations === undefined) throw new Error('evaluation view is missing');
    await act(async () => evaluations.click());
    const select = container.querySelector<HTMLButtonElement>('section[aria-labelledby="improvement-evaluations"] li button');
    if (select === null) throw new Error('evaluation list is missing');
    await act(async () => select.click());
    const note = container.querySelector<HTMLTextAreaElement>('textarea');
    if (note === null) throw new Error('judgment editor is missing');
    note.focus();
    let finishRefresh: ((value: typeof detailValue) => void) | undefined;
    detail.mockImplementationOnce(() => new Promise((resolve) => (finishRefresh = resolve)) as never);
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(overview).toHaveBeenCalledTimes(2);
    expect(detail).toHaveBeenCalledTimes(2);
    await act(async () => select.click());
    await act(async () => evaluations.click());
    expect(detail).toHaveBeenCalledTimes(2);
    expect(detail.mock.calls[1]?.[2]?.aborted).toBe(false);
    expect(container.querySelector('textarea')).toBe(note);
    expect(document.activeElement).toBe(note);
    await act(async () => finishRefresh?.(detailValue));
    expect(container.querySelector('textarea')).toBe(note);
    expect(document.activeElement).toBe(note);

    let finishOld: ((value: typeof detailValue) => void) | undefined;
    detail.mockImplementationOnce(() => new Promise((resolve) => (finishOld = resolve)) as never);
    await act(async () => window.dispatchEvent(new Event('focus')));
    const second = container.querySelectorAll<HTMLButtonElement>('section[aria-labelledby="improvement-evaluations"] li button')[1];
    if (second === undefined) throw new Error('second evaluation is missing');
    detail.mockImplementationOnce(
      async () =>
        ({
          ...detailValue,
          evaluation: { ...detailValue.evaluation, evaluationId: 'evaluation-2' },
          units: [{ ...detailValue.units[0]!, unitId: 'unit-2', leftContent: 'Second answer' }],
        }) as never,
    );
    await act(async () => second.click());
    expect(container.textContent).toContain('Second answer');
    await act(async () => finishOld?.(detailValue));
    expect(container.textContent).toContain('Second answer');
    expect(container.textContent).not.toContain('Baseline answer');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  }
});

it('polls unfinished evaluations only while their view is visible', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  const overview = vi.spyOn(evolutionClient, 'overview').mockResolvedValue({
    mode: 'BOUNDED_AUTO' as const,
    canLearn: true,
    canUseValidated: true,
    programmeId: 'programme',
    evaluationCounts: { total: 1, inProgress: 1, awaitingJudgment: 0, passed: 0 },
    policy: null,
    nudge: null,
    nudgeLimit: 'NORMAL',
    remoteAttemptBudget: 0,
    scanErrorCode: null,
  } as never);
  const list = vi.spyOn(evolutionClient, 'listEvaluations').mockResolvedValue({ items: [], nextCursor: null } as never);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const view = (text: string) => {
    const button = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === text);
    if (button === undefined) throw new Error(`missing view: ${text}`);
    return button;
  };
  try {
    await act(async () =>
      root.render(<ImprovementsPage eyebrow="Improve" title="Improvements" displayTitle="Improvements" gardenPath="/" dataPrivacyPath="/data-privacy" />),
    );
    await act(async () => view('Candidates and evaluations').click());
    expect(overview).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(1_999));
    expect(overview).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(overview).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenCalledTimes(2);
    await act(async () => view('In use').click());
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(overview).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
