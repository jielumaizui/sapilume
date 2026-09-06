// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { systemClient } from '../api/system-client';
import { reconcileSessionCache } from '../display-cache/read-model-cache';
import { sessionFixture } from '../test-support/session-fixture';
import { SessionProvider, useSession } from './SessionProvider';

vi.mock('../display-cache/read-model-cache', () => ({
  reconcileSessionCache: vi.fn().mockResolvedValue(undefined),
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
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
    vi.mocked(reconcileSessionCache).mockReset().mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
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

  it('publishes a confirmed session before background cache maintenance settles', async () => {
    const maintenance = deferred<void>();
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

    await act(async () => maintenance.resolve());
  });

  it('reports only the latest confirmed session cache-maintenance outcome', async () => {
    const staleMaintenance = deferred<void>();
    vi.mocked(reconcileSessionCache).mockReturnValueOnce(staleMaintenance.promise).mockResolvedValueOnce(undefined);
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
    vi.mocked(reconcileSessionCache).mockRejectedValueOnce(new Error('cache unavailable')).mockResolvedValueOnce(undefined);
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
