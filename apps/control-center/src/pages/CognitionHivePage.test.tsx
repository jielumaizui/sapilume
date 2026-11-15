// @vitest-environment happy-dom

import { act, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CognitionListResponse, HiveTileResponse } from '@sapilume/core/control-center/hive-contract';
import { sessionFixture } from '../test-support/session-fixture';
import CognitionHivePage from './CognitionHivePage';
import { cacheProtection } from '../display-cache/read-model-cache';
import { ApiCommandError, ApiRequestTimeout } from '../api/transport';

const mocks = vi.hoisted(() => ({
  hiveTiles: vi.fn(),
  cognitionMoc: vi.fn(),
  cognitionMocNode: vi.fn(),
  cognitions: vi.fn(),
  openInspector: vi.fn(),
  readCachedResponse: vi.fn(),
  cacheResponse: vi.fn(),
}));
let currentSession = sessionFixture();
vi.mock('../session/SessionProvider', () => ({ useSession: () => ({ session: currentSession }) }));
vi.mock('../preferences/UiPreferencesProvider', () => ({ useUiPreferences: () => ({ resolvedTheme: 'dawn' }) }));
vi.mock('../inspector/InspectorProvider', () => ({ useInspector: () => ({ openInspector: mocks.openInspector }) }));
vi.mock('../api/hive-client', () => ({
  hiveClient: { hiveTiles: mocks.hiveTiles, cognitions: mocks.cognitions, cognitionMoc: mocks.cognitionMoc, cognitionMocNode: mocks.cognitionMocNode },
}));
vi.mock('../display-cache/read-model-cache', async (original) => ({
  ...(await original<typeof import('../display-cache/read-model-cache')>()),
  readCachedResponse: mocks.readCachedResponse,
  cacheResponse: mocks.cacheResponse,
}));

const releasePending: Array<() => Promise<unknown>> = [];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  const settled = promise.catch(() => undefined);
  releasePending.push(() => {
    reject(new Error('Hive fixture disposed'));
    return settled;
  });
  return { promise, resolve };
}

function wideViewport() {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly callback: (entries: { contentRect: { width: number; height: number } }[]) => void) {}
      observe() {
        this.callback([{ contentRect: { width: 3000, height: 2000 } }]);
      }
      disconnect() {}
    },
  );
}

function tileFixture(): HiveTileResponse {
  return {
    layoutVersion: 1,
    cells: [
      {
        cognitionId: 'current',
        cognitiveRevisionId: 'revision',
        title: 'Synthetic view',
        cognitionType: 'WorldClaim',
        axialQ: 0,
        axialR: 0,
        tileQ: 0,
        tileR: 0,
        layoutVersion: 1,
        freshnessStatus: 'FRESH',
        qualityFindingCount: 0,
      },
    ],
    edges: [],
    edgeWindow: { requestedLimit: 2400, returnedCount: 0, hasMore: false, pathsOmitted: false, omissionReasons: [] },
    readModel: currentSession.readModels.hive,
  };
}

