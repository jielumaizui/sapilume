// @vitest-environment happy-dom

import type { CognitionDetailResponse } from '@sapilume/core/control-center/hive-contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { judgmentStandardFixture } from '../../test-support/judgment-standard-fixture';
import { CognitionInspectorContent } from './CognitionInspectorContent';

const mocks = vi.hoisted(() => ({
  cognitionDetail: vi.fn(),
  cognitionCommandResume: vi.fn(),
  forgetCognitionCommand: vi.fn(),
  openInspector: vi.fn(),
}));

vi.mock('../../api/hive-client', () => ({ hiveClient: { cognitionDetail: mocks.cognitionDetail } }));
vi.mock('../../api/context-client', () => ({ contextClient: { contextPackExplanation: vi.fn() } }));
vi.mock('../../api/workshop-client', () => ({ workshopClient: {} }));
vi.mock('../../api/cognition-command-resume', () => ({
  cognitionCommandResume: mocks.cognitionCommandResume,
  forgetCognitionCommand: mocks.forgetCognitionCommand,
  rememberCognitionCommand: vi.fn(),
}));
vi.mock('../../inspector/InspectorProvider', () => ({ useInspector: () => ({ openInspector: mocks.openInspector }) }));
vi.mock('../../session/SessionProvider', () => ({
  useSession: () => ({ session: { sessionId: 'session-1', userControl: { locale: 'en' } } }),
}));
vi.mock('../cognition-workshop/JudgmentStandardEditor', () => ({
  JudgmentStandardEditor: ({ initial }: { initial?: { revisionId: string } }) => (
    <div data-structured-editor={initial?.revisionId}>Structured revision editor</div>
  ),
}));

function detail(judgmentStandard: CognitionDetailResponse['judgmentStandard']): CognitionDetailResponse {
  return {
    cognitionId: 'cognition-standard-1',
    cognitiveRevisionId: 'cognitive-revision-1',
    statement: 'Choose reversible changes when evidence is incomplete.',
    type: 'UserDecision',
    applicability: {
      summary: 'Architecture changes with incomplete evidence.',
      activities: ['implementation'],
      objects: ['architecture'],
      toolsTechnologies: [],
      environments: [],
      audiences: [],
    },
    allowedInfluence: ['RETRIEVAL', 'REASONING', 'PLANNING'],
    temporalValidity: { kind: 'STANDING' },
    uncertainty: 0,
    assertion: 'USER_CONFIRMED',
    provenanceHealth: 'HEALTHY',
    sourceIds: ['source-1'],
    createdByOperationId: 'operation-1',
    evidenceRefs: [],
    contextPackId: null,
    quality: {
      freshness: 'FRESH',
      findings: [],
      findingCount: 0,
      findingsTruncated: false,
      evaluatedAtMs: 1,
    },
    judgmentStandard,
  };
}

describe('CognitionInspectorContent judgment standards', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.cognitionCommandResume.mockReturnValue(null);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('shows the complete structured rule and never offers the generic correction path', async () => {
    const standard = judgmentStandardFixture();
    mocks.cognitionDetail.mockResolvedValue(detail(standard));
    mocks.cognitionCommandResume.mockReturnValue({
      kind: 'RESUME',
      command: {
        action: 'CORRECT',
        commandText: 'obsolete generic correction',
        cognitionId: standard.cognitionId,
        expectedRevisionId: standard.revisionId,
        idempotencyKey: 'obsolete-command',
        sessionId: 'session-1',
        useForEvolution: false,
      },
    });

    await act(async () => root.render(<CognitionInspectorContent cognitionId={standard.cognitionId} />));
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Structured rule')));

    expect(container.textContent).toContain(standard.normativeText);
    expect(container.textContent).toContain('Seek counterevidence');
    expect(container.textContent).toContain('Evidence requirements describe what is needed');
    expect(container.textContent).toContain(standard.sourceRevisionId);
    expect(container.querySelector('[data-structured-editor="cognitive-revision-1"]')).not.toBeNull();
    expect([...container.querySelectorAll('button')].some((button) => button.textContent === 'Correct')).toBe(false);
    expect([...container.querySelectorAll('button')].some((button) => button.textContent === 'Forget')).toBe(true);
    expect(mocks.forgetCognitionCommand).toHaveBeenCalledWith(standard.cognitionId, 'obsolete-command');
  });

  it('retains the existing generic correction action for ordinary cognition', async () => {
    mocks.cognitionDetail.mockResolvedValue(detail(null));

    await act(async () => root.render(<CognitionInspectorContent cognitionId="cognition-standard-1" />));
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Choose reversible changes')));

    expect([...container.querySelectorAll('button')].some((button) => button.textContent === 'Correct')).toBe(true);
    expect(container.querySelector('[data-structured-editor]')).toBeNull();
  });
});
