import { type CognitionListResponse, type HiveTileResponse, HiveTileResponseSchema } from '@sapilume/core/control-center/hive-contract';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { commandErrorText } from '../api/command-error';
import { hiveClient } from '../api/hive-client';
import { PageHeader } from '../components/PageHeader';
import primitives from '../components/primitives.module.css';
import { globalReadState } from '../display-cache/global-read-state';
import { cacheResponse, readCachedResponse } from '../display-cache/read-model-cache';
import { sessionCacheRevision } from '../session/session-state';
import { useReadModelConvergence } from '../display-cache/use-read-model-convergence';
import { CognitionMocPanel } from '../features/cognition-hive/CognitionMocPanel';
import { HiveCanvas } from '../features/cognition-hive/HiveCanvas';
import {
  HIVE_TILE_RESPONSE_CELL_LIMIT,
  HIVE_TILE_RESPONSE_EDGE_LIMIT,
  hiveTileBatches,
  mergeHiveTileBatches,
} from '../features/cognition-hive/hive-tile-batches';
import { centerHiveCell, fitHiveView, type HiveViewport, visibleHiveTileWindow } from '../features/cognition-hive/hive-viewport';
import space from '../features/cognition-space/cognition-space.module.css';
import { SpaceDeliveryBanner } from '../features/cognition-space/SpaceDeliveryBanner';
import { translate as t } from '../i18n';
import { COGNITION_FRESHNESS_LABELS } from '../i18n/cognition-quality';
import { useInspector } from '../inspector/InspectorProvider';
import { useUiPreferences } from '../preferences/UiPreferencesProvider';
import { useSession } from '../session/SessionProvider';
import type { PageEntryProps } from './page-entry';

