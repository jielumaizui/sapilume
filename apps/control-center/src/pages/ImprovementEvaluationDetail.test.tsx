// @vitest-environment happy-dom

import { EvolutionEvaluationDetailResponseSchema, EvolutionOverviewResponseSchema } from '@sapilume/core/control-center/evolution-contract';
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { evolutionClient } from '../api/evolution-client';
import { evolutionText } from '../i18n/evolution';
import { type Draft, EvaluationDetail } from './ImprovementEvaluationDetail';

const baselineBundle = {
  context: { weightMode: 'EQUAL', route: 'CURRENT', optionalBudgetPercent: 100 },
  cognition: { guidanceText: '', maxRetryRounds: null },
  llm: { profileRef: null },
  nudge: { mode: 'NORMAL' },
} as const;
const usage = { attempts: 0, knownInputTokens: 0, knownOutputTokens: 0, unknownUsage: 0 };
const unitCounts = { training: 0, verification: 0, unavailableOutput: 0 };

it('shows a frozen P5 delivery candidate as holdout-blocked rather than a blind comparison', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const detail = EvolutionEvaluationDetailResponseSchema.parse({
    capability: null,
    evaluation: {
      evaluationId: 'delivery-evaluation',
      target: 'DECISION_SUPPORT_DELIVERY_V1',
      state: 'INSUFFICIENT',
      mode: 'OFFLINE',
      intent: 'NEW_CANDIDATE',
      candidateId: 'delivery-candidate',
      baselineCandidateId: null,
      revision: 1,
      validityGeneration: 1,
      validUntilMs: Date.now() + 86_400_000,
      createdAtMs: 1,
      result: { reasonCode: 'INSUFFICIENT_HOLDOUT' },
      bundle: { ...baselineBundle, schemaVersion: 2, decisionSupportDelivery: { state: 'ENABLED', cadence: 'QUIET', expressionDepth: 'COMPACT' } },
      baselineBundle,
      baselineBudgetPercent: null,
      usage,
      unitCounts: { training: 3, verification: 0, unavailableOutput: 0 },
    },
    units: [],
    nextOrdinal: null,
    reliability: { state: 'INSUFFICIENT', sampleCount: 0, bins: null },
  });
  try {
    await act(async () =>
      root.render(
        <EvaluationDetail
          detail={detail}
          drafts={{}}
          setDrafts={() => undefined}
          busy={false}
          detailPaging={false}
          loadMoreUnits={async () => undefined}
          overview={null}
          mutate={async () => true}
          label={(key) => evolutionText(key, 'en')}
          stateLabel={(state) => state}
          locale="en"
        />,
      ),
    );
    expect(container.textContent).toContain('Decision-support delivery evaluation');
    expect(container.textContent).toContain('a later independent session');
    expect(container.textContent).not.toContain('Approve');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('shows settled shadow counts and an interrupted shadow reason without offering activation', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const evaluation = {
    evaluationId: 'shadow-evaluation',
    target: 'CONTEXT_SELECTION_V1',
    state: 'INSUFFICIENT',
    mode: 'SHADOW',
    intent: 'NEW_CANDIDATE',
    candidateId: 'candidate',
    baselineCandidateId: null,
    revision: 2,
    validityGeneration: 1,
    validUntilMs: Date.now() + 86_400_000,
    createdAtMs: 1,
    bundle: null,
    baselineBudgetPercent: null,
    baselineBundle: null,
    usage,
    unitCounts,
  };
  const render = (result: unknown) =>
    root.render(
      <EvaluationDetail
        detail={EvolutionEvaluationDetailResponseSchema.parse({
          capability: null,
          evaluation: { ...evaluation, result },
          units: [],
          nextOrdinal: null,
          reliability: { state: 'INSUFFICIENT', sampleCount: 0, bins: null },
        })}
        drafts={{}}
        setDrafts={() => undefined}
        busy={false}
        detailPaging={false}
        loadMoreUnits={async () => undefined}
        overview={null}
        mutate={async () => true}
        label={(key) => evolutionText(key, 'en')}
        stateLabel={(state) => state}
        locale="en"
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
    expect(container.textContent).toContain('Shadow observation could not finish: Improvement evidence or runtime state changed.');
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
    capability: null,
    evaluation: {
      evaluationId: 'offline-evaluation',
      target: 'CONTEXT_SELECTION_V1',
      state: 'AWAITING_JUDGMENT',
      mode: 'OFFLINE',
      intent: 'NEW_CANDIDATE',
      candidateId: 'candidate',
      baselineCandidateId: null,
      revision: 7,
      validityGeneration: 3,
      validUntilMs: Date.now() + 86_400_000,
      createdAtMs: 1,
      result: null,
      bundle: null,
      baselineBudgetPercent: 80,
      baselineBundle,
      usage,
      unitCounts,
    },
    units: [
      {
        ordinal: 0,
        unitId: 'unit-one',
        split: 'VERIFICATION',
        consumer: 'CONTEXT',
        retryComparison: null,
        leftContent: 'Baseline answer',
        rightContent: 'Candidate answer',
        judgmentId: null,
        judgmentRevision: 2,
        choice: null,
        acceptabilityChoice: null,
        nudgeRating: null,
        nudgePresentedAtMs: null,
        candidateSide: 'RIGHT',
      },
    ],
    nextOrdinal: 1,
    reliability: { state: 'INSUFFICIENT', sampleCount: 0, bins: null },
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
        locale="en"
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
    mode: 'BOUNDED_AUTO' as const,
    canLearn: true,
    canUseValidated: true,
    revision: 11,
    commandGeneration: 1,
    remoteAttemptBudget: 0,
    cognitionRetry: { userMaxRounds: 3, effectiveMaxRounds: 3, source: 'USER' },
    activeTarget: 'CONTEXT_SELECTION_V1',
    routeRequalification: null,
    signalCount: 12,
    scanFailures: 0,
    scanErrorCode: null,
    evaluationCounts: { total: 1, inProgress: 0, awaitingJudgment: 0, passed: 1 },
    policy: {
      revision: 5,
      state: 'ACTIVE',
      activeCandidateId: 'old-candidate',
      activeEvaluationId: 'old-evaluation',
      activeApprovalId: 'old-approval',
      activeAuthorizationId: null,
      previousCandidateId: null,
      previousEvaluationId: null,
      previousApprovalId: null,
      previousAuthorizationId: null,
      observationState: null,
      reasonCode: null,
      updatedAtMs: 1,
    },
    shadow: null,
    nudge: null,
    nudgeLimit: 'NORMAL',
    nudgeLimitRevision: 0,
  });
  const evaluation = {
    evaluationId: 'passing-evaluation',
    target: 'CONTEXT_SELECTION_V1',
    state: 'PASS',
    mode: 'OFFLINE',
    intent: 'NEW_CANDIDATE',
    candidateId: 'new-candidate',
    baselineCandidateId: null,
    revision: 8,
    validityGeneration: 2,
    validUntilMs: Date.now() + 86_400_000,
    createdAtMs: 1,
    result: null,
    bundle: { ...baselineBundle, context: { ...baselineBundle.context, optionalBudgetPercent: 75 } },
    baselineBudgetPercent: 80,
    baselineBundle,
    usage,
    unitCounts,
  };
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const render = (intent: string, target = 'CONTEXT_SELECTION_V1') =>
    root.render(
      <EvaluationDetail
        detail={EvolutionEvaluationDetailResponseSchema.parse({
          capability: null,
          evaluation: { ...evaluation, intent, target },
          units: [],
          nextOrdinal: null,
          reliability: { state: 'INSUFFICIENT', sampleCount: 0, bins: null },
        })}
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
        locale="en"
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
    await act(async () => render('NEW_CANDIDATE', 'COGNITION_GUIDANCE_V1'));
    expect([...container.querySelectorAll('button')].some((button) => button.textContent === 'Start shadow observation')).toBe(true);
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

it('shows actual retry evidence and lets the user approve the changed retry cap', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const activate = vi.spyOn(evolutionClient, 'activate').mockResolvedValue(undefined as never);
  const startShadow = vi.spyOn(evolutionClient, 'startShadow').mockResolvedValue(undefined as never);
  const overview = EvolutionOverviewResponseSchema.parse({
    programmeId: 'programme',
    mode: 'BOUNDED_AUTO' as const,
    canLearn: true,
    canUseValidated: true,
    revision: 4,
    commandGeneration: 3,
    remoteAttemptBudget: 0,
    cognitionRetry: { userMaxRounds: 3, effectiveMaxRounds: 3, source: 'USER' },
    activeTarget: null,
    routeRequalification: null,
    signalCount: 0,
    scanFailures: 0,
    scanErrorCode: null,
    evaluationCounts: { total: 1, inProgress: 0, awaitingJudgment: 0, passed: 1 },
    policy: {
      revision: 1,
      state: 'BASELINE',
      activeCandidateId: null,
      activeEvaluationId: null,
      activeApprovalId: null,
      activeAuthorizationId: null,
      previousCandidateId: null,
      previousEvaluationId: null,
      previousApprovalId: null,
      previousAuthorizationId: null,
      observationState: null,
      reasonCode: null,
      updatedAtMs: 1,
    },
    shadow: null,
    nudge: null,
    nudgeLimit: 'NORMAL',
    nudgeLimitRevision: 0,
  });
  const detail = EvolutionEvaluationDetailResponseSchema.parse({
    capability: null,
    evaluation: {
      evaluationId: 'retry-evaluation',
      target: 'COGNITION_RETRY_BUDGET_V1',
      state: 'PASS',
      mode: 'OFFLINE',
      intent: 'NEW_CANDIDATE',
      candidateId: 'retry-candidate',
      baselineCandidateId: null,
      revision: 1,
      validityGeneration: 1,
      validUntilMs: Date.now() + 86_400_000,
      createdAtMs: 1,
      result: null,
      bundle: { ...baselineBundle, cognition: { ...baselineBundle.cognition, maxRetryRounds: 2 } },
      baselineBudgetPercent: null,
      baselineBundle: null,
      usage,
      unitCounts,
    },
    units: [
      {
        ordinal: 0,
        unitId: 'operation',
        split: 'VERIFICATION',
        consumer: 'CG_RETRY',
        retryComparison: { kind: 'REMAINED_FAILED', baselineAttempts: 9, candidateAttempts: 6, baselineLatencyMs: 900, candidateLatencyMs: 600 },
        leftContent: null,
        rightContent: null,
        judgmentId: null,
        judgmentRevision: 0,
        choice: null,
        acceptabilityChoice: null,
        nudgeRating: null,
        nudgePresentedAtMs: null,
        candidateSide: null,
      },
    ],
    nextOrdinal: null,
    reliability: { state: 'INSUFFICIENT', sampleCount: 0, bins: null },
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <EvaluationDetail
          detail={detail}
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
          locale="en"
        />,
      ),
    );
    expect(container.textContent).toContain('REMAINED_FAILED');
    expect(container.textContent).toContain('Original attempts: 9');
    expect(container.textContent).toContain('Candidate attempts: 6');
    expect(container.textContent).toContain('Interpretation retry limit after failure (including first): 2');
    const shadow = [...container.querySelectorAll('button')].find((item) => item.textContent === 'Start shadow observation');
    if (shadow === undefined) throw new Error('retry shadow action missing');
    await act(async () => shadow.click());
    expect(startShadow).toHaveBeenCalledWith({ commandId: expect.any(String), candidateId: 'retry-candidate', expectedBaselineRevision: 1 });
    const button = [...container.querySelectorAll('button')].find((item) => item.textContent === 'Approve for future Runs');
    if (button === undefined) throw new Error('retry approval missing');
    await act(async () => button.click());
    expect(activate).toHaveBeenCalledWith(expect.objectContaining({ evaluationId: 'retry-evaluation' }));
    await act(async () =>
      root.render(
        <EvaluationDetail
          detail={{
            ...detail,
            evaluation: { ...detail.evaluation, intent: 'RENEW_ACTIVE', state: 'AWAITING_JUDGMENT' },
            units: detail.units.map((unit) => ({
              ...unit,
              retryComparison: null,
              leftContent: '{"kind":"FAILED","attempts":6}',
            })),
          }}
          drafts={{}}
          setDrafts={() => undefined}
          busy={false}
          detailPaging={false}
          loadMoreUnits={async () => undefined}
          overview={overview}
          mutate={async () => true}
          label={(key) => evolutionText(key, 'en')}
          stateLabel={(state) => state}
          locale="en"
        />,
      ),
    );
    expect(container.textContent).toContain('Continuation acceptability');
    expect(container.textContent).toContain('Retry outcome facts');
    expect(container.querySelector('select')).not.toBeNull();
  } finally {
    activate.mockRestore();
    startShadow.mockRestore();
    await act(async () => root.unmount());
    container.remove();
  }
});

it('shows route consumers and the exact candidate profile in a mixed Context approval', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const overview = EvolutionOverviewResponseSchema.parse({
    programmeId: 'programme',
    mode: 'BOUNDED_AUTO' as const,
    canLearn: true,
    canUseValidated: true,
    revision: 4,
    commandGeneration: 3,
    remoteAttemptBudget: 0,
    cognitionRetry: { userMaxRounds: 3, effectiveMaxRounds: 3, source: 'USER' },
    activeTarget: 'CONTEXT_SELECTION_V1',
    signalCount: 0,
    scanFailures: 0,
    scanErrorCode: null,
    evaluationCounts: { total: 1, inProgress: 0, awaitingJudgment: 0, passed: 1 },
    routeRequalification: null,
    policy: {
      revision: 1,
      state: 'SUSPENDED',
      activeCandidateId: 'old-candidate',
      activeEvaluationId: 'old-evaluation',
      activeApprovalId: 'old-approval',
      activeAuthorizationId: null,
      previousCandidateId: null,
      previousEvaluationId: null,
      previousApprovalId: null,
      previousAuthorizationId: null,
      observationState: null,
      reasonCode: null,
      updatedAtMs: 1,
    },
    shadow: null,
    nudge: null,
    nudgeLimit: 'NORMAL',
    nudgeLimitRevision: 0,
  });
  const detail = EvolutionEvaluationDetailResponseSchema.parse({
    capability: null,
    evaluation: {
      evaluationId: 'mixed-requalification',
      target: 'CONTEXT_SELECTION_V1',
      state: 'PASS',
      mode: 'OFFLINE',
      intent: 'REQUALIFY_SUSPENDED',
      candidateId: 'new-candidate',
      baselineCandidateId: null,
      revision: 2,
      validityGeneration: 1,
      validUntilMs: Date.now() + 86_400_000,
      createdAtMs: 1,
      result: null,
      bundle: { ...baselineBundle, context: { ...baselineBundle.context, optionalBudgetPercent: 75 }, llm: { profileRef: 'candidate-b' } },
      baselineBudgetPercent: 100,
      baselineBundle,
      usage,
      unitCounts,
    },
    units: ['MODEL_ROUTE_INTERPRETATION', 'MODEL_ROUTE_CONSOLIDATION', 'MODEL_ROUTE_QA'].map((consumer, ordinal) => ({
      ordinal,
      unitId: `unit-${ordinal}`,
      split: 'VERIFICATION',
      consumer,
      retryComparison: null,
      leftContent: 'A',
      rightContent: 'B',
      judgmentId: null,
      judgmentRevision: 0,
      choice: null,
      acceptabilityChoice: null,
      nudgeRating: null,
      nudgePresentedAtMs: null,
      candidateSide: 'RIGHT',
    })),
    nextOrdinal: null,
    reliability: { state: 'INSUFFICIENT', sampleCount: 0, bins: null },
  });
  try {
    await act(async () =>
      root.render(
        <EvaluationDetail
          detail={detail}
          drafts={{}}
          setDrafts={() => undefined}
          busy={false}
          detailPaging={false}
          loadMoreUnits={async () => undefined}
          overview={overview}
          mutate={async () => true}
          label={(key) => evolutionText(key, 'en')}
          stateLabel={(state) => state}
          locale="en"
        />,
      ),
    );
    expect(container.textContent).toContain('Cognition interpretation');
    expect(container.textContent).toContain('Cognition consolidation');
    expect(container.textContent).toContain('Evidence answer');
    expect(container.textContent).toContain('Candidate model: candidate-b');
    expect(container.textContent).toContain('100% → Candidate optional Context budget: 75%');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
