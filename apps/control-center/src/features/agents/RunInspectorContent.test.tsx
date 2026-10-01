// @vitest-environment happy-dom

import type { AgentRunDetailResponse } from '@sapilume/core/control-center/agent-runtime-contract';
import type { ContextPackExplanationResponse } from '@sapilume/core/control-center/context-contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiCommandError } from '../../api/transport';
import { RunInspectorContent } from './RunInspectorContent';

const mocks = vi.hoisted(() => ({
  closeInspector: vi.fn(),
  contextPackExplanation: vi.fn(),
  recordDecisionRender: vi.fn(),
  deleteRun: vi.fn(),
  dismissSuggestion: vi.fn(),
  endCoordination: vi.fn(),
  inspectRun: vi.fn(),
  listRunFacts: vi.fn(),
  listRuns: vi.fn(),
  previewDeletion: vi.fn(),
  recordFeedback: vi.fn(),
  stopRun: vi.fn(),
  openInspector: vi.fn(),
}));

vi.mock('../../api/agent-runtime-client', () => ({
  agentRuntimeClient: {
    deleteRun: mocks.deleteRun,
    dismissSuggestion: mocks.dismissSuggestion,
    endCoordination: mocks.endCoordination,
    inspectRun: mocks.inspectRun,
    listRunFacts: mocks.listRunFacts,
    listRuns: mocks.listRuns,
    previewDeletion: mocks.previewDeletion,
    recordFeedback: mocks.recordFeedback,
    stopRun: mocks.stopRun,
  },
}));
vi.mock('../../api/context-client', () => ({
  contextClient: { contextPackExplanation: mocks.contextPackExplanation, recordDecisionRender: mocks.recordDecisionRender },
}));
vi.mock('../../inspector/InspectorProvider', () => ({
  useInspector: () => ({ closeInspector: mocks.closeInspector, openInspector: mocks.openInspector }),
}));

const detail: AgentRunDetailResponse = {
  run: {
    runId: 'run-1',
    agentRegistrationId: 'registration-codex',
    revision: 4,
    fidelity: 'TURN_BOUNDED',
    initialContextEligible: true,
    observability: 'OBSERVABLE',
    state: 'ENDED',
    closeReason: 'NATIVE_TURN_END',
    runStopResult: null,
    dismissedReasons: [],
    feedbackCount: 1,
    createdAtMs: 1_700_000_000_000,
    lastObservedAtMs: 1_700_000_000_100,
    closedAtMs: 1_700_000_000_100,
    latestContext: {
      exposureId: 'exposure-1',
      status: 'SETTLED',
      outcome: 'PREPARED',
      handoff: 'REPORTED',
    },
  },
  exposures: [
    {
      exposureId: 'exposure-1',
      attemptNo: 1,
      requestKind: 'INITIAL',
      status: 'SETTLED',
      outcome: 'PREPARED',
      detailCode: null,
      contextPackIdentity: 'pack-1',
      contextPackId: 'pack-id-1',
      durationMs: 12,
      handoff: 'REPORTED',
      createdAtMs: 1_700_000_000_000,
      settledAtMs: 1_700_000_000_012,
    },
  ],
  facts: [
    {
      linkId: 'link-1',
      exposureId: 'exposure-1',
      kind: 'CONTEXT_COGNITION',
      sourceId: null,
      sourceRevisionId: null,
      evidenceSpanId: null,
      nativeSessionId: null,
      nativeTurnId: null,
      cognitionId: 'cognition-1',
      cognitiveRevisionId: 'revision-1',
      ordinal: 0,
      commandId: null,
      createdAtMs: 1_700_000_000_010,
    },
  ],
  nextFactCursor: null,
  suggestion: null,
};

const explanation: ContextPackExplanationResponse = {
  consumerKind: 'AGENT_RUN',
  commandId: null,
  problemId: null,
  executionId: null,
  packId: 'pack-id-1',
  packIdentity: 'pack-1',
  runId: 'run-1',
  nativeTurnId: 'native-turn-1',
  evaluatedAtMs: 1_700_000_000_000,
  status: 'FROZEN',
  truncated: false,
  retrievalTrace: {
    evaluatedAtMs: 1_700_000_000_000,
    cognitionWatermark: '7',
    contextWatermark: 1,
    eligibilityDigest: '0'.repeat(64),
    deletionGeneration: 0,
    rejectionCounts: { DELIVERY_DENIED: 0, INFLUENCE_NOT_RETRIEVAL: 0, NOT_YET_EFFECTIVE: 0, TEMPORALLY_EXPIRED: 0 },
    eligibleCount: 1,
    lexicalCandidateCount: 1,
    lexicalState: 'USED',
    vectorCandidateCount: 0,
    vectorState: 'DISABLED_INDEX',
    vectorReceipt: null,
    relationCandidateCount: 0,
    relationState: 'NOT_USED_NO_MATCHES',
    rerankCandidateCount: 0,
    rerankState: 'DISABLED_PROFILE',
    rerankReceipt: null,
  },
  evidenceAnswer: { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'PROFILE_UNAVAILABLE' },
  selectedDecision: null,
  decisions: [
    {
      cognitionId: 'cognition-1',
      cognitiveRevisionId: 'revision-1',
      outcome: 'EXCLUDED',
      reasonCodes: ['EXCLUDED_APPLICABILITY_MISMATCH'],
      item: {
        cognitionId: 'cognition-1',
        cognitiveRevisionId: 'revision-1',
        statement: 'Use only for the billing workflow.',
        type: 'USER_KNOWLEDGE',
        applicabilitySummary: 'Billing workflow only',
        allowedInfluence: ['RETRIEVAL'],
        temporalSummary: 'current',
        uncertainty: 0,
        provenanceHealth: 'HEALTHY',
        evidenceState: 'PACKAGED',
        evidenceSpans: [
          {
            evidenceSpanId: 'span-1',
            sourceRevisionId: 'source-revision-1',
            sourceId: 'source-1',
            revisionSeq: 1,
            fragmentOrdinal: 0,
            role: 'USER',
            linkRole: 'BASIS',
            linkOrdinal: 0,
            startUtf8Byte: 0,
            endUtf8Byte: 8,
            quoteSha256: '1'.repeat(64),
            lineStart: 1,
            lineEnd: 1,
          },
        ],
      },
    },
  ],
};

