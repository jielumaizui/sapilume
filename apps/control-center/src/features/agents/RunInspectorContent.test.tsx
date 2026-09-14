// @vitest-environment happy-dom

import type { AgentRunDetailResponse } from '@sapilume/core/control-center/agent-runtime-contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiCommandError } from '../../api/transport';
import { RunInspectorContent } from './RunInspectorContent';

const mocks = vi.hoisted(() => ({
  closeInspector: vi.fn(),
  deleteRun: vi.fn(),
  inspectRun: vi.fn(),
  listRunFacts: vi.fn(),
  previewDeletion: vi.fn(),
  recordFeedback: vi.fn(),
}));

vi.mock('../../api/agent-runtime-client', () => ({
  agentRuntimeClient: {
    deleteRun: mocks.deleteRun,
    inspectRun: mocks.inspectRun,
    listRunFacts: mocks.listRunFacts,
    previewDeletion: mocks.previewDeletion,
    recordFeedback: mocks.recordFeedback,
  },
}));
vi.mock('../../inspector/InspectorProvider', () => ({ useInspector: () => ({ closeInspector: mocks.closeInspector }) }));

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
};

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const match = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === label);
  if (match === undefined) throw new Error(`Missing button: ${label}`);
  return match;
}

describe('RunInspectorContent', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    mocks.inspectRun.mockResolvedValue(detail);
    mocks.listRunFacts.mockResolvedValue({ facts: [], nextCursor: null });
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
      runRevision: 5,
      exposureId: 'exposure-1',
      commandId: '11111111-1111-4111-8111-111111111111',
      sourceId: 'feedback-source-1',
      sourceRevisionId: 'feedback-revision-1',
      evidenceId: 'feedback-evidence-1',
      evidenceSpanId: 'feedback-span-1',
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

  const renderInspector = async () => {
    await act(async () => root.render(<RunInspectorContent runId="run-1" locale="en" />));
  };

  it('shows exact historical references and the handoff caveat without claiming external use', async () => {
    await renderInspector();
    expect(mocks.inspectRun).toHaveBeenCalledWith('run-1', expect.any(AbortSignal));
    expect(container.textContent).toContain('PREPARED · REPORTED · Connector reported handoff; Agent use was not observed');
    expect(container.textContent).toContain('CONTEXT_COGNITIONrevision-1');
    expect(container.textContent).toContain('Sources and cognition remain by default.');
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
          handoff: 'NOT_ATTEMPTED',
        },
        {
          ...detail.exposures[0]!,
          exposureId: 'exposure-3',
          attemptNo: 3,
          requestKind: 'EXPLICIT_REFRESH',
          outcome: 'EMPTY',
          contextPackIdentity: 'pack-3',
          handoff: 'NOT_ATTEMPTED',
        },
      ],
    });

    await renderInspector();

    const text = container.textContent ?? '';
    expect(text.indexOf('#1 · INITIAL')).toBeLessThan(text.indexOf('#2 · EXPLICIT_REFRESH'));
    expect(text.indexOf('#2 · EXPLICIT_REFRESH')).toBeLessThan(text.indexOf('#3 · EXPLICIT_REFRESH'));
    expect(text).toContain('TIMEOUT · NOT_ATTEMPTED');
    expect(text).toContain('EMPTY · NOT_ATTEMPTED');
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
    expect(container.textContent).toContain('Record feedback');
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

    await act(async () => root.render(<RunInspectorContent runId="run-2" locale="en" />));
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

    mocks.inspectRun.mockResolvedValueOnce({ ...detail, exposures: [], facts: [] });
    await act(async () => root.render(<RunInspectorContent runId="run-2" locale="en" />));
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
