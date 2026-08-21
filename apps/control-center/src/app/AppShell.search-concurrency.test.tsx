// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GlobalSearchResponse } from '@sapilume/core/control-center/discovery-contract';
import { discoveryClient } from '../api/discovery-client';
import { AppShell } from './AppShell';

vi.mock('../session/SessionProvider', () => ({
  useSession: () => ({
    session: {
      userControl: { locale: 'en' },
      needsAttention: { issues: [], totalCount: 0, nextCursor: null },
    },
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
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
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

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
