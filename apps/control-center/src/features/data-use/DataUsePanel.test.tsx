// @vitest-environment happy-dom

import type { DataUseGrantView, DataUseOverview } from '@sapilume/core/control-center/data-lifecycle-contract';
import type { AgentRunsResponse } from '@sapilume/core/control-center/agent-runtime-contract';
import { exactDataUseScope } from '@sapilume/core/data-lifecycle-contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataLifecycleClient } from '../../api/data-lifecycle-client';
import { agentRuntimeClient } from '../../api/agent-runtime-client';
import { directoryBindingsClient } from '../../api/directory-bindings-client';
import { sessionFixture } from '../../test-support/session-fixture';
import { DataUseGrantHistory, DataUsePanel } from './DataUsePanel';

vi.mock('../../session/SessionProvider', () => ({
  useSession: () => ({
    session: sessionFixture(),
    refresh: async () => undefined,
    replaceDataUses: () => undefined,
  }),
}));

const dataUses: DataUseOverview[] = [{ useKind: 'NEW_CONVERSATION_CAPTURE', generation: 1, grants: [] }];

function historyGrant(index: number): DataUseGrantView {
  return {
    permissionId: `revoked-${String(index).padStart(2, '0')}`,
    useKind: 'NEW_CONVERSATION_CAPTURE',
    scope: exactDataUseScope({ operation: `history-${String(index).padStart(2, '0')}` }),
    state: 'revoked',
    generation: index + 1,
    retentionPolicy: 'KEEP_UNTIL_USER_DELETES',
    createdAtMs: index,
    updatedAtMs: index + 1,
  };
}

const openRun: AgentRunsResponse['items'][number] = {
  runId: 'run-1',
  agentRegistrationId: 'agent-1',
  revision: 1,
  fidelity: 'TURN_BOUNDED',
  initialContextEligible: true,
  observability: 'OBSERVABLE',
  state: 'OPEN',
  closeReason: null,
  runStopResult: null,
  dismissedReasons: [],
  feedbackCount: 0,
  createdAtMs: 1,
  lastObservedAtMs: 1,
  closedAtMs: null,
  latestContext: null,
};

