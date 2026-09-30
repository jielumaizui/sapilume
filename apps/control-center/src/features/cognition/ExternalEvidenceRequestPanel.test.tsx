// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ExternalEvidenceRequestResponse,
  ExternalEvidenceSearchOperationResponse,
  JudgmentEvidenceProgress,
} from '@sapilume/core/control-center/judgment-contract';
import { judgmentStandardFixture } from '../../test-support/judgment-standard-fixture';
import { ExternalEvidenceRequestPanel } from './ExternalEvidenceRequestPanel';

const mocks = vi.hoisted(() => ({
  externalEvidenceProgress: vi.fn(),
  currentExternalEvidencePlan: vi.fn(),
  checkpointExternalEvidencePlan: vi.fn(),
  externalSearchPreconditions: vi.fn(),
  createExternalEvidenceRequest: vi.fn(),
  confirmAutomaticExternalEvidenceQuery: vi.fn(),
  startExternalEvidenceSearch: vi.fn(),
  externalEvidenceSearchOperationForPlan: vi.fn(),
  externalEvidenceSearchOperation: vi.fn(),
  externalEvidenceSearchResults: vi.fn(),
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
const operation: ExternalEvidenceSearchOperationResponse = {
  operationId: '61527f85-151c-4f54-9951-1c4f283254dd',
  triggerKind: 'USER_REQUEST',
  status: 'QUEUED',
  gapId: result.gap.gapId,
  gapGeneration: result.gap.generation,
  judgmentRevisionId: standard.revisionId,
  checkpointId: result.plan.checkpointId,
  initialPlanId: result.plan.planId,
  initialPlanDigest: result.plan.canonicalDigest,
  currentPlanId: result.plan.planId,
  currentPlanDigest: result.plan.canonicalDigest,
  currentPlanGeneration: 1,
  roundCursor: 1,
  causalRootRef: result.plan.causalRootRef,
  autoSearchDepth: 0,
  profileId: '63a81c8d-294f-4592-bb6b-f1bb4fd603ce',
  profileGeneration: 1,
  destinationFingerprint: `sha256:${'c'.repeat(64)}`,
  credentialSlotOrdinal: 1,
  quotaPoolRef: 'pool-primary',
  authorizationId: '26032bf6-cabe-40ba-82d6-4886ee27526c',
  authorizationGeneration: 1,
  searchPermissionId: 'search-permission',
  fetchPermissionId: 'fetch-permission',
  dataPermissionGeneration: 2,
  deletionGeneration: 3,
  restoreEpoch: 4,
  sendIntentCount: 0,
  metadataResultCount: 0,
  fetchCount: 0,
  readableSourceCount: 0,
  resultSetDigest: null,
  terminalReason: null,
  waitReason: null,
  generation: 1,
  createdAtMs: 1,
  updatedAtMs: 1,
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
    mocks.startExternalEvidenceSearch.mockResolvedValue(operation);
    mocks.externalEvidenceSearchOperationForPlan.mockResolvedValue(null);
    mocks.externalEvidenceSearchOperation.mockResolvedValue({ ...operation, status: 'COMPLETED', generation: 2, updatedAtMs: 2 });
    mocks.externalEvidenceSearchResults.mockResolvedValue([
      {
        resultId: '11111111-1111-4111-8111-111111111111',
        title: 'Public report',
        canonicalUrl: 'https://evidence.example/report',
        provenanceGroupKey: 'e'.repeat(64),
        fetchState: 'FETCHED',
        rejectionReason: null,
      },
      {
        resultId: '22222222-2222-4222-8222-222222222222',
        title: 'Mirrored report',
        canonicalUrl: 'https://mirror.example/report',
        provenanceGroupKey: 'e'.repeat(64),
        fetchState: 'FETCHED',
        rejectionReason: null,
      },
    ]);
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
    expect(container.textContent).toContain('Checkpoint 3: Local precheck recorded');
    expect(container.textContent).not.toContain('PRECHECK_RECORDED');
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
    expect(mocks.externalEvidenceSearchOperationForPlan).toHaveBeenCalledWith(result.plan.planId);
  });

  it('recovers a settled search and its result receipts after reopening the saved query', async () => {
    const successorPlanId = '2a7e9668-5a1f-4d8a-952b-caf39a64816d';
    const secondQuestion = 'Which independent report covers the remaining requirement?';
    mocks.currentExternalEvidencePlan.mockResolvedValue({
      ...result,
      gap: { ...result.gap, state: 'ADDRESSED', generation: 2 },
      plan: {
        ...result.plan,
        planId: successorPlanId,
        planGeneration: 2,
        parentPlanRef: result.plan.planId,
        rounds: [
          result.plan.rounds[0],
          {
            ordinal: 2,
            publicQuestion: secondQuestion,
            maxResults: 5,
            queryDigest: 'f'.repeat(64),
            prerequisiteRoundRef: 'c'.repeat(64),
            reformulationReason: 'SINGLE_PROVENANCE_GROUP',
          },
        ],
      },
    });
    mocks.externalEvidenceSearchOperationForPlan.mockResolvedValue({ ...operation, currentPlanId: successorPlanId, status: 'COMPLETED' });
    await act(async () => root.render(<ExternalEvidenceRequestPanel standard={standard} locale="en" />));
    const view = [...container.querySelectorAll('button')].find((button) => button.textContent === 'View saved query');
    if (view === undefined) throw new Error('missing protected query action');
    await act(async () => view.click());
    expect(container.textContent).toContain('Qualifying material found');
    expect(container.textContent).toContain('Execution completed');
    expect(container.textContent).toContain('Round 1 public question');
    expect(container.textContent).toContain(`Round 2 public question: ${secondQuestion}`);
    expect(container.textContent).toContain('Public report');
    expect(container.textContent).toContain('Independent fetched source groups: 1');
    expect(container.textContent).toContain('Fee estimate: unknown');
    expect(container.textContent).toContain('At fetch: public readable excerpt');
    expect(mocks.startExternalEvidenceSearch).not.toHaveBeenCalled();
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
    expect(container.textContent).toContain('Public query approval required');
    expect(container.textContent).toContain('Requirement coverage: unknown');
    expect(container.textContent).not.toContain('PUBLIC_QUERY_APPROVAL_REQUIRED');
    expect(container.textContent).not.toContain('UNKNOWN');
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

  it('starts an admitted plan separately and renders refreshed operation state without exposing internal enums', async () => {
    mocks.startExternalEvidenceSearch.mockResolvedValue({ ...operation, waitReason: 'PROVIDER_RATE_LIMITED' });
    mocks.externalEvidenceSearchOperation.mockResolvedValue({
      ...operation,
      status: 'COMPLETED',
      terminalReason: 'READABLE_WEB_SOURCE',
      generation: 2,
      updatedAtMs: 2,
    });
    mocks.externalEvidenceSearchResults.mockResolvedValue([
      {
        resultId: '11111111-1111-4111-8111-111111111111',
        title: 'Public report',
        canonicalUrl: 'https://evidence.example/report',
        provenanceGroupKey: 'e'.repeat(64),
        fetchState: 'FETCHED',
        rejectionReason: null,
      },
      {
        resultId: '22222222-2222-4222-8222-222222222222',
        title: 'Restricted report',
        canonicalUrl: 'https://mirror.example/report',
        provenanceGroupKey: 'f'.repeat(64),
        fetchState: 'REJECTED',
        rejectionReason: 'ROBOTS_DENIED',
      },
    ]);
    const admitted = {
      ...result,
      admission: {
        ...result.admission,
        profileGeneration: 1,
        authorizationGeneration: 1,
        status: 'ADMITTED' as const,
        denialReasons: [],
        quote: {
          ...result.admission.quote,
          providerCreditsRemaining: 1_000,
          productRequestsRemaining: 25,
          productCreditsRemaining: 800,
        },
      },
    };
    mocks.currentExternalEvidencePlan.mockResolvedValue(admitted);
    await act(async () => root.render(<ExternalEvidenceRequestPanel standard={standard} locale="en" />));
    const view = [...container.querySelectorAll('button')].find((button) => button.textContent === 'View saved query');
    if (view === undefined) throw new Error('missing protected query action');
    await act(async () => view.click());

    const start = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Start public evidence search');
    if (start === undefined) throw new Error('missing start action');
    expect(start.disabled).toBe(false);
    await act(async () => start.click());
    expect(mocks.startExternalEvidenceSearch).toHaveBeenCalledWith({
      gapId: admitted.gap.gapId,
      gapGeneration: admitted.gap.generation,
      planId: admitted.plan.planId,
      planDigest: admitted.plan.canonicalDigest,
    });
    expect(container.textContent).toContain('Search status: Queued');
    expect(container.textContent).not.toContain('Search status: QUEUED');
    expect(container.textContent).toContain('Waiting reason: Provider requested a later retry');
    expect(container.textContent).not.toContain('PROVIDER_RATE_LIMITED');

    const refresh = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Refresh search status');
    if (refresh === undefined) throw new Error('missing refresh action');
    await act(async () => refresh.click());
    expect(mocks.externalEvidenceSearchOperation).toHaveBeenCalledWith(operation.operationId);
    expect(mocks.externalEvidenceSearchResults).toHaveBeenCalledWith(operation.operationId);
    expect(container.textContent).toContain('Search status: Execution completed');
    expect(container.textContent).toContain('Execution reason: Readable public material was found');
    expect(container.textContent).toContain('Website crawling rules prohibit access');
    expect(container.textContent).not.toContain('READABLE_WEB_SOURCE');
    expect(container.textContent).not.toContain('ROBOTS_DENIED');
    expect(container.textContent).toContain('Evidence gap: Open');
    const recheck = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Refresh search status');
    if (recheck === undefined) throw new Error('terminal operation must still allow independent gap refresh');
    mocks.currentExternalEvidencePlan.mockResolvedValueOnce({
      ...admitted,
      gap: { ...admitted.gap, state: 'ADDRESSED', generation: admitted.gap.generation + 1 },
    });
    await act(async () => recheck.click());
    expect(container.textContent).toContain('Evidence gap: Qualifying material found');
    expect(container.textContent).toContain('Public report');
    expect(container.textContent).toContain('Search sends 0/2');
    expect(container.textContent).toContain('Execution status does not mean the evidence gap is resolved.');
  });

  it('explains an uncertain send and hides an unexpected internal failure code', async () => {
    mocks.currentExternalEvidencePlan.mockResolvedValue(result);
    mocks.externalEvidenceSearchOperationForPlan.mockResolvedValue({
      ...operation,
      status: 'RECONCILING',
      terminalReason: 'EXTERNAL_SEARCH_OUTCOME_UNKNOWN',
    });
    await act(async () => root.render(<ExternalEvidenceRequestPanel standard={standard} locale="zh" />));
    const view = [...container.querySelectorAll('button')].find((button) => button.textContent === '查看已保存的查询');
    if (view === undefined) throw new Error('missing protected query action');
    await act(async () => view.click());
    expect(container.textContent).toContain('正在核对未确定发送');
    expect(container.textContent).toContain('发送结果未确认；为避免重复请求，系统不会自动重发');
    expect(container.textContent).not.toContain('EXTERNAL_SEARCH_OUTCOME_UNKNOWN');

    mocks.externalEvidenceSearchOperation
      .mockResolvedValueOnce({ ...operation, status: 'FAILED', terminalReason: 'PUBLIC_WEB_PROXY_AUTO_UNSUPPORTED' })
      .mockResolvedValue({ ...operation, status: 'FAILED', terminalReason: 'UNRECOGNIZED_INTERNAL_FAILURE' });
    const refresh = [...container.querySelectorAll('button')].find((button) => button.textContent === '刷新搜索状态');
    if (refresh === undefined) throw new Error('missing refresh action');
    await act(async () => refresh.click());
    expect(container.textContent).toContain('当前自动代理配置不受支持，请配置明确的 HTTPS 或 SOCKS 代理');
    expect(container.textContent).not.toContain('PUBLIC_WEB_PROXY_AUTO_UNSUPPORTED');
    await act(async () => refresh.click());
    expect(container.textContent).toContain('当前原因无法在此解释，请查看诊断记录。');
    expect(container.textContent).not.toContain('UNRECOGNIZED_INTERNAL_FAILURE');
  });

  it('refreshes an automatic checkpoint against its own current gap instead of the explicit-request query', async () => {
    const automatic = { ...result, plan: { ...result.plan, checkpointOrdinal: 3 } };
    mocks.externalEvidenceProgress.mockResolvedValue({
      ...progress,
      checkpoints: [
        {
          ordinal: 3,
          result: 'PUBLIC_QUERY_PREPARED',
          summary: null,
          publicQuery: {
            state: 'PREPARED',
            checkpointId: result.plan.checkpointId,
            gapId: result.gap.gapId,
            gapGeneration: result.gap.generation,
            requirementOrdinal: 0,
          },
        },
      ],
    });
    mocks.checkpointExternalEvidencePlan.mockResolvedValue(automatic);
    mocks.externalEvidenceSearchOperationForPlan.mockResolvedValue(operation);
    await act(async () => root.render(<ExternalEvidenceRequestPanel standard={standard} locale="en" />));
    const view = [...container.querySelectorAll('button')].find((button) => button.textContent === 'View this checkpoint query 3');
    if (view === undefined) throw new Error('checkpoint query action missing');
    await act(async () => view.click());
    const refresh = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Refresh search status');
    if (refresh === undefined) throw new Error('checkpoint status action missing');
    mocks.checkpointExternalEvidencePlan.mockResolvedValueOnce({
      ...automatic,
      gap: { ...automatic.gap, state: 'CLOSED_UNRESOLVED', generation: automatic.gap.generation + 1 },
    });
    await act(async () => refresh.click());
    expect(mocks.checkpointExternalEvidencePlan).toHaveBeenLastCalledWith(standard.cognitionId, automatic.plan.checkpointId);
    expect(mocks.currentExternalEvidencePlan).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Evidence gap: Search ended without qualifying material');
  });
});