const INITIAL_VIEWPORT: HiveViewport = { width: 760, height: 520 };
function hiveQueryKey(input: { minTileQ: number; maxTileQ: number; minTileR: number; maxTileR: number }): string {
  return [input.minTileQ, input.maxTileQ, input.minTileR, input.maxTileR].join(':');
}
export default function CognitionHivePage({ eyebrow, title, displayTitle }: PageEntryProps) {
  const { session } = useSession();
  const { resolvedTheme } = useUiPreferences();
  const { openInspector } = useInspector();
  const locale = session?.userControl.locale ?? 'en';
  const [tileSnapshot, setTile] = useState<{ revision: string; key: string; value: HiveTileResponse } | null>(null);
  const [listSnapshot, setList] = useState<{ revision: string; value: CognitionListResponse } | null>(null);
  const [errorSnapshot, setError] = useState<{ revision: string; value: unknown } | null>(null);
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: INITIAL_VIEWPORT.width / 2, y: INITIAL_VIEWPORT.height / 2 });
  const [viewport, setViewport] = useState<HiveViewport | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tileBusy, setTileBusy] = useState(false);
  const [listBusy, setListBusy] = useState(false);
  const listEpoch = useRef(0);
  const cacheRevision = sessionCacheRevision(session, 'hive');
  const tile = tileSnapshot?.revision === cacheRevision ? tileSnapshot.value : null;
  const renderedTileKey = tileSnapshot?.revision === cacheRevision ? tileSnapshot.key : null;
  const list = listSnapshot?.revision === cacheRevision ? listSnapshot.value : null;
  const error = errorSnapshot?.revision === cacheRevision ? errorSnapshot.value : null;
  const tileWindow = useMemo(() => (viewport === null ? null : visibleHiveTileWindow(viewport, scale, pan)), [viewport, scale, pan]);
  const tileKey = useMemo(() => (tileWindow === null ? null : hiveQueryKey(tileWindow)), [tileWindow]);
  const convergence = useReadModelConvergence(
    tile?.readModel.readiness ?? list?.readModel.readiness ?? null,
    tileBusy || listBusy,
    `${cacheRevision}:${tileKey ?? 'no-tile'}`,
  );

  useEffect(() => {
    void cacheRevision;
    void convergence.revision;
    if (!convergence.visible || tileWindow === null || tileKey === null) {
      setTileBusy(false);
      return undefined;
    }
    const controller = new AbortController();
    let active = true;
    setTileBusy(true);
    setError(null);
    void (async () => {
      try {
        const batches = hiveTileBatches(tileWindow);
        if (session !== null) {
          const cached = await readCachedResponse(HiveTileResponseSchema, 'hive', batches.map(hiveQueryKey)).catch(() => null);
          if (active && cached !== null) {
            setTile({ revision: cacheRevision, key: tileKey, value: mergeHiveTileBatches(cached.map((entry) => entry.value)) });
          }
        }
        const responses = await Promise.all(
          batches.map((batch) =>
            hiveClient.hiveTiles({ ...batch, limit: HIVE_TILE_RESPONSE_CELL_LIMIT, edgeLimit: HIVE_TILE_RESPONSE_EDGE_LIMIT }, controller.signal),
          ),
        );
        if (!active) return;
        const next = mergeHiveTileBatches(responses);
        setTile({ revision: cacheRevision, key: tileKey, value: next });
        if (session !== null) {
          void Promise.all(responses.map((response, index) => cacheResponse(session, 'hive', hiveQueryKey(batches[index]!), response))).catch(() => undefined);
        }
      } catch (failure) {
        if (active && !controller.signal.aborted) setError({ revision: cacheRevision, value: failure });
      } finally {
        if (active) setTileBusy(false);
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [cacheRevision, convergence.revision, convergence.visible, session, tileKey, tileWindow]);

  const loadList = useCallback(
    async (cursor?: string, signal?: AbortSignal) => {
      const epoch = listEpoch.current;
      setListBusy(true);
      try {
        const next = await hiveClient.cognitions({ cursor, limit: 100 }, signal);
        if (epoch !== listEpoch.current) return;
        setList((current) => ({
          revision: cacheRevision,
          value:
            cursor === undefined
              ? next
              : {
                  ...next,
                  rows: [...(current?.revision === cacheRevision ? current.value.rows : []), ...next.rows],
                },
        }));
      } catch (failure) {
        if (!signal?.aborted && epoch === listEpoch.current) setError({ revision: cacheRevision, value: failure });
      } finally {
        if (epoch === listEpoch.current) setListBusy(false);
      }
    },
    [cacheRevision],
  );
  useEffect(() => {
    void cacheRevision;
    void convergence.revision;
    listEpoch.current += 1;
    if (!convergence.visible) {
      setListBusy(false);
      return undefined;
    }
    const controller = new AbortController();
    void loadList(undefined, controller.signal);
    return () => controller.abort();
  }, [cacheRevision, convergence.revision, convergence.visible, loadList]);
  const cells = useMemo(() => tile?.cells ?? [], [tile]);
  const currentResponse = tile ?? list;
  const readState = globalReadState({
    data: currentResponse,
    queryError: error,
    rowCount: tile === null ? (list?.rows.length ?? 0) : cells.length,
  });
  const readModel = currentResponse?.readModel ?? null;
  const rowsVisible = readState.kind === 'ready-data' || readState.kind === 'updating' || readState.kind === 'degraded';
  const select = (cognitionId: string, target: HTMLElement) => {
    setSelectedId(cognitionId);
    openInspector({ kind: 'cognition', id: cognitionId }, target);
  };
  const fit = () => {
    const view = fitHiveView(cells, viewport ?? INITIAL_VIEWPORT);
    setScale(view.scale);
    setPan(view.pan);
  };
  if (session === null) return null;
  return (
    <div className={primitives.pageStack} data-page-stack>
      <PageHeader eyebrow={eyebrow} title={title} displayTitle={displayTitle} description={t('hiveDescription', locale)} />
      {readModel === null ? null : (
        <SpaceDeliveryBanner kind="hive" locale={locale} visibleCount={cells.length} readiness={readModel.readiness} backlogCount={readModel.backlogCount} />
      )}
      <section
        className={space.hivePage}
        aria-label={title}
        aria-busy={readState.kind === 'loading' || readState.kind === 'updating' || tileBusy || listBusy}
        data-read-state={readState.kind}
        data-hive-requested-tile={tileKey ?? ''}
        data-hive-rendered-tile={renderedTileKey ?? ''}
      >
        <div className={space.hiveTools}>
          <button type="button" onClick={() => setScale((value) => Math.max(0.8, value - 0.15))}>
            {t('hiveZoomOut', locale)}
          </button>
          <button type="button" onClick={() => setScale((value) => Math.min(2.4, value + 0.15))}>
            {t('hiveZoomIn', locale)}
          </button>
          <button type="button" onClick={fit}>
            {t('hiveFit', locale)}
          </button>
          {selectedId === null ? null : (
            <button
              type="button"
              onClick={() => {
                const selected = cells.find((cell) => cell.cognitionId === selectedId);
                if (selected !== undefined) setPan(centerHiveCell(selected, viewport ?? INITIAL_VIEWPORT, scale));
              }}
            >
              {t('hiveReturnSelection', locale)}
            </button>
          )}
        </div>
        {readState.kind === 'failed' ? (
          <p role="alert">{typeof readState.error === 'string' ? readState.error : commandErrorText(readState.error, locale)}</p>
        ) : null}
        {readState.kind === 'loading' ? <p role="status">{t('cognitionLoading', locale)}</p> : null}
        {readState.kind === 'ready-empty' ? <p role="status">{t('cognitionEmptyHive', locale)}</p> : null}
        <HiveCanvas
          cells={rowsVisible ? cells : []}
          edges={rowsVisible ? (tile?.edges ?? []) : []}
          scale={scale}
          pan={pan}
          selectedId={selectedId}
          ariaLabel={t('hiveCanvasLabel', locale)}
          busy={tileBusy}
          onPan={setPan}
          onZoom={(delta) => setScale((value) => Math.max(0.8, Math.min(2.4, value + delta)))}
          onSelect={select}
          onViewportChange={setViewport}
          theme={resolvedTheme}
        />
        {(tile?.edgeWindow.omissionReasons.length ?? 0) > 0 ? (
          <p className={space.muted} role="status">
            {t('hiveRelationshipSummary', locale)}
          </p>
        ) : null}
        <section aria-label={t('hiveAccessibleList', locale)}>
          <h2>{t('hiveAccessibleList', locale)}</h2>
          <ul className={space.accessibleList}>
            {(rowsVisible ? (list?.rows ?? []) : []).map((cell) => (
              <li key={cell.cognitionId}>
                <button
                  type="button"
                  className={`${space.listButton} ${cell.cognitionId === selectedId ? space.selected : ''}`}
                  aria-pressed={cell.cognitionId === selectedId}
                  onClick={(event) => select(cell.cognitionId, event.currentTarget)}
                >
                  {cell.title} · {cell.cognitionType} · {COGNITION_FRESHNESS_LABELS[cell.freshnessStatus][locale]}
                  {cell.qualityFindingCount > 0 ? ` (${cell.qualityFindingCount})` : ''}
                </button>
              </li>
            ))}
          </ul>
          {list?.nextCursor ? (
            <button type="button" className={space.loadMore} disabled={listBusy} onClick={() => void loadList(list.nextCursor ?? undefined)}>
              {t('cognitionLoadMore', locale)}
            </button>
          ) : null}
          {listBusy ? <p className={space.muted}>{t('cognitionLoading', locale)}</p> : null}
        </section>
        <CognitionMocPanel locale={locale} revision={cacheRevision} />
      </section>
    </div>
  );
}