describe('DataUseGrantHistory', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    try {
      await act(async () => root.unmount());
    } finally {
      container.remove();
      vi.restoreAllMocks();
    }
  });

  it('cancels pending directory and run reads when the panel unmounts', async () => {
    let resolveBindings!: (value: Awaited<ReturnType<typeof directoryBindingsClient.activeDirectoryBindings>>) => void;
    let rejectRuns!: (reason: unknown) => void;
    const bindings = vi.spyOn(directoryBindingsClient, 'activeDirectoryBindings').mockReturnValue(
      new Promise((done) => {
        resolveBindings = done;
      }),
    );
    const pendingRuns = new Promise<Awaited<ReturnType<typeof agentRuntimeClient.listRuns>>>((_done, fail) => {
      rejectRuns = fail;
    });
    const settledRuns = pendingRuns.catch(() => undefined);
    const runs = vi.spyOn(agentRuntimeClient, 'listRuns').mockReturnValue(pendingRuns);
    try {
      await act(async () => root.render(<DataUsePanel dataUses={dataUses} locale="en" />));
      const signal = bindings.mock.calls[0]![0]!;
      expect(signal.aborted).toBe(false);
      expect(runs.mock.calls[0]![0]).toEqual({ state: 'OPEN', limit: 100 });
      expect(runs.mock.calls[0]![1]).toBe(signal);
      await act(async () => root.render(null));
      expect(signal.aborted).toBe(true);
      await act(async () => {
        resolveBindings([]);
        rejectRuns(new Error('late read failure'));
      });
      expect(container.textContent).toBe('');
    } finally {
      await act(async () => {
        resolveBindings([]);
        rejectRuns(new Error('late read failure'));
        await settledRuns;
      });
    }
  });

  it('aborts a pending history page on unmount and ignores its late result', async () => {
    let resolve!: (value: Awaited<ReturnType<typeof dataLifecycleClient.dataUseGrantHistory>>) => void;
    const history = vi.spyOn(dataLifecycleClient, 'dataUseGrantHistory').mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    try {
      await act(async () => root.render(<DataUseGrantHistory dataUses={dataUses} locale="en" agents={[]} bindingRootPaths={new Map()} />));
      await act(async () => {
        container.querySelector('button')!.click();
      });
      const signal = history.mock.calls[0]![1]!;
      expect(signal.aborted).toBe(false);
      await act(async () => root.render(null));
      expect(signal.aborted).toBe(true);
      await act(async () => {
        resolve({ grants: [historyGrant(99)], nextCursor: null });
      });
      expect(container.textContent).not.toContain('history-99');
    } finally {
      await act(async () => {
        resolve({ grants: [historyGrant(99)], nextCursor: null });
      });
    }
  });

  it('replaces a synchronously superseded history read without adopting its late page', async () => {
    let resolveOld!: (value: Awaited<ReturnType<typeof dataLifecycleClient.dataUseGrantHistory>>) => void;
    const history = vi
      .spyOn(dataLifecycleClient, 'dataUseGrantHistory')
      .mockReturnValueOnce(
        new Promise((done) => {
          resolveOld = done;
        }),
      )
      .mockResolvedValueOnce({ grants: [historyGrant(20)], nextCursor: null });
    try {
      await act(async () => root.render(<DataUseGrantHistory dataUses={dataUses} locale="en" agents={[]} bindingRootPaths={new Map()} />));
      await act(async () => {
        const button = container.querySelector('button')!;
        button.click();
        button.click();
      });
      expect(history).toHaveBeenCalledTimes(2);
      expect(history.mock.calls[0]![1]!.aborted).toBe(true);
      expect(container.textContent).toContain('history-20');
      await act(async () => {
        resolveOld({ grants: [historyGrant(99)], nextCursor: null });
      });
      expect(container.textContent).toContain('history-20');
      expect(container.textContent).not.toContain('history-99');
    } finally {
      await act(async () => {
        resolveOld({ grants: [historyGrant(99)], nextCursor: null });
      });
    }
  });

  it('replaces one bounded history page instead of accumulating revoked rows in the DOM', async () => {
    const firstPage = Array.from({ length: 20 }, (_, index) => historyGrant(index));
    const secondPage = Array.from({ length: 20 }, (_, index) => historyGrant(index + 20));
    vi.spyOn(dataLifecycleClient, 'dataUseGrantHistory').mockImplementation(async (cursor) =>
      cursor === undefined ? { grants: firstPage, nextCursor: 'page-2' } : { grants: secondPage, nextCursor: null },
    );
    await act(async () => root.render(<DataUseGrantHistory dataUses={dataUses} locale="en" agents={[]} bindingRootPaths={new Map()} />));

    const show = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Show revocation history')!;
    await act(async () => show.click());
    expect(container.querySelectorAll('li')).toHaveLength(20);
    expect(container.textContent).toContain('history-00');

    const next = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Next page')!;
    await act(async () => next.click());
    expect(container.querySelectorAll('li')).toHaveLength(20);
    expect(container.textContent).not.toContain('history-00');
    expect(container.textContent).toContain('history-20');
  });

  it('requests an honest native stop and keeps the Run open when the connector cannot interrupt it', async () => {
    vi.spyOn(directoryBindingsClient, 'activeDirectoryBindings').mockResolvedValue([]);
    vi.spyOn(agentRuntimeClient, 'listRuns').mockResolvedValue({ items: [openRun], nextCursor: null });
    const stop = vi.spyOn(agentRuntimeClient, 'stopRun').mockResolvedValue({
      runId: openRun.runId,
      outcome: 'UNSUPPORTED_BY_CONNECTOR',
      detail: "This Agent connector observes run boundaries but cannot interrupt active work. Stop it in the Agent's native surface.",
    });

    await act(async () => root.render(<DataUsePanel dataUses={dataUses} locale="en" />));
    const button = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Request stop');
    expect(button).toBeDefined();
    await act(async () => button!.click());

    expect(stop).toHaveBeenCalledWith(openRun.runId);
    expect(container.textContent).toContain("cannot interrupt active work. Stop it in the Agent's native surface.");
    expect(container.textContent).toContain(openRun.runId);
  });

  it('renders the durable server-owned stop result after a fresh read', async () => {
    vi.spyOn(directoryBindingsClient, 'activeDirectoryBindings').mockResolvedValue([]);
    vi.spyOn(agentRuntimeClient, 'listRuns').mockResolvedValue({
      items: [{ ...openRun, revision: 2, runStopResult: 'UNSUPPORTED_BY_CONNECTOR' }],
      nextCursor: null,
    });

    await act(async () => root.render(<DataUsePanel dataUses={dataUses} locale="en" />));

    expect(container.textContent).toContain("cannot interrupt active work. Stop it in the Agent's native surface.");
  });

  it('shows feedback capture as per-submission authorization without a global grant control', async () => {
    vi.spyOn(directoryBindingsClient, 'activeDirectoryBindings').mockResolvedValue([]);
    vi.spyOn(agentRuntimeClient, 'listRuns').mockResolvedValue({ items: [], nextCursor: null });
    await act(async () => root.render(<DataUsePanel dataUses={[{ useKind: 'USER_COMMAND_CAPTURE', generation: 0, grants: [] }]} locale="en" />));

    expect(container.textContent).toContain('User feedback capture');
    expect(container.textContent).toContain('This use has no global switch. Each submission is authorized separately');
    expect([...container.querySelectorAll('button')].some((candidate) => candidate.textContent === 'Turn on')).toBe(false);
    expect([...container.querySelectorAll('button')].some((candidate) => candidate.textContent === 'Enable everywhere')).toBe(false);
  });
});
