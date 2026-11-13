// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { systemClient } from '../api/system-client';
import { ApiCommandError } from '../api/transport';
import { reconcileSessionCache } from '../display-cache/read-model-cache';
import { sessionFixture } from '../test-support/session-fixture';
import { SessionProvider, useSession } from './SessionProvider';

const cacheVersion = vi.hoisted(() => vi.fn());
vi.mock('../display-cache/indexed-display-cache', () => ({ displayCache: { version: cacheVersion } }));

vi.mock('../display-cache/read-model-cache', () => ({
  reconcileSessionCache: vi.fn().mockResolvedValue(8),
}));

const issue = (index: number) => ({
  issueId: `issue-${index}`,
  code: 'BACKGROUND_WORK_FAILED',
  objectKey: `work-${index}`,
  detail: `failure ${index}`,
  activeFromMs: 0,
  updatedAtMs: index,
});

function Probe() {
  const { session, loadState, cacheMaintenanceFailed, loadMoreNeedsAttention, refresh, replaceUserControl } = useSession();
  return (
    <>
      <output
        data-count={session?.needsAttention.issues.length ?? -1}
        data-watermark={session?.readModels.hive.ownerWatermark ?? -1}
        data-locale={session?.userControl.locale ?? 'none'}
        data-activity={session?.diagnostics.recentActivity.length ?? -1}
        data-load-state={loadState}
        data-cache-maintenance-failed={cacheMaintenanceFailed}
      />
      <button
        type="button"
        onClick={() => {
          void loadMoreNeedsAttention();
          void loadMoreNeedsAttention();
        }}
      >
        load twice
      </button>
      <button type="button" onClick={() => void refresh()}>
        refresh
      </button>
      <button
        type="button"
        onClick={() => {
          if (session !== null) replaceUserControl({ ...session.userControl, locale: 'zh' });
        }}
      >
        replace locale
      </button>
    </>
  );
}

const releasePending: Array<() => Promise<unknown>> = [];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  const settled = promise.catch(() => undefined);
  releasePending.push(() => {
    reject(new Error('session fixture disposed'));
    return settled;
  });
  return { promise, resolve, reject };
}

