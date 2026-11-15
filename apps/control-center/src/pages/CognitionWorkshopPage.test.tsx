// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkshopResponse } from '@sapilume/core/control-center/workshop-contract';
import { cacheProtection } from '../display-cache/read-model-cache';
import { sessionFixture } from '../test-support/session-fixture';
import CognitionWorkshopPage from './CognitionWorkshopPage';

const mocks = vi.hoisted(() => ({ cognitionOperations: vi.fn(), readCachedResponse: vi.fn(), openInspector: vi.fn() }));
let currentSession = sessionFixture();
vi.mock('../session/SessionProvider', () => ({ useSession: () => ({ session: currentSession }) }));
vi.mock('../inspector/InspectorProvider', () => ({ useInspector: () => ({ openInspector: mocks.openInspector }) }));
vi.mock('../api/workshop-client', () => ({ workshopClient: { cognitionOperations: mocks.cognitionOperations } }));
vi.mock('../display-cache/read-model-cache', async (original) => ({
  ...(await original<typeof import('../display-cache/read-model-cache')>()),
  readCachedResponse: mocks.readCachedResponse,
  cacheResponse: async () => undefined,
}));
vi.mock('../features/cognition-workshop/ProblemAnalysisPanel', () => ({ ProblemAnalysisPanel: () => null }));
vi.mock('../features/cognition-workshop/WorkshopQualityPanel', () => ({ WorkshopQualityPanel: () => null }));
vi.mock('../features/cognition-workshop/JudgmentStandardEditor', () => ({ JudgmentStandardEditor: () => null }));
vi.mock('../features/cognition-workshop/JudgmentStandardProposalExtractor', () => ({ JudgmentStandardProposalExtractor: () => null }));
vi.mock('../features/cognition-workshop/JudgmentReviewPanel', () => ({ JudgmentReviewPanel: () => null }));

function page(index: number, nextCursor: string | null): WorkshopResponse {
  return {
    rows: [
      {
        operationId: `operation-${index}`,
        state: 'completed',
        finalResult: null,
        detailCode: null,
        resultRevisionId: null,
        createdAtMs: index,
        updatedAtMs: index,
      },
    ],
    nextCursor,
    totalCount: 3,
    readModel: currentSession.readModels.workshop,
  };
}

