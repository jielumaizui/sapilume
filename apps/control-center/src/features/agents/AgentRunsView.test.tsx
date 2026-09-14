// @vitest-environment happy-dom

import type { AgentRunsResponse } from '@sapilume/core/control-center/agent-runtime-contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentRunsView } from './AgentRunsView';

const mocks = vi.hoisted(() => ({ listRuns: vi.fn(), openInspector: vi.fn() }));

vi.mock('../../api/agent-runtime-client', () => ({ agentRuntimeClient: { listRuns: mocks.listRuns } }));
vi.mock('../../inspector/InspectorProvider', () => ({ useInspector: () => ({ openInspector: mocks.openInspector }) }));

const page: AgentRunsResponse = {
  items: [
    {
      runId: 'run-1',
      agentRegistrationId: 'registration-codex',
      revision: 2,
      fidelity: 'TURN_BOUNDED',
      initialContextEligible: true,
      observability: 'UNOBSERVABLE',
      state: 'OPEN',
      closeReason: null,
      runStopResult: null,
      dismissedReasons: [],
      feedbackCount: 2,
      createdAtMs: 1_700_000_000_000,
      lastObservedAtMs: 1_700_000_000_100,
      closedAtMs: null,
      latestContext: {
        exposureId: 'exposure-1',
        status: 'SETTLED',
        outcome: 'EMPTY',
        handoff: 'NOT_ATTEMPTED',
      },
    },
  ],
  nextCursor: 'older-page',
};