describe('Hive page current read revision', () => {
  let container: HTMLDivElement;
  let root: Root;
  let drawnText: string[];
  let strokes: number;
  beforeEach(() => {
    currentSession = sessionFixture();
    mocks.hiveTiles.mockReset();
    mocks.cognitionMoc.mockReset().mockResolvedValue({ nodes: [], nextCursor: null, readModel: currentSession.readModels.hive });
    mocks.cognitionMocNode.mockReset();
    mocks.cognitions.mockReset();
    mocks.openInspector.mockReset();
    mocks.readCachedResponse.mockReset().mockImplementation(async () => ({ protection: cacheProtection(currentSession, 'hive'), value: null }));
    mocks.cacheResponse.mockReset().mockResolvedValue(undefined);
    drawnText = [];
    strokes = 0;
    const context = {
      setTransform: () => undefined,
      clearRect: () => {
        drawnText = [];
        strokes = 0;
      },
      beginPath: () => undefined,
      closePath: () => undefined,
      moveTo: () => undefined,
      lineTo: () => undefined,
      ellipse: () => undefined,
      fill: () => undefined,
      stroke: () => {
        strokes += 1;
      },
      fillText: (value: string) => {
        drawnText.push(value);
      },
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly callback: (entries: { contentRect: { width: number; height: number } }[]) => void) {}
        observe() {
          this.callback([{ contentRect: { width: 760, height: 520 } }]);
        }
        disconnect() {}
      },
    );
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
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
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Hive fixture cleanup failed');
  });

  it('automatically converges after twenty mismatching rounds with one timer, bounded backoff and no list reload', async () => {
    vi.useFakeTimers();
    wideViewport();
    const tile = tileFixture();
    let round = 0,
      batch = 0,
      batchCount = 0;
    mocks.readCachedResponse.mockImplementation(async (_schema, _space, keys: readonly string[]) => {
      round += 1;
      batch = 0;
      batchCount = keys.length;
      return { protection: cacheProtection(currentSession, 'hive'), value: null };
    });
    mocks.hiveTiles.mockImplementation(async () => ({
      ...tile,
      readModel: { ...tile.readModel, displayCacheGeneration: round <= 20 && batch++ > 0 ? 2 : 1 },
    }));
    mocks.cognitions.mockResolvedValue({ rows: [], nextCursor: null, readModel: tile.readModel });
    const render = () => root.render(<CognitionHivePage eyebrow="Hive" title="Hive" displayTitle="Hive" gardenPath="/" dataPrivacyPath="/data-privacy" />);
    await act(async () => render());
    expect(batchCount).toBeGreaterThan(1);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      expect(round).toBe(attempt + 1);
      expect(vi.getTimerCount()).toBe(1);
      expect(mocks.cacheResponse).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain('The global cognition space has no cognitions yet.');
      const delay = 250 * 2 ** Math.min(3, attempt);
      await act(async () => vi.advanceTimersByTime(delay - 1));
      expect(round).toBe(attempt + 1);
      await act(async () => vi.advanceTimersByTime(1));
    }
    expect(round).toBe(21);
    expect(mocks.hiveTiles).toHaveBeenCalledTimes(21 * batchCount);
    expect(mocks.cognitions).toHaveBeenCalledTimes(1);
    expect(mocks.cacheResponse).toHaveBeenCalledTimes(batchCount);
    expect(drawnText).toContain('Synthetic view');
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      render();
      vi.advanceTimersByTime(60_000);
    });
    expect(round).toBe(21);
  });

  it.each(['DEGRADED', 'FAILED'] as const)('stops tile polling after a complete same-cut %s response', async (readiness) => {
    vi.useFakeTimers();
    wideViewport();
    const tile = tileFixture();
    mocks.hiveTiles.mockResolvedValue({ ...tile, readModel: { ...tile.readModel, readiness, lastErrorCode: 'SYNTHETIC_FAILURE' } });
    mocks.cognitions.mockResolvedValue({ rows: [], nextCursor: null, readModel: tile.readModel });
    await act(async () => root.render(<CognitionHivePage eyebrow="Hive" title="Hive" displayTitle="Hive" gardenPath="/" dataPrivacyPath="/data-privacy" />));
    expect(container.querySelector('[data-hive-requested-tile]')?.getAttribute('data-read-state')).toBe(readiness === 'FAILED' ? 'failed' : 'degraded');
    const requests = mocks.hiveTiles.mock.calls.length;
    expect(requests).toBeGreaterThan(1);
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(mocks.hiveTiles).toHaveBeenCalledTimes(requests);
  });

  it('resets mismatch backoff after a successful UPDATING group and retains its original 250ms convergence cadence', async () => {
    vi.useFakeTimers();
    wideViewport();
    const tile = tileFixture();
    let round = 0,
      batch = 0;
    mocks.readCachedResponse.mockImplementation(async () => {
      round += 1;
      batch = 0;
      return { protection: cacheProtection(currentSession, 'hive'), value: null };
    });
    mocks.hiveTiles.mockImplementation(async () => ({
      ...tile,
      readModel: {
        ...tile.readModel,
        displayCacheGeneration: [1, 2, 4].includes(round) ? batch++ : 0,
        readiness: round === 3 ? 'UPDATING' : 'CURRENT',
        backlogCount: round === 3 ? 1 : 0,
      },
    }));
    mocks.cognitions.mockResolvedValue({ rows: [], nextCursor: null, readModel: tile.readModel });
    await act(async () => root.render(<CognitionHivePage eyebrow="Hive" title="Hive" displayTitle="Hive" gardenPath="/" dataPrivacyPath="/data-privacy" />));
    for (const [index, delay] of [250, 500, 250, 250].entries()) {
      expect(round).toBe(index + 1);
      expect(vi.getTimerCount()).toBe(1);
      await act(async () => vi.advanceTimersByTime(delay - 1));
      expect(round).toBe(index + 1);
      await act(async () => vi.advanceTimersByTime(1));
    }
    expect(round).toBe(5);
    expect(drawnText).toContain('Synthetic view');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves loaded More rows and the actual MOC selection while tile batches retry independently', async () => {
    vi.useFakeTimers();
    wideViewport();
    const tile = tileFixture();
    let round = 0,
      batch = 0;
    mocks.readCachedResponse.mockImplementation(async () => {
      round += 1;
      batch = 0;
      return { protection: cacheProtection(currentSession, 'hive'), value: null };
    });
    mocks.hiveTiles.mockImplementation(async () => ({
      ...tile,
      readModel: {
        ...tile.readModel,
        readiness: round === 1 ? 'UPDATING' : 'CURRENT',
        backlogCount: round === 1 ? 1 : 0,
        displayCacheGeneration: round === 2 ? batch++ : 0,
      },
    }));
    mocks.cognitions.mockImplementation(async ({ cursor }) => ({
      rows: cursor === undefined ? tile.cells : [{ ...tile.cells[0], cognitionId: 'second', title: 'Loaded second page' }],
      nextCursor: cursor === undefined ? 'second' : null,
      readModel: tile.readModel,
    }));
    const node = { nodeKind: 'COLLECTION', nodeId: 'selected', displayName: 'Selected group', state: null, directCognitionCount: 1, updatedAtMs: 1 };
    mocks.cognitionMoc.mockResolvedValue({ nodes: [node], nextCursor: null, readModel: tile.readModel });
    mocks.cognitionMocNode.mockResolvedValue({
      node,
      memberships: { rows: [{ cognitionId: 'member', title: 'Chosen member', cognitionType: 'UserDecision', freshnessStatus: 'FRESH' }], nextCursor: null },
      collectionRelations: { rows: [], nextCursor: null },
      readModel: tile.readModel,
    });
    await act(async () => root.render(<CognitionHivePage eyebrow="Hive" title="Hive" displayTitle="Hive" gardenPath="/" dataPrivacyPath="/data-privacy" />));
    const button = (text: string) => [...container.querySelectorAll('button')].find((candidate) => candidate.textContent?.includes(text));
    expect(button('Load earlier records')).toBeDefined();
    expect(button('Selected group')).toBeDefined();
    await act(async () => {
      button('Load earlier records')!.click();
      button('Selected group')!.click();
    });
    for (let cycle = 0; cycle < 3; cycle += 1) {
      expect(container.textContent).toContain('Loaded second page');
      expect(container.textContent).toContain('Chosen member');
      expect(mocks.cognitions).toHaveBeenCalledTimes(2);
      expect(mocks.cognitionMoc).toHaveBeenCalledOnce();
      expect(mocks.cognitionMocNode).toHaveBeenCalledOnce();
      if (cycle < 2) await act(async () => vi.advanceTimersByTime(250));
    }
    expect(round).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['hidden', 'unmount', 'query', 'session'] as const)(
    'cancels an in-flight tile group on %s without late display, caching or another old round',
    async (change) => {
      vi.useFakeTimers();
      const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      let resize: ((width: number) => void) | undefined;
      vi.stubGlobal(
        'ResizeObserver',
        class {
          constructor(private readonly callback: (entries: { contentRect: { width: number; height: number } }[]) => void) {
            resize = (width) => this.callback([{ contentRect: { width, height: 520 } }]);
          }
          observe() {
            this.callback([{ contentRect: { width: 760, height: 520 } }]);
          }
          disconnect() {}
        },
      );
      const tile = tileFixture();
      const pending = deferred<HiveTileResponse>();
      mocks.hiveTiles.mockReturnValue(pending.promise);
      mocks.cognitions.mockResolvedValue({ rows: [], nextCursor: null, readModel: tile.readModel });
      const render = () => root.render(<CognitionHivePage eyebrow="Hive" title="Hive" displayTitle="Hive" gardenPath="/" dataPrivacyPath="/data-privacy" />);
      await act(async () => render());
      const oldSignals = mocks.hiveTiles.mock.calls.map((call) => call[1] as AbortSignal);
      expect(new Set(oldSignals).size).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
      await act(async () => {
        render();
        vi.advanceTimersByTime(1_000);
      });
      expect(mocks.hiveTiles).toHaveBeenCalledTimes(oldSignals.length);
      const empty = { ...tile, cells: [] };
      mocks.hiveTiles.mockResolvedValue(empty);
      await act(async () => {
        if (change === 'hidden') {
          visible.mockReturnValue('hidden');
          document.dispatchEvent(new Event('visibilitychange'));
        }
        if (change === 'unmount') root.render(null);
        if (change === 'query') resize?.(3000);
        if (change === 'session') {
          currentSession = { ...currentSession, sessionId: 'replacement-session' };
          render();
        }
      });
      expect(oldSignals.every((signal) => signal.aborted)).toBe(true);
      const writes = mocks.cacheResponse.mock.calls.length;
      await act(async () => pending.resolve(tile));
      expect(mocks.cacheResponse).toHaveBeenCalledTimes(writes);
      expect(drawnText).not.toContain('Synthetic view');
      expect(vi.getTimerCount()).toBe(0);
      if (change === 'hidden') {
        expect(mocks.readCachedResponse).toHaveBeenCalledTimes(1);
        await act(async () => {
          visible.mockReturnValue('visible');
          document.dispatchEvent(new Event('visibilitychange'));
        });
        expect(mocks.readCachedResponse).toHaveBeenCalledTimes(2);
      }
    },
  );

  it.each([
    ['timeout', new ApiRequestTimeout('/api/v1/cognition-hive/tiles', false), true],
    ['network', new TypeError('Synthetic fetch failure'), true],
    ['502', new ApiCommandError('SYNTHETIC', 502, undefined), true],
    ['503', new ApiCommandError('SYNTHETIC', 503, undefined), true],
    ['504', new ApiCommandError('SYNTHETIC', 504, undefined), true],
    ['budget', new ApiCommandError('HIVE_TILE_RESPONSE_BUDGET_EXHAUSTED', 503, undefined), false],
    ['400', new ApiCommandError('SYNTHETIC', 400, undefined), false],
    ['401', new ApiCommandError('SYNTHETIC', 401, undefined), false],
    ['403', new ApiCommandError('SYNTHETIC', 403, undefined), false],
    ['404', new ApiCommandError('SYNTHETIC', 404, undefined), false],
    ['500', new ApiCommandError('SYNTHETIC', 500, undefined), false],
    ['JSON', new SyntaxError('Synthetic malformed JSON'), false],
  ] as const)('keeps the original %s failure classification for automatic retries', async (_name, failure, retryable) => {
    vi.useFakeTimers();
    const tile = tileFixture();
    mocks.hiveTiles.mockRejectedValue(failure);
    mocks.cognitions.mockResolvedValue({ rows: [], nextCursor: null, readModel: tile.readModel });
    await act(async () => root.render(<CognitionHivePage eyebrow="Hive" title="Hive" displayTitle="Hive" gardenPath="/" dataPrivacyPath="/data-privacy" />));
    expect(vi.getTimerCount()).toBe(retryable ? 1 : 0);
    mocks.hiveTiles.mockResolvedValue(tile);
    await act(async () => vi.advanceTimersByTime(250));
    expect(mocks.readCachedResponse).toHaveBeenCalledTimes(retryable ? 2 : 1);
    expect(vi.getTimerCount()).toBe(0);
    if (retryable) expect(drawnText).toContain('Synthetic view');
    else expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('clears protected cells as soon as one batch changes deletion even when its sibling fails, then confirms and recovers', async () => {
    vi.useFakeTimers();
    wideViewport();
    const tile = tileFixture();
    let round = 0,
      batch = 0;
    const nextDeletion = tile.readModel.deletionGeneration + 1;
    mocks.readCachedResponse.mockImplementation(async () => {
      round += 1;
      batch = 0;
      return {
        protection: { ...cacheProtection(currentSession, 'hive'), deletionGeneration: round >= 3 ? nextDeletion : tile.readModel.deletionGeneration },
        value: null,
      };
    });
    mocks.hiveTiles.mockImplementation(async () => {
      const index = batch++;
      if (round === 2 && index > 0) throw new TypeError('Synthetic sibling transport failure');
      return {
        ...tile,
        cells: round >= 2 ? [] : tile.cells,
        readModel: {
          ...tile.readModel,
          deletionGeneration: round >= 2 ? nextDeletion : tile.readModel.deletionGeneration,
          readiness: round === 1 ? 'UPDATING' : 'CURRENT',
          backlogCount: round === 1 ? 1 : 0,
        },
      };
    });
    mocks.cognitions.mockResolvedValue({ rows: [], nextCursor: null, readModel: tile.readModel });
    await act(async () => root.render(<CognitionHivePage eyebrow="Hive" title="Hive" displayTitle="Hive" gardenPath="/" dataPrivacyPath="/data-privacy" />));
    expect(drawnText).toContain('Synthetic view');
    await act(async () => vi.advanceTimersByTime(250));
    expect(round).toBe(2);
    expect(drawnText).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => vi.advanceTimersByTime(250));
    expect(round).toBe(3);
    expect(container.querySelector('[data-hive-requested-tile]')?.getAttribute('data-read-state')).toBe('ready-empty');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('renders multiple cached tile batches from one confirmation while the network is pending', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly callback: (entries: { contentRect: { width: number; height: number } }[]) => void) {}
        observe() {
          this.callback([{ contentRect: { width: 3000, height: 2000 } }]);
        }
        disconnect() {}
      },
    );
    const empty: HiveTileResponse = {
      layoutVersion: 1,
      cells: [],
      edges: [],
      readModel: currentSession.readModels.hive,
      edgeWindow: { requestedLimit: 2400, returnedCount: 0, hasMore: false, pathsOmitted: false, omissionReasons: [] },
    };
    const pending = deferred<HiveTileResponse>();
    mocks.hiveTiles.mockReturnValue(pending.promise);
    mocks.cognitions.mockResolvedValue({ rows: [], nextCursor: null, readModel: currentSession.readModels.hive });
    mocks.readCachedResponse.mockImplementation(async (_schema, _space, keys: readonly string[]) => ({
      protection: cacheProtection(currentSession, 'hive'),
      value: keys.map((_key, index) => ({
        ...empty,
        cells:
          index > 1
            ? []
            : [
                {
                  cognitionId: `cached-${index}`,
                  cognitiveRevisionId: `revision-${index}`,
                  title: `Cached tile ${index}`,
                  cognitionType: 'WorldClaim',
                  axialQ: index,
                  axialR: 0,
                  tileQ: 0,
                  tileR: 0,
                  layoutVersion: 1,
                  freshnessStatus: 'FRESH',
                  qualityFindingCount: 0,
                },
              ],
      })),
    }));
    try {
      await act(async () => root.render(<CognitionHivePage eyebrow="Hive" title="Hive" displayTitle="Hive" gardenPath="/" dataPrivacyPath="/data-privacy" />));
      expect(mocks.readCachedResponse).toHaveBeenCalledTimes(1);
      const keys = mocks.readCachedResponse.mock.calls[0]?.[2] as readonly string[];
      expect(Array.isArray(keys)).toBe(true);
      expect(keys.length).toBeGreaterThan(1);
      expect(mocks.hiveTiles).toHaveBeenCalledTimes(keys.length);
      expect(drawnText).toContain('Cached tile 0');
      expect(drawnText).toContain('Cached tile 1');
      await act(async () => pending.resolve(empty));
      expect(drawnText).not.toContain('Cached tile 0');
      expect(drawnText).not.toContain('Cached tile 1');
    } finally {
      await act(async () => {
        pending.resolve(empty);
        await pending.promise;
      });
    }
  });

  it.each(['session', 'permissionGeneration', 'deletionGeneration', 'displayCacheGeneration'] as const)(
    'clears canvas drawing and accessible rows before paint when %s changes',
    async (changed) => {
      const cell = {
        cognitionId: 'old-1',
        cognitiveRevisionId: 'rev-1',
        title: 'Old private title',
        cognitionType: 'WorldClaim' as const,
        axialQ: 0,
        axialR: 0,
        tileQ: 0,
        tileR: 0,
        layoutVersion: 1,
        freshnessStatus: 'FRESH' as const,
        qualityFindingCount: 0,
      };
      const tile: HiveTileResponse = {
        layoutVersion: 1,
        cells: [cell],
        edges: [
          {
            relationId: 'edge-1',
            cognitionId: 'old-1',
            relatedCognitionId: 'old-2',
            relation: 'SUPPORTS',
            axialQ: 0,
            axialR: 0,
            relatedAxialQ: 1,
            relatedAxialR: 0,
            path: [
              { axialQ: 0, axialR: 0 },
              { axialQ: 1, axialR: 0 },
            ],
          },
        ],
        edgeWindow: { requestedLimit: 2400, returnedCount: 1, hasMore: false, pathsOmitted: false, omissionReasons: [] },
        readModel: currentSession.readModels.hive,
      };
      const pendingTiles = deferred<HiveTileResponse>();
      const pendingList = deferred<CognitionListResponse>();
      let delayed = false;
      mocks.hiveTiles.mockImplementation(() => (delayed ? pendingTiles.promise : Promise.resolve(tile)));
      mocks.cognitions.mockImplementation(() =>
        delayed ? pendingList.promise : Promise.resolve({ rows: [cell], nextCursor: 'old-page', readModel: tile.readModel }),
      );
      const commits: Array<{ text: string; canvasText: string[]; strokes: number }> = [];
      function ObserveCommit({ changed }: { changed: boolean }) {
        useLayoutEffect(() => {
          if (changed) commits.push({ text: container.textContent ?? '', canvasText: [...drawnText], strokes });
        }, [changed]);
        return null;
      }
      const render = (changed: boolean) =>
        root.render(
          <>
            <CognitionHivePage eyebrow="Hive" title="Hive" displayTitle="Hive" gardenPath="/" dataPrivacyPath="/data-privacy" />
            <ObserveCommit changed={changed} />
          </>,
        );
      await act(async () => {
        render(false);
      });
      expect(drawnText).toContain(cell.title);
      expect(strokes).toBeGreaterThan(1);
      expect(container.textContent).toContain(cell.title);
      delayed = true;
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-hive-rendered-tile] button')!.click();
      });
      expect(drawnText).toContain(cell.title);
      expect(container.textContent).toContain(cell.title);
      currentSession =
        changed === 'session'
          ? { ...currentSession, sessionId: 'next-session' }
          : {
              ...currentSession,
              readModels: {
                ...currentSession.readModels,
                hive: {
                  ...currentSession.readModels.hive,
                  [changed]: currentSession.readModels.hive[changed] + 1,
                },
              },
            };
      await act(async () => {
        render(true);
      });
      expect(commits).toHaveLength(1);
      expect(commits[0]!.canvasText).toEqual([]);
      expect(commits[0]!.strokes).toBe(0);
      expect(commits[0]!.text).not.toContain(cell.title);
      expect([...container.querySelectorAll('button')].some((button) => button.textContent?.includes(cell.title))).toBe(false);
      await act(async () => {
        pendingTiles.resolve({
          ...tile,
          cells: [],
          edges: [],
          edgeWindow: { ...tile.edgeWindow, returnedCount: 0 },
          readModel: currentSession.readModels.hive,
        });
        pendingList.resolve({ rows: [], nextCursor: null, readModel: currentSession.readModels.hive });
      });
      expect(drawnText).toEqual([]);
      expect(container.textContent).not.toContain(cell.title);
    },
  );
});
