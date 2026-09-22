// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExternalEvidenceRequestResponse, JudgmentEvidenceProgress } from '@sapilume/core/control-center/judgment-contract';
import { judgmentStandardFixture } from '../../test-support/judgment-standard-fixture';
import { ExternalEvidenceRequestPanel } from './ExternalEvidenceRequestPanel';

const mocks = vi.hoisted(() => ({
  externalEvidenceProgress: vi.fn(),
  currentExternalEvidencePlan: vi.fn(),
  checkpointExternalEvidencePlan: vi.fn(),
  externalSearchPreconditions: vi.fn(),
  createExternalEvidenceRequest: vi.fn(),
  confirmAutomaticExternalEvidenceQuery: vi.fn(),
}));
vi.mock('../../api/judgment-client', () => ({ judgmentClient: mocks }));

const standard = judgmentStandardFixture();
const progress: JudgmentEvidenceProgress = {
  distinctSituationCount: 3,
  handoffOnlyCount: 1,
  renderedCount: 2,
  nextCheckpointOrdinal: 6,
  checkpoints: [{ ordinal: 3, result: 'PRECHECK_RECORDED', summary: null, publicQuery: null }],
};
const result: ExternalEvidenceRequestResponse = {
  gap: { ...standard.gaps[0]!, gapId: '568a1fb2-7697-47b8-92dd-e6093fd3462b' },
  plan: {
    planId: 'ba7a22f1-b71e-42b3-ae8d-454f354f32c8',
    planGeneration: 1,
    parentPlanRef: null,
    gapId: '568a1fb2-7697-47b8-92dd-e6093fd3462b',
    gapGeneration: 1,
    causalRootRef: 'judgment-standard:cognitive-revision-1:requirement:0',
    autoSearchDepth: 0,
    checkpointId: '88fb670c-1c4d-4c0f-af33-dc27ba0b84f9',
    checkpointOrdinal: null,
    rollingSummaryRef: null,
    rollingSummaryDigest: null,
    publicQueryApprovalCommandId: null,
    rounds: [
      {
        ordinal: 1,
        publicQuestion: 'What independent evidence challenges reversible architecture changes?',
        maxResults: 5,
        queryDigest: 'a'.repeat(64),
        prerequisiteRoundRef: null,
        reformulationReason: null,
      },
    ],
    requiredSourceKindIds: ['WEB'],
    excludedSensitiveTerms: [],
    freshnessRequirement: 'CURRENT_PUBLIC_EVIDENCE',
    maxFetches: 5,
    maxProviderSendIntents: 2,
    planVersion: 1,
    deleteGeneration: 0,
    retentionClass: 'LOCAL_PROTECTED_QUERY',
    createdAtMs: 1,
    canonicalDigest: 'b'.repeat(64),
  },
  progress,
  admission: {
    gapId: '568a1fb2-7697-47b8-92dd-e6093fd3462b',
    gapGeneration: 1,
    planId: 'ba7a22f1-b71e-42b3-ae8d-454f354f32c8',
    planDigest: 'b'.repeat(64),
    profileGeneration: null,
    authorizationGeneration: null,
    destinationFingerprint: `sha256:${'c'.repeat(64)}`,
    status: 'DENIED',
    denialReasons: ['PROFILE_MISSING', 'PROVIDER_ALLOWANCE_UNVERIFIED'],
    quote: {
      worstCaseBasicRequests: 2,
      worstCaseCredits: 2,
      maxFetches: 5,
      maxFetchBytes: null,
      automaticDailyRequestLimit: 20,
      automaticMonthlyCreditLimit: 600,
      totalDailyRequestLimit: 25,
      totalMonthlyCreditLimit: 800,
      monthlyUntouchableReserve: 200,
      providerCreditsRemaining: null,
      productRequestsRemaining: null,
      productCreditsRemaining: null,
      nextTrustedResetAtMs: null,
      maximumKnownCostUsd: null,
      validUntilMs: 1,
      digest: 'd'.repeat(64),
    },
  },
};

function setValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(element.constructor.prototype, 'value')?.set?.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('ExternalEvidenceRequestPanel', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    mocks.externalEvidenceProgress.mockResolvedValue(progress);
    mocks.currentExternalEvidencePlan.mockResolvedValue(null);
    mocks.checkpointExternalEvidencePlan.mockResolvedValue(result);
    mocks.externalSearchPreconditions.mockResolvedValue({ p5Revision: 1, dataPermissionGeneration: 2, deletionGeneration: 3, restoreEpoch: 4 });
    mocks.createExternalEvidenceRequest.mockResolvedValue(result);
    mocks.confirmAutomaticExternalEvidenceQuery.mockResolvedValue({
      ...result,
      plan: { ...result.plan, checkpointOrdinal: 3, rollingSummaryRef: result.plan.checkpointId, rollingSummaryDigest: 'c'.repeat(64) },
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('shows delivery progress without reading a protected query and only reads that query after an explicit click', async () => {
    await act(async () => root.render(<ExternalEvidenceRequestPanel standard={standard} locale="en" />));
    expect(container.textContent).toContain('Distinct delivered decision situations for this revision: 3');
    expect(container.textContent).toContain('Delivery receipts: handoff / render: 1 / 2');
    expect(container.textContent).toContain('Checkpoint 3: PRECHECK_RECORDED');
    expect(mocks.currentExternalEvidencePlan).not.toHaveBeenCalled();

    const view = [...container.querySelectorAll('button')].find((button) => button.textContent === 'View saved query');
    if (view === undefined) throw new Error('missing protected query action');
    await act(async () => view.click());
    expect(mocks.currentExternalEvidencePlan).toHaveBeenCalledWith(standard.cognitionId, 0);
    expect(container.textContent).toContain('No current query plan is readable');

    mocks.currentExternalEvidencePlan.mockResolvedValueOnce(result);
    await act(async () => view.click());
    expect(container.textContent).toContain(result.plan.rounds[0]!.publicQuestion);
    expect(container.textContent).toContain('Provider and product balances');
    expect(container.textContent).toContain('Tavily profile is missing');
  });

  it('requires a separate confirmation for an automatic checkpoint public question', async () => {
    const pendingProgress = {
      ...progress,
      checkpoints: [
        {
          ordinal: 3,
          result: 'PUBLIC_QUERY_APPROVAL_REQUIRED',
          summary: { positiveCount: 1, negativeCount: 0, unknownCount: 2, coverageBitmap: ['UNKNOWN'] },
          publicQuery: {
            state: 'AWAITING_CONFIRMATION',
            checkpointId: result.plan.checkpointId,
            gapId: result.gap.gapId,
            gapGeneration: 1,
            requirementOrdinal: 0,
          },
        },
      ],
    } satisfies JudgmentEvidenceProgress;
    mocks.externalEvidenceProgress.mockResolvedValue(pendingProgress);
    mocks.confirmAutomaticExternalEvidenceQuery.mockResolvedValue({
      ...result,
      progress: {
        ...pendingProgress,
        checkpoints: pendingProgress.checkpoints.map((checkpoint) => ({
          ...checkpoint,
          publicQuery: checkpoint.publicQuery === null ? null : { ...checkpoint.publicQuery, state: 'PREPARED' as const },
        })),
      },
    });
    await act(async () => root.render(<ExternalEvidenceRequestPanel standard={standard} locale="en" />));
    const question = container.querySelector<HTMLInputElement>('input[name="automaticPublicQuestion"]');
    const approval = container.querySelector<HTMLInputElement>('input[name="automaticPublicApproval"]');
    const submit = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Confirm checkpoint query');
    if (question === null || approval === null || submit === undefined) throw new Error('automatic confirmation form missing');
    expect(submit.disabled).toBe(true);
    expect(mocks.currentExternalEvidencePlan).not.toHaveBeenCalled();
    await act(async () => setValue(question, 'What public maintenance evidence compares dependencies?'));
    await act(async () => approval.click());
    expect(submit.disabled).toBe(false);
    await act(async () => setValue(question, 'What independent public maintenance records compare dependencies?'));
    expect(submit.disabled).toBe(true);
    await act(async () => approval.click());
    await act(async () => submit.click());
    expect(mocks.confirmAutomaticExternalEvidenceQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        checkpointId: result.plan.checkpointId,
        gapId: result.gap.gapId,
        gapGeneration: 1,
        publicQuestion: 'What independent public maintenance records compare dependencies?',
        publicQuestionPubliclyApproved: true,
      }),
    );
    expect(mocks.createExternalEvidenceRequest).not.toHaveBeenCalled();
    const viewCheckpoint = [...container.querySelectorAll('button')].find((button) => button.textContent === 'View this checkpoint query 3');
    if (viewCheckpoint === undefined) throw new Error('saved automatic query view missing');
    await act(async () => viewCheckpoint.click());
    expect(mocks.checkpointExternalEvidencePlan).toHaveBeenCalledWith(standard.cognitionId, result.plan.checkpointId);
  });

  it('saves an exact explicit request locally, invalidates a prepared preview when the public draft changes, and requires renewed approval', async () => {
    await act(async () => root.render(<ExternalEvidenceRequestPanel standard={standard} locale="en" />));
    const request = container.querySelector('textarea');
    const question = container.querySelector<HTMLInputElement>('input[maxlength="240"]');
    const approval = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    const submit = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Prepare locally only');
    if (request === null || question === null || approval === null || submit === undefined) throw new Error('missing query form');
    expect(submit.disabled).toBe(true);
    await act(async () => setValue(request, 'Please search external evidence for this requirement.'));
    await act(async () => setValue(question, result.plan.rounds[0]!.publicQuestion));
    await act(async () => approval.click());
    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());
    expect(mocks.createExternalEvidenceRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        cognitionId: standard.cognitionId,
        expectedRevisionId: standard.revisionId,
        requirementOrdinal: 0,
        requestText: 'Please search external evidence for this requirement.',
        publicQuestion: result.plan.rounds[0]!.publicQuestion,
        publicQuestionPubliclyApproved: true,
        expectedDataPermissionGeneration: 2,
        expectedDeletionGeneration: 3,
        expectedRestoreEpoch: 4,
      }),
    );
    expect(container.textContent).toContain('Local query prepared; no request was sent');
    await act(async () => setValue(question, 'What public evidence challenges another architecture choice?'));
    expect(container.textContent).not.toContain('Local query prepared; no request was sent');
    expect(approval.checked).toBe(false);
    expect(submit.disabled).toBe(true);
  });

  it('keeps an unsuccessful local command visible as an error, without presenting a prepared plan', async () => {
    mocks.createExternalEvidenceRequest.mockRejectedValue(new Error('local write failed'));
    await act(async () => root.render(<ExternalEvidenceRequestPanel standard={standard} locale="en" />));
    const request = container.querySelector('textarea');
    const question = container.querySelector<HTMLInputElement>('input[maxlength="240"]');
    const approval = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    const submit = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Prepare locally only');
    if (request === null || question === null || approval === null || submit === undefined) throw new Error('missing query form');
    await act(async () => setValue(request, 'Please search external evidence for this requirement.'));
    await act(async () => setValue(question, result.plan.rounds[0]!.publicQuestion));
    await act(async () => approval.click());
    await act(async () => submit.click());
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.textContent).not.toContain('Local query prepared; no request was sent');
  });
});