describe('AgentRunsView', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    mocks.listRuns.mockResolvedValue(page);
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

  it('renders bounded Run truth, filters through server queries, and opens the canonical inspector identity', async () => {
    await act(async () => root.render(<AgentRunsView locale="en" authorityRevision="session-1:4:2" agents={[{ id: 'registration-codex', name: 'Codex' }]} />));

    expect(mocks.listRuns).toHaveBeenLastCalledWith({ limit: 50 }, expect.any(AbortSignal));
    expect(container.textContent).toContain('Codex');
    expect(container.textContent).toContain('Open');
    expect(container.textContent).toContain('Unobservable');
    expect(container.textContent).toContain('Context empty');
    expect(container.textContent).toContain('2 feedback notes');
    expect(container.textContent).toContain('Load earlier runs');

    const runButton = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent?.includes('Codex'));
    if (runButton === undefined) throw new Error('Run row button missing');
    runButton.click();
    expect(mocks.openInspector).toHaveBeenCalledWith({ kind: 'agent-run', id: 'run-1' }, runButton);

    const filters = container.querySelectorAll('select');
    await act(async () => {
      filters[0]!.value = 'registration-codex';
      filters[0]!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(mocks.listRuns).toHaveBeenLastCalledWith({ agentRegistrationId: 'registration-codex', limit: 50 }, expect.any(AbortSignal));

    await act(async () => {
      filters[1]!.value = 'ENDED';
      filters[1]!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(mocks.listRuns).toHaveBeenLastCalledWith({ agentRegistrationId: 'registration-codex', state: 'ENDED', limit: 50 }, expect.any(AbortSignal));
  });

  it('uses the server cursor to page through older Runs and return to the newer page', async () => {
    mocks.listRuns.mockResolvedValueOnce(page).mockResolvedValueOnce({
      items: [{ ...page.items[0]!, runId: 'run-2', agentRegistrationId: 'registration-two', createdAtMs: page.items[0]!.createdAtMs - 1 }],
      nextCursor: null,
    });
    await act(async () => root.render(<AgentRunsView locale="en" authorityRevision="session-1:4:2" agents={[{ id: 'registration-codex', name: 'Codex' }]} />));

    const loadMore = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Load earlier runs');
    if (loadMore === undefined) throw new Error('Load earlier runs button missing');
    await act(async () => loadMore.click());

    expect(mocks.listRuns).toHaveBeenLastCalledWith({ cursor: 'older-page', limit: 50 }, expect.any(AbortSignal));
    expect(container.querySelectorAll('li')).toHaveLength(1);
    expect(container.textContent).toContain('registration-two');
    expect(container.textContent).toContain('Back to newer runs');
    expect(container.textContent).not.toContain('Load earlier runs');

    mocks.listRuns.mockResolvedValueOnce(page);
    await act(async () => {
      const newer = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Back to newer runs');
      if (newer === undefined) throw new Error('Back to newer runs button missing');
      newer.click();
    });
    expect(mocks.listRuns).toHaveBeenLastCalledWith({ limit: 50 }, expect.any(AbortSignal));
    expect(container.textContent).toContain('Codex');
    expect(container.textContent).not.toContain('registration-two');
  });

  it('keeps every server page bounded while allowing the third page to remain reachable', async () => {
    const runs = Array.from({ length: 120 }, (_, index) => ({
      ...page.items[0]!,
      runId: `run-${index}`,
      createdAtMs: page.items[0]!.createdAtMs - index,
    }));
    mocks.listRuns
      .mockResolvedValueOnce({ items: runs.slice(0, 50), nextCursor: 'page-2' })
      .mockResolvedValueOnce({ items: runs.slice(50, 100), nextCursor: 'page-3' })
      .mockResolvedValueOnce({
        items: runs.slice(100).map((run) => ({ ...run, agentRegistrationId: 'registration-page-3' })),
        nextCursor: null,
      });
    await act(async () => root.render(<AgentRunsView locale="en" authorityRevision="session-1:4:2" agents={[]} />));

    await act(async () => {
      const loadMore = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Load earlier runs');
      if (loadMore === undefined) throw new Error('Load earlier runs button missing');
      loadMore.click();
    });

    expect(container.querySelectorAll('li')).toHaveLength(50);
    expect(container.textContent).toContain('Load earlier runs');
    await act(async () => {
      const loadMore = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Load earlier runs');
      if (loadMore === undefined) throw new Error('third page button missing');
      loadMore.click();
    });
    expect(mocks.listRuns).toHaveBeenLastCalledWith({ cursor: 'page-3', limit: 50 }, expect.any(AbortSignal));
    expect(container.querySelectorAll('li')).toHaveLength(20);
    expect(container.textContent).toContain('registration-page-3');
    expect(container.textContent).toContain('Back to newer runs');
  });

  it('refreshes on focus and preserves an explicit read failure instead of rendering an empty archive', async () => {
    mocks.listRuns.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(page);
    await act(async () => root.render(<AgentRunsView locale="en" authorityRevision="session-1:4:2" agents={[]} />));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('The request failed.');
    expect(container.textContent).not.toContain('New turns will appear here');

    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(mocks.listRuns).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Open');
  });

  it('renders an honest empty archive and preserves an unknown registration identity', async () => {
    mocks.listRuns.mockResolvedValueOnce({ items: [], nextCursor: null });
    await act(async () => root.render(<AgentRunsView locale="en" authorityRevision="session-1:4:2" agents={[]} />));
    expect(container.textContent).toContain('New turns will appear here');

    mocks.listRuns.mockResolvedValueOnce({
      items: [{ ...page.items[0]!, agentRegistrationId: 'registration-unknown', latestContext: null }],
      nextCursor: null,
    });
    const refresh = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Refresh');
    if (refresh === undefined) throw new Error('Refresh button missing');
    await act(async () => refresh.click());
    expect(mocks.listRuns).toHaveBeenLastCalledWith({ limit: 50 }, expect.any(AbortSignal));
    expect(container.textContent).toContain('registration-unknown');
    expect(container.textContent).toContain('No Context delivery');
  });

  it('logically invalidates an old archive snapshot before an authority refresh settles', async () => {
    let resolve!: (value: AgentRunsResponse) => void;
    mocks.listRuns.mockResolvedValueOnce(page).mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    await act(async () => root.render(<AgentRunsView locale="en" authorityRevision="session-1:4:2" agents={[]} />));
    expect(container.textContent).toContain('registration-codex');

    await act(async () => root.render(<AgentRunsView locale="en" authorityRevision="session-1:5:2" agents={[]} />));
    expect(container.textContent).not.toContain('registration-codex');
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();

    await act(async () => resolve({ items: [], nextCursor: null }));
    expect(container.textContent).toContain('New turns will appear here');
  });

  it('clears pagination identity before a filter reset can be interrupted by focus', async () => {
    let resolveReset!: (value: AgentRunsResponse) => void;
    mocks.listRuns
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce({ items: page.items, nextCursor: null })
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveReset = resolve;
        }),
      )
      .mockResolvedValueOnce({ items: [], nextCursor: null });
    await act(async () => root.render(<AgentRunsView locale="en" authorityRevision="session-1:4:2" agents={[]} />));
    await act(async () => {
      const older = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Load earlier runs');
      if (older === undefined) throw new Error('Load earlier runs button missing');
      older.click();
    });

    const filter = container.querySelectorAll('select')[1]!;
    await act(async () => {
      filter.value = 'ENDED';
      filter.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => window.dispatchEvent(new Event('focus')));

    const lastCall = mocks.listRuns.mock.calls.at(-1)?.[0];
    expect(lastCall).toEqual({ state: 'ENDED', limit: 50 });
    expect(lastCall).not.toHaveProperty('cursor');
    await act(async () => resolveReset({ items: [], nextCursor: null }));
  });
});
