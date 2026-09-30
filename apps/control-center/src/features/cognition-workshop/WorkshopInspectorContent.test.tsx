// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { judgmentStandardFixture } from '../../test-support/judgment-standard-fixture';
import { WorkshopInspectorContent } from './WorkshopInspectorContent';

const mocks = vi.hoisted(() => ({ cognitionOperationDetail: vi.fn(), externalEvidenceProgress: vi.fn().mockResolvedValue(null) }));

vi.mock('../../api/workshop-client', () => ({ workshopClient: { cognitionOperationDetail: mocks.cognitionOperationDetail } }));
vi.mock('../../api/judgment-client', () => ({ judgmentClient: { externalEvidenceProgress: mocks.externalEvidenceProgress } }));
vi.mock('../../api/hive-client', () => ({ hiveClient: {} }));
vi.mock('../../inspector/InspectorProvider', () => ({ useInspector: () => ({ openInspector: vi.fn() }) }));
vi.mock('../../session/SessionProvider', () => ({
  useSession: () => ({ session: { userControl: { locale: 'en' }, agents: [] } }),
}));

describe('WorkshopInspectorContent judgment history', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('keeps a superseded structured revision readable with an honest historical basis', async () => {
    const historical = judgmentStandardFixture({
      projection: {
        eligibility: 'INELIGIBLE',
        baseMaturity: 'TENTATIVE',
        contested: false,
        reviewDue: false,
        reason: 'NOT_CURRENT_REVISION',
      },
    });
    mocks.cognitionOperationDetail.mockResolvedValue({
      operationId: 'operation-1',
      trigger: {
        triggerId: 'trigger-1',
        triggerKind: 'EXPLICIT_COMMAND',
        sourceId: 'source-1',
        sourceRevisionId: historical.sourceRevisionId,
        createdAtMs: 1,
        requestIdFingerprint: null,
      },
      operation: {
        kind: 'INTERPRETATION',
        state: 'completed',
        attempt: 1,
        interpretationRounds: 0,
        effectiveMaxRounds: null,
        unknownAttemptCount: 0,
        guidanceAssetId: null,
        policyEvaluationId: null,
        createdAtMs: 1,
        startedAtMs: null,
        finishedAtMs: 1,
        deadlineMs: null,
        terminalReasonCode: null,
      },
      failure: null,
      artifacts: [],
      nextCursor: null,
      judgmentStandard: historical,
    });

    await act(async () => root.render(<WorkshopInspectorContent operationId="operation-1" />));
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Structured rule')));

    expect(container.textContent).toContain(historical.normativeText);
    expect(container.textContent).toContain('This is a historical revision, not the current version');
    expect(container.textContent).toContain(historical.sourceRevisionId);
    expect(mocks.externalEvidenceProgress).not.toHaveBeenCalled();
  });

  it('shows why a structured standard proposal remains Workshop-only', async () => {
    const payload = judgmentStandardFixture().payload;
    mocks.cognitionOperationDetail.mockResolvedValue({
      operationId: 'operation-2',
      trigger: {
        triggerId: 'trigger-2',
        triggerKind: 'EXPLICIT_COMMAND',
        sourceId: null,
        sourceRevisionId: null,
        createdAtMs: 1,
        requestIdFingerprint: null,
      },
      operation: {
        kind: 'INTERPRETATION',
        state: 'completed',
        attempt: 1,
        interpretationRounds: 1,
        effectiveMaxRounds: 3,
        unknownAttemptCount: 0,
        guidanceAssetId: null,
        policyEvaluationId: null,
        createdAtMs: 1,
        startedAtMs: 1,
        finishedAtMs: 2,
        deadlineMs: null,
        terminalReasonCode: 'JUDGMENT_STANDARD_PROPOSAL_DEFERRED',
      },
      failure: null,
      artifacts: [
        {
          kind: 'PROPOSAL',
          proposalId: 'proposal-1',
          statement: { value: 'Prefer reversible changes.', truncated: false },
          type: 'UserDecision',
          applicabilitySummary: { value: payload.applicability.summary, truncated: false },
          allowedInfluence: ['RETRIEVAL', 'REASONING', 'PLANNING'],
          temporalValidity: { kind: 'STANDING' },
          uncertainty: 0.2,
          evidenceSpans: [{ evidenceSpanId: 'span-1', sourceId: null }],
          disposition: 'DEFERRED',
          judgmentStandard: {
            payload,
            authorEvidenceSpanId: null,
            applicabilityEvidenceSpanIds: ['span-1'],
            decisionEpisodeCount: 3,
            provenanceGroupCount: 2,
            groupProjectionGeneration: 1,
            sourceCutDigest: 'c'.repeat(64),
            admissionReasonCode: 'JUDGMENT_STANDARD_NO_EXACT_USER_NORM',
            evidenceEligible: false,
          },
          projection: {
            eligibility: 'INELIGIBLE',
            baseMaturity: 'TENTATIVE',
            contested: false,
            reviewDue: false,
            reason: 'NO_USER_NORM_BASIS',
          },
        },
      ],
      nextCursor: null,
      judgmentStandard: null,
    });

    await act(async () => root.render(<WorkshopInspectorContent operationId="operation-2" />));
    await act(async () => vi.waitFor(() => expect(container.querySelector('[aria-label="Judgment standard proposal assessment"]')).not.toBeNull()));

    expect(container.textContent).toContain('Admission: The exact user norm basis is not currently readable');
    expect(container.textContent).toContain('Exact USER norm basis: missing');
    expect(container.textContent).toContain('independent episodes 3/3');
    expect(container.textContent).toContain('provenance groups 2/2');
    expect(container.textContent).toContain('evidence invalidated');
    expect(container.textContent).toContain('Maturity: Tentative · Not currently eligible · The exact user norm basis is not currently readable');
    expect(container.textContent).toContain('Judgment standard proposal remains in Workshop for review');
    expect(container.textContent).not.toContain('JUDGMENT_STANDARD_PROPOSAL_DEFERRED');
    expect(container.textContent).not.toContain('JUDGMENT_STANDARD_NO_EXACT_USER_NORM');
    expect(container.textContent).not.toContain('TENTATIVE · INELIGIBLE · NO_USER_NORM_BASIS');
    expect(container.textContent).toContain(payload.evidenceRequirements[0]!.description);
  });

  it('shows a failed operation reason without exposing its internal code or empty placeholders', async () => {
    mocks.cognitionOperationDetail.mockResolvedValue({
      operationId: 'operation-3',
      trigger: {
        triggerId: 'trigger-3',
        triggerKind: 'EXPLICIT_COMMAND',
        sourceId: null,
        sourceRevisionId: null,
        createdAtMs: 1,
        requestIdFingerprint: null,
      },
      operation: {
        kind: 'INTERPRETATION',
        state: 'retry_pending',
        attempt: 2,
        interpretationRounds: 1,
        effectiveMaxRounds: 3,
        unknownAttemptCount: 0,
        guidanceAssetId: null,
        policyEvaluationId: null,
        createdAtMs: 1,
        startedAtMs: 1,
        finishedAtMs: null,
        deadlineMs: null,
        terminalReasonCode: 'MODEL_REQUEST_TIMEOUT',
      },
      failure: { stage: 'OPERATION', errorCode: 'MODEL_REQUEST_TIMEOUT', retryable: true, attempt: 2 },
      artifacts: [],
      nextCursor: null,
      judgmentStandard: null,
    });

    await act(async () => root.render(<WorkshopInspectorContent operationId="operation-3" />));
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Model request timed out')));
    expect(container.textContent).toContain('Retry pending · Attempt 2');
    expect(container.textContent).not.toContain('MODEL_REQUEST_TIMEOUT');
    expect(container.querySelectorAll('[role="alert"] p')).toHaveLength(1);
  });
});