describe('Workshop continuous pagination ownership', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    currentSession = sessionFixture();
    mocks.readCachedResponse.mockReset().mockImplementation(async () => ({ protection: cacheProtection(currentSession, 'workshop'), value: null }));
    mocks.cognitionOperations.mockReset();
    mocks.openInspector.mockReset();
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
    }
  });
  const renderPage = () =>
    root.render(<CognitionWorkshopPage eyebrow="Workshop" title="Workshop" displayTitle="Workshop" gardenPath="/" dataPrivacyPath="/data-privacy" />);
  const requestEnd = () => container.querySelector('[role="list"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));

  it.each(['unmount', 'filter', 'session'] as const)('does not request another page after %s cancels a pending End read', async (change) => {
    let resolve!: (response: WorkshopResponse) => void;
    const pending = new Promise<WorkshopResponse>((done) => {
      resolve = done;
    });
    mocks.cognitionOperations.mockImplementation((input: { cursor?: string; states?: string }) => {
      if (input.cursor === 'second') return pending;
      if (input.cursor !== undefined) throw new Error('obsolete pagination continued');
      return Promise.resolve(page(1, 'second'));
    });
    try {
      await act(async () => {
        renderPage();
      });
      await act(async () => {
        requestEnd();
      });
      const signal = mocks.cognitionOperations.mock.calls.find(([input]) => input.cursor === 'second')![1] as AbortSignal;
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal.aborted).toBe(false);
      await act(async () => {
        if (change === 'unmount') root.render(null);
        else if (change === 'session') {
          currentSession = { ...currentSession, sessionId: 'next-session' };
          renderPage();
        } else {
          const filter = container.querySelector('select')!;
          filter.value = 'completed';
          filter.dispatchEvent(new Event('change', { bubbles: true }));
        }
      });
      expect(signal.aborted).toBe(true);
      await act(async () => {
        resolve(page(2, 'third'));
      });
      expect(mocks.cognitionOperations.mock.calls.filter(([input]) => input.cursor !== undefined)).toHaveLength(1);
      expect(container.querySelectorAll('[role="listitem"]').length).toBeLessThanOrEqual(1);
    } finally {
      await act(async () => {
        resolve(page(2, 'third'));
        await pending;
      });
    }
  });

  it('retains newly protected Workshop rows across repeated confirmation while Provider stays old', async () => {
    vi.useFakeTimers();
    const first = page(1, null);
    const next = {
      ...first,
      readModel: {
        ...first.readModel,
        permissionGeneration: currentSession.readModels.workshop.permissionGeneration + 1,
        readiness: 'UPDATING' as const,
        backlogCount: 1,
      },
    };
    let release!: (value: typeof first) => void;
    const pending = new Promise<typeof first>((resolve) => {
      release = resolve;
    });
    mocks.cognitionOperations.mockResolvedValueOnce(next).mockReturnValue(pending);
    mocks.readCachedResponse.mockResolvedValue({
      protection: { ...cacheProtection(currentSession, 'workshop'), permissionGeneration: currentSession.readModels.workshop.permissionGeneration + 1 },
      value: null,
    });
    try {
      await act(async () => renderPage());
      expect(container.querySelectorAll('[role="listitem"]')).toHaveLength(1);
      await act(async () => vi.advanceTimersByTime(250));
      expect(mocks.cognitionOperations).toHaveBeenCalledTimes(2);
      expect(container.querySelectorAll('[role="listitem"]')).toHaveLength(1);
    } finally {
      await act(async () => release({ ...next, readModel: { ...next.readModel, readiness: 'CURRENT', backlogCount: 0 } }));
      vi.useRealTimers();
    }
  });

  it.each(['permissionGeneration', 'deletionGeneration', 'schemaVersion', 'identity', 'unconfirmed'] as const)(
    'clears old rows on a fresh %s confirmation while Provider is unchanged',
    async (change) => {
      vi.useFakeTimers();
      const first = page(1, null);
      const updating = { ...first, readModel: { ...first.readModel, readiness: 'UPDATING' as const, backlogCount: 1 } };
      let release!: (value: typeof first) => void;
      const pending = new Promise<typeof first>((resolve) => {
        release = resolve;
      });
      mocks.cognitionOperations.mockResolvedValueOnce(updating).mockReturnValue(pending);
      try {
        await act(async () => renderPage());
        expect(container.querySelectorAll('[role="listitem"]')).toHaveLength(1);
        if (change === 'unconfirmed') mocks.readCachedResponse.mockRejectedValueOnce(new Error('SESSION_UNCONFIRMED'));
        else
          mocks.readCachedResponse.mockResolvedValueOnce({
            protection: {
              ...cacheProtection(currentSession, 'workshop'),
              ...(change === 'identity' ? { sessionId: 'replaced-session' } : { [change]: currentSession.readModels.workshop[change] + 1 }),
            },
            value: null,
          });
        await act(async () => vi.advanceTimersByTime(250));
        expect(container.querySelectorAll('[role="listitem"]')).toHaveLength(0);
        expect(mocks.cognitionOperations).toHaveBeenCalledTimes(change === 'identity' || change === 'unconfirmed' ? 1 : 2);
      } finally {
        await act(async () => release({ ...first, rows: [], totalCount: 0 }));
        vi.useRealTimers();
      }
    },
  );

  it('loads the final End item and retains the operation identity used to open it', async () => {
    mocks.cognitionOperations.mockImplementation((input: { cursor?: string }) =>
      Promise.resolve(input.cursor === 'second' ? page(2, 'third') : input.cursor === 'third' ? page(3, null) : page(1, 'second')),
    );
    await act(async () => {
      renderPage();
    });
    await act(async () => {
      requestEnd();
    });
    expect(container.querySelectorAll('[role="listitem"]')).toHaveLength(3);
    await act(async () => {
      container.querySelectorAll<HTMLButtonElement>('[role="listitem"] button')[2]!.click();
    });
    expect(mocks.openInspector).toHaveBeenCalledWith({ kind: 'cognition-operation', id: 'operation-3' }, expect.any(HTMLElement));
  });

  it('stops a repeated cursor and allows a fresh filter read afterward', async () => {
    mocks.cognitionOperations.mockImplementation((input: { cursor?: string }) =>
      Promise.resolve(input.cursor === undefined ? page(1, 'second') : page(2, 'second')),
    );
    await act(async () => {
      renderPage();
    });
    await act(async () => {
      requestEnd();
    });
    expect(mocks.cognitionOperations.mock.calls.filter(([input]) => input.cursor !== undefined)).toHaveLength(1);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    mocks.cognitionOperations.mockResolvedValue(page(1, null));
    await act(async () => {
      const filter = container.querySelector('select')!;
      filter.value = 'completed';
      filter.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelectorAll('[role="listitem"]')).toHaveLength(1);
  });
});