const supportedExplanation: ContextPackExplanationResponse = {
  ...explanation,
  decisionSupport: {
    frame: {
      situation: {
        kind: 'DECISION',
        gateResult: 'ELIGIBLE_EXPLICIT',
        cueSpans: [{ start: 3, end: 5, text: '选择' }],
        exclusionReasons: [],
        inputDigest: 'a'.repeat(64),
        interpreterVersion: 'decision-situation-v1',
      },
      reason: 'INCLUDED',
      shortlistRevisionIds: ['revision-standard'],
      selectorVersion: 'decision-support-selector-v1',
      rendererVersion: 'decision-support-renderer-v1',
      budgetChars: 550,
      outputBudgetChars: 2200,
      maxItems: 20,
      p5Revision: 1,
      decisionSupportRevision: 1,
      standards: [
        {
          cognitionId: 'cognition-standard',
          revisionId: 'revision-standard',
          eligibility: 'ELIGIBLE',
          baseMaturity: 'ESTABLISHED',
          contested: false,
          reviewDue: false,
        },
      ],
      supportItems: [],
      challengeItems: [],
      missingConditions: [],
    },
    block: { blockId: 'b'.repeat(64), content: 'Sapilume decision support:\n- [已建立] check maintenance history\n' },
    presentation: { packIncluded: true, handoffReported: true, renderConfirmed: false, renderedAtMs: null },
  },
};

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const match = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === label);
  if (match === undefined) throw new Error(`Missing button: ${label}`);
  return match;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('RunInspectorContent', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    mocks.contextPackExplanation.mockResolvedValue(explanation);
    mocks.recordDecisionRender.mockResolvedValue({ state: 'RECORDED' });
    mocks.inspectRun.mockResolvedValue(detail);
    mocks.listRunFacts.mockResolvedValue({ facts: [], nextCursor: null });
    mocks.listRuns.mockResolvedValue({ items: [detail.run], nextCursor: null });
    mocks.previewDeletion.mockResolvedValue({
      runId: 'run-1',
      runRevision: 4,
      deletionGeneration: 2,
      deleteExposureCount: 1,
      deletePackCount: 1,
      deleteFactLinkCount: 1,
      retainedSourceCount: 2,
    });
    mocks.recordFeedback.mockResolvedValue({
      created: true,
      state: 'ACTIVE',
      runId: 'run-1',
      runIds: ['run-1'],
      runRevision: 5,
      feedbackRevision: 1,
      exposureId: 'exposure-1',
      commandId: '11111111-1111-4111-8111-111111111111',
      sourceId: 'feedback-source-1',
      sourceRevisionId: 'feedback-revision-1',
      evidenceId: 'feedback-evidence-1',
      evidenceSpanId: 'feedback-span-1',
    });
    mocks.dismissSuggestion.mockResolvedValue({
      runId: 'run-1',
      runRevision: 5,
      changed: true,
      dismissedReasons: ['CONTEXT_ATTEMPT_FAILED'],
    });
    mocks.endCoordination.mockResolvedValue({
      runId: 'run-1',
      runRevision: 5,
      outcome: 'ENDED',
      changed: true,
      closeReason: 'USER_END_COORDINATION',
    });
    mocks.stopRun.mockResolvedValue({
      runId: 'run-1',
      outcome: 'UNSUPPORTED_BY_CONNECTOR',
      detail: 'connector does not expose a supported native stop surface',
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    try {
      await act(async () => root.unmount());
    } finally {
      container.remove();
    }
  });

  const renderView = async (runId: string, locale: 'en' | 'zh', authorityRevision: string, interactionIdentity: string) => {
    await act(async () =>
      root.render(
        <MemoryRouter>
          <RunInspectorContent runId={runId} locale={locale} authorityRevision={authorityRevision} interactionIdentity={interactionIdentity} />
        </MemoryRouter>,
      ),
    );
  };

  const renderInspector = async () => {
    await renderView('run-1', 'en', 'session-1:4:2', 'session-1');
  };

  it('shows exact historical references and the handoff caveat without claiming external use', async () => {
    await renderInspector();
    expect(mocks.inspectRun).toHaveBeenCalledWith('run-1', expect.any(AbortSignal));
    expect(container.textContent).toContain('Context prepared');
    expect(container.textContent).toContain('Handoff reported; Agent use was not observed');
    expect(container.textContent).toContain('Context referencerevision-1');
    expect(container.textContent).not.toContain('CONTEXT_COGNITION');
    expect(container.textContent).toContain('Sources and cognition remain by default.');
  });

  it('acks only after the controlled decision block has committed to the mounted Inspector', async () => {
    const frames: FrameRequestCallback[] = [];
    const animation = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    const cancellation = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
    try {
      mocks.contextPackExplanation.mockResolvedValue(supportedExplanation);
      await renderInspector();
      await act(async () => button(container, 'View exact Context basis').click());
      expect(container.textContent).toContain('check maintenance history');
      expect(container.textContent).toContain('The structured situation matches the standard’s scope.');
      expect(mocks.recordDecisionRender).not.toHaveBeenCalled();
      await act(async () => {
        frames.splice(0).forEach((frame) => frame(0));
      });
      expect(mocks.recordDecisionRender).toHaveBeenCalledWith(
        'pack-id-1',
        { blockId: 'b'.repeat(64), rendererGeneration: expect.any(Number) },
        expect.any(AbortSignal),
      );
      expect(container.textContent).toContain('Inspector render confirmed: ✓');
    } finally {
      animation.mockRestore();
      cancellation.mockRestore();
    }
  });

  it('shows contested maturity and the number of challenges omitted from the bounded block', async () => {
    mocks.contextPackExplanation.mockResolvedValue({
      ...supportedExplanation,
      decisionSupport: {
        ...supportedExplanation.decisionSupport!,
        frame: {
          ...supportedExplanation.decisionSupport!.frame,
          standards: [{ ...supportedExplanation.decisionSupport!.frame.standards[0]!, baseMaturity: 'TENTATIVE', contested: true, reviewDue: true }],
          challengeTruncation: { reason: 'CHALLENGE_TRUNCATED', remainingCount: 5 },
        },
        presentation: { ...supportedExplanation.decisionSupport!.presentation, renderConfirmed: true },
      },
    });
    await renderInspector();
    await act(async () => button(container, 'View exact Context basis').click());
    expect(container.textContent).toContain('Tentative · revision-standard · Contested · Review due');
    expect(container.textContent).toContain('5 more challenges are not shown here; open the standard for details.');
    expect(container.textContent).not.toContain('CHALLENGE_TRUNCATED');
    expect(mocks.recordDecisionRender).not.toHaveBeenCalled();
  });

  it('does not ack a decision block when the Inspector unmounts before its render frame', async () => {
    const frames: FrameRequestCallback[] = [];
    const animation = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    const cancellation = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
    try {
      mocks.contextPackExplanation.mockResolvedValue(supportedExplanation);
      await renderInspector();
      await act(async () => button(container, 'View exact Context basis').click());
      await act(async () =>
        root.render(
          <MemoryRouter>
            <div>Another view</div>
          </MemoryRouter>,
        ),
      );
      await act(async () => {
        frames.splice(0).forEach((frame) => frame(0));
      });
      expect(mocks.recordDecisionRender).not.toHaveBeenCalled();
    } finally {
      animation.mockRestore();
      cancellation.mockRestore();
    }
  });

  it('explains an omitted block without claiming an Agent handoff or Inspector render', async () => {
    mocks.contextPackExplanation.mockResolvedValue({
      ...supportedExplanation,
      decisionSupport: {
        ...supportedExplanation.decisionSupport!,
        frame: { ...supportedExplanation.decisionSupport!.frame, reason: 'BUDGET_EXHAUSTED', standards: [] },
        block: null,
        presentation: { packIncluded: false, handoffReported: false, renderConfirmed: false, renderedAtMs: null },
      },
    });
    await renderInspector();
    await act(async () => button(container, 'View exact Context basis').click());
    expect(container.textContent).toContain('The session or recent intervention budget is exhausted.');
    expect(container.textContent).toContain('Pack included: —');
    expect(mocks.recordDecisionRender).not.toHaveBeenCalled();
  });

  it('aborts a pending render receipt when the Inspector leaves after the frame', async () => {
    const frames: FrameRequestCallback[] = [];
    const pending = deferred<{ state: 'RECORDED' }>();
    const animation = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    mocks.recordDecisionRender.mockReturnValueOnce(pending.promise);
    try {
      mocks.contextPackExplanation.mockResolvedValue(supportedExplanation);
      await renderInspector();
      await act(async () => button(container, 'View exact Context basis').click());
      await act(async () => frames.splice(0).forEach((frame) => frame(0)));
      const signal = mocks.recordDecisionRender.mock.calls[0]?.[2] as AbortSignal;
      expect(signal.aborted).toBe(false);
      await act(async () =>
        root.render(
          <MemoryRouter>
            <div>Another view</div>
          </MemoryRouter>,
        ),
      );
      expect(signal.aborted).toBe(true);
      await act(async () => {
        pending.resolve({ state: 'RECORDED' });
        await pending.promise;
      });
      expect(container.textContent).not.toContain('Inspector render confirmed: ✓');
    } finally {
      animation.mockRestore();
    }
  });

  it('shows the initial delivery and both explicit refresh attempts in their stable order', async () => {
    mocks.inspectRun.mockResolvedValueOnce({
      ...detail,
      exposures: [
        detail.exposures[0]!,
        {
          ...detail.exposures[0]!,
          exposureId: 'exposure-2',
          attemptNo: 2,
          requestKind: 'EXPLICIT_REFRESH',
          outcome: 'TIMEOUT',
          contextPackIdentity: null,
          contextPackId: null,
          handoff: 'NOT_ATTEMPTED',
        },
        {
          ...detail.exposures[0]!,
          exposureId: 'exposure-3',
          attemptNo: 3,
          requestKind: 'EXPLICIT_REFRESH',
          outcome: 'EMPTY',
          contextPackIdentity: 'pack-3',
          contextPackId: 'pack-id-3',
          handoff: 'NOT_ATTEMPTED',
        },
      ],
    });

    await renderInspector();

    const text = container.textContent ?? '';
    expect(text.indexOf('#1 · Initial Context')).toBeLessThan(text.indexOf('#2 · Explicit Context refresh'));
    expect(text.indexOf('#2 · Explicit Context refresh')).toBeLessThan(text.indexOf('#3 · Explicit Context refresh'));
    expect(text).toContain('Context timed out');
    expect(text).toContain('Context empty');
  });

  it('keeps the selected historical Exposure and feedback draft while authoritative detail refreshes', async () => {
    const attempts: AgentRunDetailResponse['exposures'] = [
      detail.exposures[0]!,
      {
        ...detail.exposures[0]!,
        exposureId: 'exposure-2',
        attemptNo: 2,
        requestKind: 'EXPLICIT_REFRESH',
        outcome: 'TIMEOUT',
        contextPackIdentity: null,
        contextPackId: null,
      },
      {
        ...detail.exposures[0]!,
        exposureId: 'exposure-3',
        attemptNo: 3,
        requestKind: 'EXPLICIT_REFRESH',
        outcome: 'EMPTY',
        contextPackIdentity: 'pack-3',
        contextPackId: 'pack-id-3',
      },
    ];
    mocks.inspectRun
      .mockResolvedValueOnce({ ...detail, exposures: attempts })
      .mockResolvedValueOnce({
        ...detail,
        run: { ...detail.run, revision: 5 },
        exposures: attempts,
      })
      .mockResolvedValueOnce({
        ...detail,
        run: { ...detail.run, revision: 6 },
        exposures: attempts,
      });
    await renderInspector();

    const firstAttempt = button(container, '#1 · Initial Context');
    const latestAttempt = button(container, '#3 · Explicit Context refresh');
    expect(latestAttempt.getAttribute('aria-pressed')).toBe('true');
    await act(async () => firstAttempt.click());
    expect(firstAttempt.getAttribute('aria-pressed')).toBe('true');
    await act(async () => button(container, 'Record feedback').click());
    const target = container.querySelector<HTMLSelectElement>('#run-feedback-target');
    const text = container.querySelector<HTMLTextAreaElement>('#run-feedback-text');
    if (target === null || text === null) throw new Error('Feedback form missing');
    expect(target.value).toBe('exposure-1');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(text, 'Keep the historical attempt selected.');
      text.dispatchEvent(new Event('input', { bubbles: true }));
      window.dispatchEvent(new Event('focus'));
    });

    expect(mocks.inspectRun).toHaveBeenLastCalledWith('run-1', expect.any(AbortSignal));
    expect(firstAttempt.getAttribute('aria-pressed')).toBe('true');
    expect(target.value).toBe('exposure-1');
    expect(text.value).toBe('Keep the historical attempt selected.');

    await renderView('run-1', 'zh', 'session-1:4:2', 'session-1');
    expect(button(container, '#1 · 初始 Context').getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector<HTMLSelectElement>('#run-feedback-target')?.value).toBe('exposure-1');
    expect(container.querySelector<HTMLTextAreaElement>('#run-feedback-text')?.value).toBe('Keep the historical attempt selected.');

    await renderView('run-1', 'en', 'session-1:5:2', 'session-1');
    expect(button(container, '#1 · Initial Context').getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector<HTMLSelectElement>('#run-feedback-target')?.value).toBe('exposure-1');
    expect(container.querySelector<HTMLTextAreaElement>('#run-feedback-text')?.value).toBe('Keep the historical attempt selected.');
    expect(mocks.inspectRun).toHaveBeenCalledTimes(3);
  });

  it('clears transient feedback state when the browser session identity changes', async () => {
    mocks.inspectRun.mockResolvedValueOnce(detail).mockResolvedValueOnce(detail);
    await renderInspector();
    await act(async () => button(container, 'Record feedback').click());
    const text = container.querySelector<HTMLTextAreaElement>('#run-feedback-text');
    if (text === null) throw new Error('Feedback form missing');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(text, 'Do not cross sessions.');
      text.dispatchEvent(new Event('input', { bubbles: true }));
    });

    await renderView('run-1', 'en', 'session-2:4:2', 'session-2');

    expect(container.querySelector('#run-feedback-text')).toBeNull();
    expect(container.textContent).not.toContain('Do not cross sessions.');
    expect(button(container, 'Record feedback')).toBeTruthy();
  });

  it('discards an in-flight feedback response after the browser session identity changes', async () => {
    const pendingFeedback = deferred<Awaited<ReturnType<typeof mocks.recordFeedback>>>();
    mocks.inspectRun.mockResolvedValueOnce(detail).mockResolvedValueOnce(detail);
    mocks.recordFeedback.mockReturnValueOnce(pendingFeedback.promise);
    await renderInspector();
    await act(async () => button(container, 'Record feedback').click());
    const text = container.querySelector<HTMLTextAreaElement>('#run-feedback-text');
    if (text === null) throw new Error('Feedback form missing');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(text, 'Response belongs to the old session.');
      text.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => button(container, 'Save to Sources and link to run').click());

    await renderView('run-1', 'en', 'session-2:4:2', 'session-2');
    await act(async () => {
      pendingFeedback.resolve({
        created: true,
        state: 'ACTIVE',
        runId: 'run-1',
        runRevision: 5,
        exposureId: 'exposure-1',
        commandId: '11111111-1111-4111-8111-111111111111',
        sourceId: 'old-session-source',
        sourceRevisionId: 'old-session-source-revision',
        evidenceId: 'old-session-evidence',
        evidenceSpanId: 'old-session-span',
      });
      await pendingFeedback.promise;
    });

    expect(container.textContent).not.toContain('old-session-source');
    expect(container.querySelector('#run-feedback-text')).toBeNull();
    expect(button(container, 'Record feedback')).toBeTruthy();
  });

  it('loads one selected Pack on demand and navigates exact Source and current Cognition owners', async () => {
    await renderInspector();

    await act(async () => button(container, 'View exact Context basis').click());

    expect(mocks.contextPackExplanation).toHaveBeenCalledWith('pack-id-1', undefined, expect.any(AbortSignal));
    expect(container.textContent).toContain('Frozen Context · pack-1');
    expect(container.textContent).toContain('Historical revision · revision-1');
    const cognition = button(container, 'Open current Cognition');
    await act(async () => cognition.click());
    expect(mocks.openInspector).toHaveBeenCalledWith({ kind: 'cognition', id: 'cognition-1' }, cognition, '/hive');
    const evidence = button(container, 'Open exact evidence 1 · BASIS');
    await act(async () => evidence.click());
    expect(mocks.openInspector).toHaveBeenCalledWith({ kind: 'source', id: 'source-1', evidenceSpanId: 'span-1' }, evidence, '/sources');
  });

  it('shows expired Pack content without replacing the exact historical revision reference', async () => {
    mocks.inspectRun.mockResolvedValueOnce({
      ...detail,
      exposures: [{ ...detail.exposures[0]!, contextPackId: null }],
    });
    await renderInspector();

    expect(container.textContent).toContain('Expired');
    expect(container.textContent).toContain('revision-1');
    expect(container.textContent).not.toContain('View exact Context basis');
    expect(mocks.contextPackExplanation).not.toHaveBeenCalled();
  });

  it('renders a deleted Run as deleted rather than as an empty or successful record', async () => {
    mocks.inspectRun.mockRejectedValueOnce(new ApiCommandError('AGENT_RUN_NOT_FOUND', 410, undefined));
    await renderInspector();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Deleted');
    expect(container.textContent).not.toContain('No Context delivery');
  });

  it('uses the detail cursor to append exact fact references', async () => {
    mocks.inspectRun.mockResolvedValueOnce({ ...detail, nextFactCursor: 'older-facts' });
    mocks.listRunFacts.mockResolvedValueOnce({
      facts: [{ ...detail.facts[0]!, linkId: 'link-2', cognitiveRevisionId: 'revision-2', createdAtMs: detail.facts[0]!.createdAtMs - 1 }],
      nextCursor: null,
    });
    await renderInspector();

    await act(async () => button(container, 'Load more fact references').click());

    expect(mocks.listRunFacts).toHaveBeenCalledWith('run-1', 'older-facts', expect.any(AbortSignal));
    expect(container.textContent).toContain('revision-1');
    expect(container.textContent).toContain('revision-2');
    expect(container.textContent).not.toContain('Load more fact references');
  });

  it('reports a fact page failure in Facts without leaking it into deletion controls', async () => {
    mocks.inspectRun.mockResolvedValueOnce({ ...detail, nextFactCursor: 'older-facts' });
    mocks.listRunFacts.mockRejectedValueOnce(new ApiCommandError('FACTS_UNAVAILABLE', 503, undefined));
    await renderInspector();

    const loadMore = button(container, 'Load more fact references');
    await act(async () => loadMore.click());

    expect(loadMore.closest('section')?.querySelector('[role="alert"]')?.textContent).toContain('FACTS_UNAVAILABLE');
    expect(button(container, 'Preview deletion').closest('section')?.querySelector('[role="alert"]')).toBeNull();
  });

  it('keeps coordination end, external stop and bounded suggestion dismissal as separate controls', async () => {
    const openDetail: AgentRunDetailResponse = {
      ...detail,
      run: {
        ...detail.run,
        state: 'OPEN',
        closeReason: null,
        closedAtMs: null,
      },
      suggestion: {
        reason: 'CONTEXT_ATTEMPT_FAILED',
        detailCode: 'DELIVERY_TIMEOUT',
        targetPackId: null,
        canRequestExplicitContext: true,
      },
    };
    const afterStop: AgentRunDetailResponse = {
      ...openDetail,
      run: { ...openDetail.run, revision: 5, runStopResult: 'UNSUPPORTED_BY_CONNECTOR' },
    };
    mocks.inspectRun.mockResolvedValueOnce(openDetail).mockResolvedValueOnce(afterStop);
    mocks.dismissSuggestion.mockResolvedValueOnce({
      runId: 'run-1',
      runRevision: 6,
      changed: true,
      dismissedReasons: ['CONTEXT_ATTEMPT_FAILED'],
    });
    mocks.endCoordination.mockRejectedValueOnce(new ApiCommandError('COMMAND_OUTCOME_UNKNOWN', 503, undefined)).mockResolvedValueOnce({
      runId: 'run-1',
      runRevision: 7,
      outcome: 'ENDED',
      changed: false,
      closeReason: 'USER_END_COORDINATION',
    });
    await renderInspector();

    const suggestionLink = container.querySelector<HTMLAnchorElement>('a[href="/system"]');
    expect(suggestionLink?.textContent).toBe('Review the relevant settings or evidence');
    expect(container.textContent).toContain('Sapilume will not retry automatically.');

    await act(async () => button(container, 'Request external Agent stop').click());
    expect(mocks.stopRun).toHaveBeenCalledWith('run-1');
    expect(mocks.inspectRun).toHaveBeenLastCalledWith('run-1', expect.any(AbortSignal));
    expect(container.textContent).toContain('The external Agent cannot be stopped here');
    expect(container.textContent).toContain('End Sapilume coordination');

    await act(async () => button(container, 'Dismiss this suggestion type').click());
    expect(mocks.dismissSuggestion).toHaveBeenCalledWith('run-1', 'CONTEXT_ATTEMPT_FAILED');
    expect(container.textContent).not.toContain('Current suggestion');

    await act(async () => button(container, 'End Sapilume coordination').click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('COMMAND_OUTCOME_UNKNOWN');
    await act(async () => button(container, 'End Sapilume coordination').click());

    expect(mocks.endCoordination).toHaveBeenCalledTimes(2);
    expect(mocks.endCoordination.mock.calls[0]?.[1]).toEqual(mocks.endCoordination.mock.calls[1]?.[1]);
    expect(mocks.endCoordination.mock.calls[0]?.[1]).toEqual({
      commandId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
      expectedRevision: 6,
    });
    expect(container.textContent).toContain('Sapilume coordination ended · USER_END_COORDINATION');
  });

  it('reloads an explicitly stale end revision and uses a new command for the refreshed Run', async () => {
    const openDetail: AgentRunDetailResponse = {
      ...detail,
      run: { ...detail.run, state: 'OPEN', closeReason: null, closedAtMs: null },
    };
    mocks.inspectRun.mockResolvedValueOnce(openDetail).mockResolvedValueOnce({
      ...openDetail,
      run: { ...openDetail.run, revision: 5 },
    });
    mocks.endCoordination.mockRejectedValueOnce(new ApiCommandError('AGENT_RUN_REVISION_CONFLICT', 409, undefined)).mockResolvedValueOnce({
      runId: 'run-1',
      runRevision: 6,
      outcome: 'ENDED',
      changed: true,
      closeReason: 'USER_END_COORDINATION',
    });
    await renderInspector();

    await act(async () => button(container, 'End Sapilume coordination').click());
    expect(mocks.inspectRun).toHaveBeenLastCalledWith('run-1', expect.any(AbortSignal));
    await act(async () => button(container, 'End Sapilume coordination').click());

    const firstAttempt = mocks.endCoordination.mock.calls[0]?.[1] as { commandId: string; expectedRevision: number };
    const secondAttempt = mocks.endCoordination.mock.calls[1]?.[1] as { commandId: string; expectedRevision: number };
    expect(firstAttempt.expectedRevision).toBe(4);
    expect(secondAttempt.expectedRevision).toBe(5);
    expect(secondAttempt.commandId).not.toBe(firstAttempt.commandId);
  });

  it('refreshes the authoritative revision after end before previewing deletion', async () => {
    const openDetail: AgentRunDetailResponse = {
      ...detail,
      run: { ...detail.run, state: 'OPEN', closeReason: null, closedAtMs: null },
    };
    const endedAfterLateTerminal: AgentRunDetailResponse = {
      ...detail,
      run: { ...detail.run, revision: 8, closeReason: 'USER_END_COORDINATION' },
    };
    mocks.inspectRun.mockResolvedValueOnce(openDetail).mockResolvedValueOnce(endedAfterLateTerminal);
    mocks.endCoordination.mockResolvedValueOnce({
      runId: 'run-1',
      runRevision: 5,
      outcome: 'ENDED',
      changed: true,
      closeReason: 'USER_END_COORDINATION',
    });
    await renderInspector();

    await act(async () => button(container, 'End Sapilume coordination').click());
    await act(async () => button(container, 'Preview deletion').click());

    expect(mocks.previewDeletion).toHaveBeenCalledWith('run-1', 8);
  });

  it('does not let an older same-Run refresh overwrite a newer dismissal refresh', async () => {
    const openDetail: AgentRunDetailResponse = {
      ...detail,
      run: { ...detail.run, state: 'OPEN', closeReason: null, closedAtMs: null },
      suggestion: {
        reason: 'DELIVERY_ACCESS_UNAVAILABLE',
        detailCode: 'AGENT_CONNECTION_UNAVAILABLE',
        targetPackId: null,
        canRequestExplicitContext: false,
      },
    };
    const staleStopRefresh = deferred<AgentRunDetailResponse>();
    const currentAfterDismissal: AgentRunDetailResponse = {
      ...openDetail,
      run: { ...openDetail.run, revision: 6, dismissedReasons: ['DELIVERY_ACCESS_UNAVAILABLE'] },
      suggestion: {
        reason: 'CONTEXT_ATTEMPT_FAILED',
        detailCode: 'DELIVERY_TIMEOUT',
        targetPackId: null,
        canRequestExplicitContext: false,
      },
    };
    mocks.inspectRun.mockResolvedValueOnce(openDetail).mockReturnValueOnce(staleStopRefresh.promise).mockResolvedValueOnce(currentAfterDismissal);
    mocks.dismissSuggestion.mockResolvedValueOnce({
      runId: 'run-1',
      runRevision: 6,
      changed: true,
      dismissedReasons: ['DELIVERY_ACCESS_UNAVAILABLE'],
    });
    await renderInspector();

    await act(async () => button(container, 'Request external Agent stop').click());
    await act(async () => button(container, 'Dismiss this suggestion type').click());
    await act(async () => staleStopRefresh.resolve({ ...openDetail, run: { ...openDetail.run, revision: 5 } }));

    expect(container.textContent).toContain('The latest Context attempt did not succeed');
    await act(async () => button(container, 'End Sapilume coordination').click());
    expect(mocks.endCoordination.mock.calls.at(-1)?.[1]).toEqual(expect.objectContaining({ expectedRevision: 6 }));
  });

  it('shows the next valid suggestion after dismissal and opens its exact frozen Context basis', async () => {
    const openDetail: AgentRunDetailResponse = {
      ...detail,
      run: { ...detail.run, state: 'OPEN', closeReason: null, closedAtMs: null },
      suggestion: {
        reason: 'DELIVERY_ACCESS_UNAVAILABLE',
        detailCode: 'CONTEXT_DELIVERY_PERMISSION_MISSING',
        targetPackId: null,
        canRequestExplicitContext: false,
      },
    };
    const nextDetail: AgentRunDetailResponse = {
      ...openDetail,
      run: { ...openDetail.run, revision: 5, dismissedReasons: ['DELIVERY_ACCESS_UNAVAILABLE'] },
      suggestion: {
        reason: 'EVIDENCE_GAP_OR_CONFLICT',
        detailCode: 'CONFLICTING_CURRENT_COGNITION',
        targetPackId: 'pack-id-1',
        canRequestExplicitContext: false,
      },
    };
    mocks.inspectRun.mockResolvedValueOnce(openDetail).mockResolvedValueOnce(nextDetail);
    mocks.dismissSuggestion.mockResolvedValueOnce({
      runId: 'run-1',
      runRevision: 5,
      changed: true,
      dismissedReasons: ['DELIVERY_ACCESS_UNAVAILABLE'],
    });
    await renderInspector();

    await act(async () => button(container, 'Dismiss this suggestion type').click());

    expect(container.textContent).toContain('The latest Context contains an evidence gap or conflict');
    await act(async () => button(container, 'Review the relevant settings or evidence').click());

    expect(mocks.contextPackExplanation).toHaveBeenCalledWith('pack-id-1', undefined, expect.any(AbortSignal));
    expect(container.textContent).toContain('Frozen Context · pack-1');
    expect(container.textContent).toContain('Scope did not match');
    expect(container.textContent).not.toContain('EXCLUDED_APPLICABILITY_MISMATCH');
    expect(container.textContent).toContain('Billing workflow only');
    expect(button(container, 'Open exact evidence 1 · BASIS')).toBeTruthy();
  });

  it('ignores an exact-evidence response after another Run is selected', async () => {
    const runOne: AgentRunDetailResponse = {
      ...detail,
      run: { ...detail.run, state: 'OPEN', closeReason: null, closedAtMs: null },
      suggestion: {
        reason: 'EVIDENCE_GAP_OR_CONFLICT',
        detailCode: 'CONFLICTING_CURRENT_COGNITION',
        targetPackId: 'pack-id-1',
        canRequestExplicitContext: false,
      },
    };
    const runTwo: AgentRunDetailResponse = {
      ...runOne,
      run: { ...runOne.run, runId: 'run-2', agentRegistrationId: 'registration-claude' },
    };
    const oldExplanation = deferred<ContextPackExplanationResponse>();
    mocks.inspectRun.mockResolvedValueOnce(runOne).mockResolvedValueOnce(runTwo);
    mocks.contextPackExplanation.mockReturnValueOnce(oldExplanation.promise);
    await renderInspector();

    await act(async () => button(container, 'Review the relevant settings or evidence').click());
    await renderView('run-2', 'en', 'session-1:4:2', 'session-1');
    await act(async () => oldExplanation.resolve(explanation));

    expect(container.textContent).toContain('registration-claude');
    expect(container.textContent).not.toContain('Frozen Context');
  });

  it('ignores late end, stop and dismissal responses after another Run is selected', async () => {
    const runOne: AgentRunDetailResponse = {
      ...detail,
      run: { ...detail.run, state: 'OPEN', closeReason: null, closedAtMs: null },
      suggestion: { reason: 'CONTEXT_ATTEMPT_FAILED', detailCode: 'DELIVERY_TIMEOUT', targetPackId: null, canRequestExplicitContext: false },
    };
    const runTwo: AgentRunDetailResponse = {
      ...runOne,
      run: { ...runOne.run, runId: 'run-2', agentRegistrationId: 'registration-claude' },
      suggestion: {
        reason: 'DELIVERY_ACCESS_UNAVAILABLE',
        detailCode: 'AGENT_CONNECTION_UNAVAILABLE',
        targetPackId: null,
        canRequestExplicitContext: false,
      },
    };
    const end = deferred<Awaited<ReturnType<typeof mocks.endCoordination>>>();
    const stop = deferred<Awaited<ReturnType<typeof mocks.stopRun>>>();
    const dismissal = deferred<Awaited<ReturnType<typeof mocks.dismissSuggestion>>>();
    mocks.inspectRun.mockResolvedValueOnce(runOne).mockResolvedValueOnce(runTwo);
    mocks.endCoordination.mockReturnValueOnce(end.promise);
    mocks.stopRun.mockReturnValueOnce(stop.promise);
    mocks.dismissSuggestion.mockReturnValueOnce(dismissal.promise);
    await renderInspector();

    await act(async () => {
      button(container, 'End Sapilume coordination').click();
      button(container, 'Request external Agent stop').click();
      button(container, 'Dismiss this suggestion type').click();
    });
    await renderView('run-2', 'en', 'session-1:4:2', 'session-1');
    await act(async () => {
      end.resolve({ runId: 'run-1', runRevision: 5, outcome: 'ENDED', changed: true, closeReason: 'USER_END_COORDINATION' });
      stop.resolve({ runId: 'run-1', outcome: 'UNSUPPORTED_BY_CONNECTOR', detail: 'stale stop result' });
      dismissal.resolve({ runId: 'run-1', runRevision: 5, changed: true, dismissedReasons: ['CONTEXT_ATTEMPT_FAILED'] });
      await Promise.all([end.promise, stop.promise, dismissal.promise]);
    });

    expect(container.textContent).toContain('registration-claude');
    expect(container.textContent).toContain('AGENT_CONNECTION_UNAVAILABLE');
    expect(container.textContent).not.toContain('Sapilume coordination ended');
    expect(container.textContent).not.toContain('stale stop result');
  });

  it('keeps the opened Exposure and command identity while retrying feedback, then reports the local Source', async () => {
    mocks.recordFeedback.mockRejectedValueOnce(new ApiCommandError('COMMAND_OUTCOME_UNKNOWN', 503, undefined)).mockResolvedValueOnce({
      created: false,
      state: 'ACTIVE',
      runId: 'run-1',
      runRevision: 5,
      exposureId: 'exposure-1',
      commandId: '11111111-1111-4111-8111-111111111111',
      sourceId: 'feedback-source-1',
      sourceRevisionId: 'feedback-revision-1',
      evidenceId: 'feedback-evidence-1',
      evidenceSpanId: 'feedback-span-1',
      judgmentReference: {
        referenceId: 'reference-1',
        targetCognitionId: 'cognition-1',
        targetRevisionId: 'revision-1',
        targetNormativeText: 'Check maintenance history before choosing a dependency.',
        presentationPackId: 'pack-1',
        explicitness: 'REFERENTIAL',
      },
      judgmentAttribution: {
        signalId: 'signal-1',
        referenceId: 'reference-1',
        targetRevisionId: 'revision-1',
        presentationPackId: 'pack-1',
        explicitness: 'REFERENTIAL',
        kind: 'REPORTS_USEFUL',
      },
    });
    await renderInspector();
    await act(async () => button(container, 'Record feedback').click());
    const target = container.querySelector<HTMLSelectElement>('#run-feedback-target');
    const text = container.querySelector<HTMLTextAreaElement>('#run-feedback-text');
    if (target === null || text === null) throw new Error('Feedback form missing');
    expect(target.value).toBe('exposure-1');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(text, 'Keep this exact assessment.');
      text.dispatchEvent(new Event('input', { bubbles: true }));
    });

    await act(async () => button(container, 'Save to Sources and link to run').click());
    const feedbackAlert = container.querySelector('[role="alert"]');
    expect(feedbackAlert?.textContent).toContain('COMMAND_OUTCOME_UNKNOWN');
    expect(feedbackAlert?.closest('section')?.textContent).toContain('Submitting saves this feedback as a local Source');
    expect(button(container, 'Preview deletion').closest('section')?.querySelector('[role="alert"]')).toBeNull();
    expect(text.value).toBe('Keep this exact assessment.');
    await act(async () => button(container, 'Save to Sources and link to run').click());

    expect(mocks.recordFeedback).toHaveBeenCalledTimes(2);
    expect(mocks.recordFeedback.mock.calls[0]?.[1]).toEqual(mocks.recordFeedback.mock.calls[1]?.[1]);
    expect(mocks.recordFeedback.mock.calls[0]?.[1]).toMatchObject({ exposureId: 'exposure-1', text: 'Keep this exact assessment.' });
    expect(container.textContent).toContain('Saved as a local Source · feedback-source-1');
    expect(container.textContent).toContain('Explicit feedback linked to a judgment standard');
    expect(container.textContent).toContain('Check maintenance history before choosing a dependency.');
    await act(async () => button(container, 'View or correct judgment standard').click());
    expect(mocks.openInspector).toHaveBeenCalledWith({ kind: 'cognition', id: 'cognition-1' }, expect.any(HTMLButtonElement), '/hive');
    await act(async () => button(container, 'View or delete feedback Source').click());
    expect(mocks.openInspector).toHaveBeenCalledWith(
      { kind: 'source', id: 'feedback-source-1', evidenceSpanId: 'feedback-span-1' },
      expect.any(HTMLButtonElement),
      '/sources',
    );
    expect(container.textContent).toContain('Record feedback');
  });

  it('submits an explicit typed outcome across two chosen Runs without preselecting a positive label', async () => {
    mocks.listRuns.mockResolvedValueOnce({
      items: [detail.run, { ...detail.run, runId: 'run-2', createdAtMs: detail.run.createdAtMs - 1 }],
      nextCursor: null,
    });
    await renderInspector();
    await act(async () => button(container, 'Record feedback').click());
    const mode = container.querySelector<HTMLSelectElement>('#run-feedback-mode')!;
    await act(async () => {
      mode.value = 'TYPED';
      mode.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelector<HTMLSelectElement>('#run-feedback-helpfulness')?.value).toBe('');
    const second = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((input) =>
      input.parentElement?.textContent?.includes('run-2'),
    )!;
    await act(async () => second.click());
    const helpfulness = container.querySelector<HTMLSelectElement>('#run-feedback-helpfulness')!;
    await act(async () => {
      helpfulness.value = 'NOT_HELPFUL';
      helpfulness.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => button(container, 'Save to Sources and link to run').click());
    expect(mocks.recordFeedback).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({
        expectedFeedbackRevision: 0,
        feedback: expect.objectContaining({
          runIds: ['run-1', 'run-2'],
          primaryExposureId: 'exposure-1',
          contextHelpfulness: 'NOT_HELPFUL',
          taskOutcome: null,
          reasonCodes: [],
          reportedBy: 'USER',
        }),
      }),
    );
  });

  it('aborts an old fact page and never appends it after the Inspector switches Runs', async () => {
    let resolveFacts!: (value: Awaited<ReturnType<typeof mocks.listRunFacts>>) => void;
    mocks.inspectRun
      .mockResolvedValueOnce({ ...detail, nextFactCursor: 'older-facts' })
      .mockResolvedValueOnce({ ...detail, run: { ...detail.run, runId: 'run-2' }, facts: [], nextFactCursor: null });
    mocks.listRunFacts.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFacts = resolve;
      }),
    );
    await renderInspector();
    await act(async () => button(container, 'Load more fact references').click());
    const signal = mocks.listRunFacts.mock.calls[0]![2] as AbortSignal;

    await renderView('run-2', 'en', 'session-1:4:2', 'session-1');
    expect(signal.aborted).toBe(true);
    await act(async () =>
      resolveFacts({
        facts: [{ ...detail.facts[0]!, linkId: 'stale-link', cognitiveRevisionId: 'stale-revision' }],
        nextCursor: null,
      }),
    );

    expect(container.textContent).not.toContain('stale-revision');
    expect(container.textContent).toContain('No fact references are available yet.');
  });

  it('aborts an old fact page when the same Run detail refreshes', async () => {
    let resolveFacts!: (value: Awaited<ReturnType<typeof mocks.listRunFacts>>) => void;
    mocks.inspectRun
      .mockResolvedValueOnce({ ...detail, nextFactCursor: 'older-facts' })
      .mockResolvedValueOnce({ ...detail, run: { ...detail.run, revision: 5 }, nextFactCursor: null });
    mocks.listRunFacts.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFacts = resolve;
      }),
    );
    await renderInspector();
    await act(async () => button(container, 'Load more fact references').click());
    const signal = mocks.listRunFacts.mock.calls[0]![2] as AbortSignal;

    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(signal.aborted).toBe(true);
    await act(async () =>
      resolveFacts({
        facts: [{ ...detail.facts[0]!, linkId: 'stale-link', cognitiveRevisionId: 'stale-revision' }],
        nextCursor: null,
      }),
    );

    expect(container.textContent).not.toContain('stale-revision');
    expect(container.textContent).not.toContain('Load more fact references');
  });

  it('reuses one deletion command identity after a conflict and closes only after an idempotent retry succeeds', async () => {
    mocks.deleteRun
      .mockRejectedValueOnce(new ApiCommandError('AGENT_RUN_MUTATION_CONFLICT', 409, undefined))
      .mockResolvedValueOnce({ operationId: 'operation-1', runId: 'run-1', deletionGeneration: 3, status: 'COMPLETED' });
    const changed = vi.fn();
    window.addEventListener('sapilume:agent-runs-changed', changed);
    try {
      await renderInspector();
      await act(async () => button(container, 'Preview deletion').click());
      expect(mocks.previewDeletion).toHaveBeenCalledWith('run-1', 4);
      expect(container.textContent).toContain('Context attempts1');
      expect(container.textContent).toContain('Retained sources2');

      await act(async () => button(container, 'Delete run record').click());
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('AGENT_RUN_MUTATION_CONFLICT');
      expect(mocks.closeInspector).not.toHaveBeenCalled();

      await act(async () => button(container, 'Delete run record').click());
      expect(mocks.deleteRun).toHaveBeenCalledTimes(2);
      const firstInput = mocks.deleteRun.mock.calls[0]![1];
      const retryInput = mocks.deleteRun.mock.calls[1]![1];
      expect(firstInput).toEqual(retryInput);
      expect(firstInput).toEqual({
        commandId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
        expectedRunRevision: 4,
        expectedDeletionGeneration: 2,
      });
      expect(changed).toHaveBeenCalledTimes(1);
      expect(mocks.closeInspector).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('sapilume:agent-runs-changed', changed);
    }
  });

  it('keeps read and preview failures explicit and supports cancelling an empty-impact preview', async () => {
    mocks.inspectRun.mockRejectedValueOnce(new Error('unavailable'));
    await renderInspector();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('The request failed.');

    mocks.inspectRun.mockResolvedValueOnce({ ...detail, run: { ...detail.run, runId: 'run-2' }, exposures: [], facts: [] });
    await renderView('run-2', 'en', 'session-1:4:2', 'session-1');
    expect(container.textContent).toContain('No Context delivery');
    expect(container.textContent).toContain('No fact references are available yet.');

    mocks.previewDeletion.mockRejectedValueOnce(new ApiCommandError('AGENT_RUN_MUTATION_CONFLICT', 409, undefined));
    await act(async () => button(container, 'Preview deletion').click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('AGENT_RUN_MUTATION_CONFLICT');

    mocks.previewDeletion.mockResolvedValueOnce({
      runId: 'run-2',
      runRevision: 4,
      deletionGeneration: 2,
      deleteExposureCount: 0,
      deletePackCount: 0,
      deleteFactLinkCount: 0,
      retainedSourceCount: 0,
    });
    await act(async () => button(container, 'Preview deletion').click());
    await act(async () => button(container, 'Cancel').click());
    expect(container.textContent).not.toContain('Delete this Run record?');
    expect(mocks.deleteRun).not.toHaveBeenCalled();
  });
});
