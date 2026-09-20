// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { judgmentStandardFixture } from '../../test-support/judgment-standard-fixture';
import { WorkshopInspectorContent } from './WorkshopInspectorContent';

const mocks = vi.hoisted(() => ({ cognitionOperationDetail: vi.fn() }));

vi.mock('../../api/workshop-client', () => ({ workshopClient: { cognitionOperationDetail: mocks.cognitionOperationDetail } }));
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
  });
});
