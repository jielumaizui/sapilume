// @vitest-environment happy-dom

import { act, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GlobalSearchResponse } from '@sapilume/core/control-center/discovery-contract';
import { discoveryClient } from '../api/discovery-client';
import { AppShell } from './AppShell';
import { sessionFixture } from '../test-support/session-fixture';

let currentSession = sessionFixture();

vi.mock('../session/SessionProvider', () => ({
  useSession: () => ({
    session: currentSession,
    replaceUserControl: () => undefined,
  }),
}));

vi.mock('../preferences/UiPreferencesProvider', () => ({
  useUiPreferences: () => ({ resolvedTheme: 'dawn', setThemePreference: () => undefined }),
}));

const READ_MODEL_META = {
  schemaVersion: 1 as const,
  ownerWatermark: 1,
  latestWrittenOwnerWatermark: 1,
  displayCacheGeneration: 1,
  permissionGeneration: 1,
  deletionGeneration: 0,
  readiness: 'CURRENT' as const,
  backlogCount: 0,
  lastErrorCode: null,
};

function response(query: string, title: string): GlobalSearchResponse {
  return {
    query,
    groups: {
      cognitions: [{ id: `cognition-${query}`, title, detail: 'UserDirective', occurredAtMs: 1, evidenceSpans: [] }],
      sources: [],
      workshopArtifacts: [],
    },
    projections: {
      cognitions: 'CURRENT',
      sources: READ_MODEL_META,
      workshop: READ_MODEL_META,
    },
    cognitionRetrieval: { state: 'UNAVAILABLE', trace: null },
    evidenceAnswer: { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'NO_EVIDENCE' },
  };
}

const releasePending: Array<() => Promise<unknown>> = [];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((complete, fail) => {
    resolve = complete;
    reject = fail;
  });
  const settled = promise.catch(() => undefined);
  releasePending.push(() => {
    reject(new Error('search fixture disposed'));
    return settled;
  });
  return { promise, resolve };
}

function enterSearchQuery(input: HTMLInputElement, query: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, query);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('AppShell global search concurrency', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    currentSession = sessionFixture();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    const failures: unknown[] = [];
    try {
      await act(async () => root.unmount());
    } catch (error) {
      failures.push(error);
    }
    try {
      await act(async () => {
        await Promise.all(releasePending.splice(0).map((release) => release()));
      });
    } catch (error) {
      failures.push(error);
    } finally {
      container.remove();
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
    if (failures.length > 0) throw new AggregateError(failures, 'search fixture cleanup failed');
  });

  it.each(['session', 'sources', 'workshop', 'hive'] as const)(
    'hides search content at commit when %s changes and preserves same-revision refreshes',
    async (changed) => {
      const pending = deferred<GlobalSearchResponse>();
      const search = vi.spyOn(discoveryClient, 'search').mockResolvedValueOnce(response('private', 'Old private result')).mockReturnValueOnce(pending.promise);
      const commitText: string[] = [];
      function ObserveCommit({ changed }: { changed: boolean }) {
        useLayoutEffect(() => {
          if (changed) commitText.push(container.textContent ?? '');
        }, [changed]);
        return null;
      }
      const render = (changed: boolean) =>
        root.render(
          <MemoryRouter>
            <Routes>
              <Route path="/" element={<AppShell />}>
                <Route index element={<p>Garden</p>} />
              </Route>
            </Routes>
            <ObserveCommit changed={changed} />
          </MemoryRouter>,
        );
      await act(async () => {
        render(false);
      });
      const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
      await act(async () => {
        enterSearchQuery(input, 'private');
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      expect(container.textContent).toContain('Old private result');
      currentSession = { ...currentSession, csrfToken: 'rotated' };
      await act(async () => {
        render(false);
      });
      expect(container.textContent).toContain('Old private result');
      expect(search).toHaveBeenCalledTimes(1);
      currentSession =
        changed === 'session'
          ? { ...currentSession, sessionId: 'next-session' }
          : {
              ...currentSession,
              readModels: {
                ...currentSession.readModels,
                [changed]: {
                  ...currentSession.readModels[changed],
                  deletionGeneration: currentSession.readModels[changed].deletionGeneration + 1,
                },
              },
            };
      await act(async () => {
        render(true);
      });
      expect(commitText).toHaveLength(1);
      expect(commitText[0]).not.toContain('Old private result');
      expect(input.value).toBe('private');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      expect(search).toHaveBeenCalledTimes(2);
      expect(container.textContent).not.toContain('Old private result');
      await act(async () => {
        pending.resolve(response('private', 'Current result'));
      });
      expect(container.textContent).toContain('Current result');
    },
  );

  it('keeps the newest snapshot when an aborted older request resolves last', async () => {
    const oldRequest = deferred<GlobalSearchResponse>();
    const newRequest = deferred<GlobalSearchResponse>();
    vi.spyOn(discoveryClient, 'search').mockImplementation((query) => (query === 'old' ? oldRequest.promise : newRequest.promise));
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<AppShell />}>
              <Route index element={<p>Garden</p>} />
            </Route>
          </Routes>
        </MemoryRouter>,
      ),
    );
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;

    await act(async () => {
      enterSearchQuery(input, 'old');
      await vi.advanceTimersByTimeAsync(180);
    });
    await act(async () => {
      enterSearchQuery(input, 'new');
      await vi.advanceTimersByTimeAsync(180);
    });
    await act(async () => newRequest.resolve(response('new', 'Newest result')));
    expect(container.textContent).toContain('Newest result');

    await act(async () => oldRequest.resolve(response('old', 'Stale result')));
    expect(container.textContent).toContain('Newest result');
    expect(container.textContent).not.toContain('Stale result');
  });
});
