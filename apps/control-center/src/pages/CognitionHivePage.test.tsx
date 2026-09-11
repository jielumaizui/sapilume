// @vitest-environment happy-dom

import { act, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CognitionListResponse, HiveTileResponse } from '@sapilume/core/control-center/hive-contract';
import { sessionFixture } from '../test-support/session-fixture';
import CognitionHivePage from './CognitionHivePage';

const mocks = vi.hoisted(() => ({ hiveTiles: vi.fn(), cognitions: vi.fn(), openInspector: vi.fn(), readCachedResponse: vi.fn() }));
let currentSession = sessionFixture();
vi.mock('../session/SessionProvider', () => ({ useSession: () => ({ session: currentSession }) }));
vi.mock('../preferences/UiPreferencesProvider', () => ({ useUiPreferences: () => ({ resolvedTheme: 'dawn' }) }));
vi.mock('../inspector/InspectorProvider', () => ({ useInspector: () => ({ openInspector: mocks.openInspector }) }));
vi.mock('../api/hive-client', () => ({ hiveClient: { hiveTiles: mocks.hiveTiles, cognitions: mocks.cognitions } }));
vi.mock('../display-cache/read-model-cache', async (original) => ({
  ...(await original<typeof import('../display-cache/read-model-cache')>()),
  readCachedResponse: mocks.readCachedResponse,
  cacheResponse: async () => undefined,
}));
vi.mock('../features/cognition-hive/CognitionMocPanel', () => ({ CognitionMocPanel: () => null }));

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

describe('Hive page current read revision', () => {
  let container: HTMLDivElement;
  let root: Root;
  let drawnText: string[];
  let strokes: number;
  beforeEach(() => {
    currentSession = sessionFixture();
    mocks.hiveTiles.mockReset();
    mocks.cognitions.mockReset();
    mocks.openInspector.mockReset();
    mocks.readCachedResponse.mockReset().mockResolvedValue(null);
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
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Hive fixture cleanup failed');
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
    mocks.readCachedResponse.mockImplementation(async (_schema, _space, keys: readonly string[]) =>
      keys.map((_key, index) => ({
        value: {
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
        },
      })),
    );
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
