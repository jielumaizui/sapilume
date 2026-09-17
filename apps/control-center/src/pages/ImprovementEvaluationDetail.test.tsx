// @vitest-environment happy-dom

import { EvolutionEvaluationDetailResponseSchema, EvolutionOverviewResponseSchema } from '@sapilume/core/control-center/evolution-contract';
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { evolutionClient } from '../api/evolution-client';
import { evolutionText } from '../i18n/evolution';
import { type Draft, EvaluationDetail } from './ImprovementEvaluationDetail';

it('shows settled shadow counts and an interrupted shadow reason without offering activation', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const evaluation = {
    evaluationId: 'shadow-evaluation',
    state: 'INSUFFICIENT',
    mode: 'SHADOW',
    intent: 'NEW_CANDIDATE',
    candidateId: 'candidate',
    revision: 2,
    validityGeneration: 1,
    validUntilMs: 1000,
    createdAtMs: 1,
    bundle: null,
    baselineBudgetPercent: null,
  };
  const render = (result: unknown) =>
    root.render(
      <EvaluationDetail
        detail={EvolutionEvaluationDetailResponseSchema.parse({ evaluation: { ...evaluation, result }, units: [], nextOrdinal: null })}
        drafts={{}}
        setDrafts={() => undefined}
        busy={false}
        detailPaging={false}
        loadMoreUnits={async () => undefined}
        overview={null}
        mutate={async () => true}
        label={(key) => evolutionText(key, 'en')}
        stateLabel={(state) => state}
      />,
    );
  try {
    await act(async () => render({ reasonCode: 'SHADOW_OBSERVATION_ONLY', total: 3, evaluable: 1, technicalViolations: 1, unknown: 1, unjudged: 2 }));
    expect(container.textContent).toContain('Evaluable 1/3');
    expect(container.textContent).toContain('Technical violations 1');
    expect(container.textContent).toContain('Unknown outputs 1');
    expect(container.textContent).toContain('Without independent judgment 2');
    expect(container.textContent).not.toContain('Approve');
    await act(async () => render({ reasonCode: 'UNKNOWN_ATTEMPT' }));
    expect(container.textContent).toContain('Shadow observation could not finish: UNKNOWN_ATTEMPT');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('submits a user judgment against the displayed evaluation and unit revisions', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const judge = vi.spyOn(evolutionClient, 'judge').mockResolvedValue(undefined as never);
  const loadMoreUnits = vi.fn(async () => undefined);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const detail = EvolutionEvaluationDetailResponseSchema.parse({
    evaluation: {
      evaluationId: 'offline-evaluation',
      state: 'AWAITING_JUDGMENT',
      mode: 'OFFLINE',
      intent: 'NEW_CANDIDATE',
      candidateId: 'candidate',
      revision: 7,
      validityGeneration: 3,
      validUntilMs: 1000,
      createdAtMs: 1,
      result: null,
      bundle: null,
      baselineBudgetPercent: 80,
    },
    units: [
      {
        ordinal: 0,
        unitId: 'unit-one',
        split: 'VERIFICATION',
        leftContent: 'Baseline answer',
        rightContent: 'Candidate answer',
        judgmentId: null,
        judgmentRevision: 2,
        choice: null,
        acceptabilityChoice: null,
        candidateSide: 'RIGHT',
      },
    ],
    nextOrdinal: 1,
  });
  function DetailWithDrafts() {
    const [drafts, setDrafts] = useState<Record<string, Draft>>({});
    return (
      <EvaluationDetail
        detail={detail}
        drafts={drafts}
        setDrafts={setDrafts}
        busy={false}
        detailPaging={false}
        loadMoreUnits={loadMoreUnits}
        overview={null}
        mutate={async (operation) => {
          await operation();
          return true;
        }}
        label={(key) => evolutionText(key, 'en')}
        stateLabel={(state) => state}
      />
    );
  }
  try {
    await act(async () => root.render(<DetailWithDrafts />));
    expect(container.textContent).toContain('Baseline answer');
    expect(container.textContent).toContain('Candidate answer');
    const choice = container.querySelector('select');
    const note = container.querySelector('textarea');
    if (choice === null || note === null) throw new Error('Judgment form missing');
    await act(async () => {
      choice.value = 'B';
      choice.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(note, 'Candidate is clearer');
      note.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const submit = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Save judgment');
    if (submit === undefined) throw new Error('Judgment action missing');
    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());
    expect(judge).toHaveBeenCalledWith({
      commandId: expect.any(String),
      expectedEvaluationRevision: 7,
      expectedJudgmentRevision: 2,
      judgment: {
        judgmentId: expect.any(String),
        evaluationId: 'offline-evaluation',
        unitId: 'unit-one',
        validityGeneration: 3,
        note: 'Candidate is clearer',
        reportedBy: 'USER',
        kind: 'PairedComparisonJudgmentV1',
        choice: 'B',
      },
    });
    const more = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Load more');
    if (more === undefined) throw new Error('Evaluation page cursor missing');
    await act(async () => more.click());
    expect(loadMoreUnits).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  }
});

it('offers separate shadow observation and explicit approval for a passing candidate or renewal', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const activate = vi.spyOn(evolutionClient, 'activate').mockResolvedValue(undefined as never);
  const startShadow = vi.spyOn(evolutionClient, 'startShadow').mockResolvedValue(undefined as never);
  const overview = EvolutionOverviewResponseSchema.parse({
    programmeId: 'programme',
    enabled: true,
    revision: 11,
    commandGeneration: 1,
    remoteAttemptBudget: 0,
    signalCount: 12,
    scanFailures: 0,
    scanErrorCode: null,
    policy: {
      revision: 5,
      state: 'ACTIVE',
      activeCandidateId: 'old-candidate',
      activeEvaluationId: 'old-evaluation',
      activeApprovalId: 'old-approval',
      previousCandidateId: null,
      previousEvaluationId: null,
      previousApprovalId: null,
      observationState: null,
      reasonCode: null,
      updatedAtMs: 1,
    },
    shadow: null,
    nudge: null,
  });
  const evaluation = {
    evaluationId: 'passing-evaluation',
    state: 'PASS',
    mode: 'OFFLINE',
    intent: 'NEW_CANDIDATE',
    candidateId: 'new-candidate',
    revision: 8,
    validityGeneration: 2,
    validUntilMs: 1000,
    createdAtMs: 1,
    result: null,
    bundle: { context: { optionalBudgetPercent: 75 } },
    baselineBudgetPercent: 80,
  };
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const render = (intent: string) =>
    root.render(
      <EvaluationDetail
        detail={EvolutionEvaluationDetailResponseSchema.parse({ evaluation: { ...evaluation, intent }, units: [], nextOrdinal: null })}
        drafts={{}}
        setDrafts={() => undefined}
        busy={false}
        detailPaging={false}
        loadMoreUnits={async () => undefined}
        overview={overview}
        mutate={async (operation) => {
          await operation();
          return true;
        }}
        label={(key) => evolutionText(key, 'en')}
        stateLabel={(state) => state}
      />,
    );
  try {
    await act(async () => render('NEW_CANDIDATE'));
    const approve = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Approve for future Runs');
    const shadow = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Start shadow observation');
    if (approve === undefined || shadow === undefined) throw new Error('Candidate actions missing');
    await act(async () => approve.click());
    expect(activate).toHaveBeenCalledWith({
      commandId: expect.any(String),
      evaluationId: 'passing-evaluation',
      expectedProgrammeRevision: 11,
      expectedEvaluationRevision: 8,
      expectedPolicyRevision: 5,
    });
    await act(async () => shadow.click());
    expect(startShadow).toHaveBeenCalledWith({
      commandId: expect.any(String),
      candidateId: 'new-candidate',
      expectedBaselineRevision: 5,
    });
    await act(async () => render('RENEW_ACTIVE'));
    const renew = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Approve renewal with new evidence');
    if (renew === undefined) throw new Error('Renewal approval missing');
    expect(container.textContent).not.toContain('80% → 75%');
    await act(async () => renew.click());
    expect(activate).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  }
});