describe('SessionProvider attention and revalidation owner', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    vi.mocked(reconcileSessionCache).mockReset().mockResolvedValue(8);
    cacheVersion.mockReset().mockResolvedValue(7);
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
    if (failures.length > 0) throw new AggregateError(failures, 'session fixture cleanup failed');
  });

  it('loads the authoritative session when the pre-request cache version is unavailable', async () => {
    cacheVersion.mockRejectedValueOnce(new Error('DISPLAY_CACHE_OPEN_TIMEOUT'));
    const load = vi.spyOn(systemClient, 'loadSession').mockResolvedValueOnce(sessionFixture());
    await act(async () => {
      root.render(
        <SessionProvider>
          <Probe />
        </SessionProvider>,
      );
    });
    expect(load).toHaveBeenCalledOnce();
    expect(container.querySelector('output')?.dataset.loadState).toBe('ready');
    expect(container.querySelector('output')?.dataset.cacheMaintenanceFailed).toBe('true');
    expect(reconcileSessionCache).not.toHaveBeenCalled();
  });

  it('starts no session request when a pending cache version arrives after unmount', async () => {
    const pending = deferred<number>();
    cacheVersion.mockReturnValueOnce(pending.promise);
    const load = vi.spyOn(systemClient, 'loadSession').mockResolvedValue(sessionFixture());
    try {
      await act(async () => {
        root.render(
          <SessionProvider>
            <Probe />
          </SessionProvider>,
        );
      });
      expect(cacheVersion).toHaveBeenCalledOnce();
      await act(async () => {
        root.render(null);
      });
      await act(async () => pending.resolve(7));
      expect(load).not.toHaveBeenCalled();
      expect(reconcileSessionCache).not.toHaveBeenCalled();
    } finally {
      await act(async () => pending.resolve(7));
    }
  });

  it('captures a cache version before loading the session and carries it to maintenance', async () => {
    const pending = deferred<number>();
    cacheVersion.mockReturnValueOnce(pending.promise);
    const load = vi.spyOn(systemClient, 'loadSession').mockResolvedValueOnce(sessionFixture());
    try {
      await act(async () => {
        root.render(
          <SessionProvider>
            <Probe />
          </SessionProvider>,
        );
      });
      expect(cacheVersion).toHaveBeenCalledOnce();
      expect(load).not.toHaveBeenCalled();
      await act(async () => pending.resolve(19));
      expect(load).toHaveBeenCalledOnce();
      expect(reconcileSessionCache).toHaveBeenCalledWith(expect.any(Object), 19, expect.any(AbortSignal));
      const maintenanceSignal = vi.mocked(reconcileSessionCache).mock.calls[0]![2]!;
      expect(maintenanceSignal.aborted).toBe(false);
      expect(container.querySelector('output')?.dataset.loadState).toBe('ready');
      await act(async () => root.render(null));
      expect(maintenanceSignal.aborted).toBe(true);
    } finally {
      await act(async () => pending.resolve(19));
    }
  });

  it('rejects all old-session command slices without invalidating a current refresh', async () => {
    let current!: ReturnType<typeof useSession>;
    function Capture() {
      current = useSession();
      return null;
    }
    const first = sessionFixture();
    const second = { ...first, sessionId: 'rotated-session' };
    const refreshed = { ...second, userControl: { ...second.userControl, locale: 'zh' as const } };
    const pending = deferred<typeof refreshed>();
    vi.spyOn(systemClient, 'loadSession').mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockReturnValueOnce(pending.promise);
    await act(async () => {
      root.render(
        <SessionProvider>
          <Capture />
        </SessionProvider>,
      );
    });
    const old = current;
    await act(async () => {
      await current.refresh();
    });
    expect(current.session?.sessionId).toBe(second.sessionId);
    let refresh!: Promise<void>;
    await act(async () => {
      refresh = current.refresh();
      old.replaceUserControl({ ...first.userControl, locale: 'zh' });
      old.replaceAgents({ agents: [], needsAttention: { issues: [issue(99)], totalCount: 1, nextCursor: null }, diagnostics: first.diagnostics });
      old.replaceDataUses([]);
    });
    expect(current.session).toEqual(second);
    await act(async () => {
      pending.resolve(refreshed);
      await refresh;
    });
    expect(current.session).toEqual(refreshed);
  });

  it('deduplicates concurrent load-more and rejects its response after a refresh cut', async () => {
    const first = {
      ...sessionFixture(),
      needsAttention: {
        issues: Array.from({ length: 20 }, (_, index) => issue(index)),
        totalCount: 25,
        nextCursor: 'page-two',
      },
    };
    const refreshed = {
      ...sessionFixture(),
      needsAttention: { issues: [issue(100)], totalCount: 1, nextCursor: null },
    };
    vi.spyOn(systemClient, 'loadSession').mockResolvedValueOnce(first).mockResolvedValueOnce(refreshed);
    const nextPage = deferred<Awaited<ReturnType<typeof systemClient.needsAttention>>>();
    const loadMore = vi.spyOn(systemClient, 'needsAttention').mockReturnValue(nextPage.promise);
    await act(async () => {
      root.render(
        <SessionProvider>
          <Probe />
        </SessionProvider>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      (container.querySelectorAll('button')[0] as HTMLButtonElement).click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(loadMore).toHaveBeenCalledTimes(1);
    await act(async () => {
      (container.querySelectorAll('button')[1] as HTMLButtonElement).click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      nextPage.resolve({
        issues: Array.from({ length: 5 }, (_, index) => issue(index + 20)),
        totalCount: 25,
        nextCursor: null,
      });
      await nextPage.promise;
    });
    expect(container.querySelector('output')?.getAttribute('data-count')).toBe('1');
  });

  it('shares the handled invalid-cursor result across same-epoch callers and refreshes once', async () => {
    let current!: ReturnType<typeof useSession>;
    function Capture() {
      current = useSession();
      return null;
    }
    const first = {
      ...sessionFixture(),
      needsAttention: { issues: [issue(0)], totalCount: 2, nextCursor: 'page-two' },
    };
    const refreshed = {
      ...first,
      needsAttention: { issues: [issue(100)], totalCount: 1, nextCursor: null },
    };
    const loadSession = vi.spyOn(systemClient, 'loadSession').mockResolvedValueOnce(first).mockResolvedValueOnce(refreshed);
    const nextPage = deferred<Awaited<ReturnType<typeof systemClient.needsAttention>>>();
    const loadMore = vi.spyOn(systemClient, 'needsAttention').mockReturnValue(nextPage.promise);
    await act(async () =>
      root.render(
        <SessionProvider>
          <Capture />
        </SessionProvider>,
      ),
    );

    const firstResult = current.loadMoreNeedsAttention();
    const duplicateResult = current.loadMoreNeedsAttention();
    const results = Promise.allSettled([firstResult, duplicateResult]);
    expect(loadMore).toHaveBeenCalledOnce();
    await act(async () => nextPage.reject(new ApiCommandError('NEEDS_ATTENTION_CURSOR_INVALID', 400, undefined)));

    await expect(results).resolves.toEqual([
      { status: 'fulfilled', value: false },
      { status: 'fulfilled', value: false },
    ]);
    expect(loadSession).toHaveBeenCalledTimes(2);
    expect(current.session).toEqual(refreshed);
  });

  it('starts a new same-cursor request after an epoch change and keeps it owned after the old request settles', async () => {
    let current!: ReturnType<typeof useSession>;
    function Capture() {
      current = useSession();
      return null;
    }
    const initial = {
      ...sessionFixture(),
      needsAttention: { issues: [issue(0)], totalCount: 3, nextCursor: 'page-two' },
    };
    vi.spyOn(systemClient, 'loadSession').mockResolvedValueOnce(initial);
    const stalePage = deferred<Awaited<ReturnType<typeof systemClient.needsAttention>>>();
    const currentPage = deferred<Awaited<ReturnType<typeof systemClient.needsAttention>>>();
    const loadMore = vi.spyOn(systemClient, 'needsAttention').mockReturnValueOnce(stalePage.promise).mockReturnValueOnce(currentPage.promise);
    await act(async () =>
      root.render(
        <SessionProvider>
          <Capture />
        </SessionProvider>,
      ),
    );

    const staleResult = current.loadMoreNeedsAttention();
    await act(async () => current.replaceUserControl({ ...initial.userControl, locale: 'zh' }));
    const currentResult = current.loadMoreNeedsAttention();
    expect(loadMore).toHaveBeenCalledTimes(2);

    await act(async () => stalePage.resolve({ issues: [issue(1)], totalCount: 3, nextCursor: null }));
    await expect(staleResult).resolves.toBe(false);
    const duplicateResult = current.loadMoreNeedsAttention();
    expect(loadMore).toHaveBeenCalledTimes(2);

    await act(async () => currentPage.resolve({ issues: [issue(2)], totalCount: 3, nextCursor: null }));
    await expect(Promise.all([currentResult, duplicateResult])).resolves.toEqual([true, true]);
    expect(current.session?.needsAttention.issues.map(({ issueId }) => issueId)).toEqual(['issue-0', 'issue-2']);
  });

  it.each(['refresh', 'unmount'] as const)('does not refresh from an old cursor failure after %s', async (cut) => {
    const first = {
      ...sessionFixture(),
      needsAttention: { issues: [issue(0)], totalCount: 2, nextCursor: 'page-two' },
    };
    const refreshed = {
      ...sessionFixture(),
      needsAttention: { issues: [issue(100)], totalCount: 1, nextCursor: null },
    };
    const loadSession = vi.spyOn(systemClient, 'loadSession').mockResolvedValueOnce(first).mockResolvedValue(refreshed);
    const nextPage = deferred<Awaited<ReturnType<typeof systemClient.needsAttention>>>();
    vi.spyOn(systemClient, 'needsAttention').mockReturnValue(nextPage.promise);
    try {
      await act(async () =>
        root.render(
          <SessionProvider>
            <Probe />
          </SessionProvider>,
        ),
      );
      await act(async () => (container.querySelectorAll('button')[0] as HTMLButtonElement).click());
      if (cut === 'refresh') {
        await act(async () => (container.querySelectorAll('button')[1] as HTMLButtonElement).click());
      } else {
        await act(async () => root.render(null));
      }
      const callsBeforeFailure = loadSession.mock.calls.length;
      await act(async () => {
        nextPage.reject(new ApiCommandError('NEEDS_ATTENTION_CURSOR_INVALID', 409, undefined));
        await nextPage.promise.catch(() => undefined);
      });
      expect(loadSession).toHaveBeenCalledTimes(callsBeforeFailure);
      if (cut === 'refresh') expect(container.querySelector('output')?.getAttribute('data-count')).toBe('1');
    } finally {
      await act(async () => {
        nextPage.resolve({ issues: [], totalCount: 0, nextCursor: null });
        await nextPage.promise.catch(() => undefined);
      });
    }
  });

  it('publishes a confirmed session before background cache maintenance settles', async () => {
    const maintenance = deferred<number | null>();
    vi.mocked(reconcileSessionCache).mockReturnValueOnce(maintenance.promise);
    vi.spyOn(systemClient, 'loadSession').mockResolvedValueOnce(sessionFixture());

    await act(async () => {
      root.render(
        <SessionProvider>
          <Probe />
        </SessionProvider>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(reconcileSessionCache).toHaveBeenCalledTimes(1);
    expect(container.querySelector('output')?.getAttribute('data-load-state')).toBe('ready');
    expect(container.querySelector('output')?.getAttribute('data-locale')).toBe('en');
    expect(container.querySelector('output')?.getAttribute('data-cache-maintenance-failed')).toBe('false');

    await act(async () => maintenance.resolve(8));
  });

  it('reports only the latest confirmed session cache-maintenance outcome', async () => {
    const staleMaintenance = deferred<number | null>();
    vi.mocked(reconcileSessionCache).mockReturnValueOnce(staleMaintenance.promise).mockResolvedValueOnce(8);
    vi.spyOn(systemClient, 'loadSession').mockResolvedValueOnce(sessionFixture()).mockResolvedValueOnce(sessionFixture());

    await act(async () => {
      root.render(
        <SessionProvider>
          <Probe />
        </SessionProvider>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(reconcileSessionCache).toHaveBeenCalledTimes(1);

    await act(async () => {
      (container.querySelectorAll('button')[1] as HTMLButtonElement).click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(reconcileSessionCache).toHaveBeenCalledTimes(2);
    expect(container.querySelector('output')?.getAttribute('data-cache-maintenance-failed')).toBe('false');

    await act(async () => staleMaintenance.reject(new Error('stale cache failure')));
    expect(container.querySelector('output')?.getAttribute('data-cache-maintenance-failed')).toBe('false');
  });

  it('keeps the session usable when current cache maintenance fails', async () => {
    vi.mocked(reconcileSessionCache).mockRejectedValueOnce(new Error('cache unavailable'));
    vi.spyOn(systemClient, 'loadSession').mockResolvedValueOnce(sessionFixture());

    await act(async () => {
      root.render(
        <SessionProvider>
          <Probe />
        </SessionProvider>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelector('output')?.getAttribute('data-load-state')).toBe('ready');
    expect(container.querySelector('output')?.getAttribute('data-cache-maintenance-failed')).toBe('true');
  });

  it('clears the cache-maintenance diagnostic after the next confirmed maintenance succeeds', async () => {
    vi.mocked(reconcileSessionCache).mockRejectedValueOnce(new Error('cache unavailable')).mockResolvedValueOnce(8);
    vi.spyOn(systemClient, 'loadSession').mockResolvedValueOnce(sessionFixture()).mockResolvedValueOnce(sessionFixture());

    await act(async () => {
      root.render(
        <SessionProvider>
          <Probe />
        </SessionProvider>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelector('output')?.getAttribute('data-cache-maintenance-failed')).toBe('true');

    await act(async () => {
      (container.querySelectorAll('button')[1] as HTMLButtonElement).click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelector('output')?.getAttribute('data-cache-maintenance-failed')).toBe('false');
  });

  it('does not let a refresh started before a command overwrite the command result', async () => {
    const initial = sessionFixture();
    const stale = deferred<Awaited<ReturnType<typeof systemClient.loadSession>>>();
    vi.spyOn(systemClient, 'loadSession').mockResolvedValueOnce(initial).mockReturnValueOnce(stale.promise);
    await act(async () => {
      root.render(
        <SessionProvider>
          <Probe />
        </SessionProvider>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      (container.querySelectorAll('button')[1] as HTMLButtonElement).click();
      await Promise.resolve();
      (container.querySelectorAll('button')[2] as HTMLButtonElement).click();
    });
    expect(container.querySelector('output')?.getAttribute('data-locale')).toBe('zh');

    await act(async () => {
      stale.resolve(initial);
      await stale.promise;
    });
    expect(container.querySelector('output')?.getAttribute('data-locale')).toBe('zh');
  });

  it('revalidates one central session cut on the bounded visible timer', async () => {
    vi.useFakeTimers();
    const first = sessionFixture();
    const baseline = sessionFixture();
    const updated = {
      ...baseline,
      readModels: {
        ...baseline.readModels,
        hive: { ...baseline.readModels.hive, ownerWatermark: 7 },
      },
    };
    vi.spyOn(systemClient, 'loadSession').mockResolvedValueOnce(first).mockResolvedValueOnce(updated);
    await act(async () => {
      root.render(
        <SessionProvider>
          <Probe />
        </SessionProvider>,
      );
      await Promise.resolve();
    });
    expect(container.querySelector('output')?.getAttribute('data-watermark')).toBe('0');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(container.querySelector('output')?.getAttribute('data-watermark')).toBe('7');
  });

  it('does not poll while hidden and catches up once when visibility returns', async () => {
    vi.useFakeTimers();
    const first = sessionFixture();
    const updated = {
      ...first,
      readModels: {
        ...first.readModels,
        hive: { ...first.readModels.hive, ownerWatermark: 9 },
      },
    };
    const loadSession = vi.spyOn(systemClient, 'loadSession').mockResolvedValueOnce(first).mockResolvedValueOnce(updated);
    await act(async () => {
      root.render(
        <SessionProvider>
          <Probe />
        </SessionProvider>,
      );
      await Promise.resolve();
    });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(45_000);
    });
    expect(loadSession).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(loadSession).toHaveBeenCalledTimes(2);
    expect(container.querySelector('output')?.getAttribute('data-watermark')).toBe('9');
  });
});
