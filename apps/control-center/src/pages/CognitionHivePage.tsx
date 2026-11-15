import { type CognitionListResponse, type HiveTileResponse, HiveTileResponseSchema } from '@sapilume/core/control-center/hive-contract';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { commandErrorText } from '../api/command-error';
import { hiveClient } from '../api/hive-client';
import { ApiCommandError, ApiRequestTimeout } from '../api/transport';
import { PageHeader } from '../components/PageHeader';
import primitives from '../components/primitives.module.css';
import { globalReadState } from '../display-cache/global-read-state';
import {
  cacheProtection,
  cacheResponse,
  readCachedResponse,
  responseMatchesProtection,
  sameCacheIdentity,
  sameCacheProtection,
  type DisplayCacheProtection,
} from '../display-cache/read-model-cache';
import { sessionCacheRevision } from '../session/session-state';
import { useReadModelConvergence } from '../display-cache/use-read-model-convergence';
import { CognitionMocPanel } from '../features/cognition-hive/CognitionMocPanel';
import { HiveCanvas } from '../features/cognition-hive/HiveCanvas';
import {
  HIVE_TILE_RESPONSE_CELL_LIMIT,
  HIVE_TILE_RESPONSE_EDGE_LIMIT,
  hiveTileBatches,
  HiveTileBatchDrift,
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
interface TileSnapshot {
  readonly revision: string;
  readonly key: string;
  readonly protection: DisplayCacheProtection;
  readonly value: HiveTileResponse;
}

function retryableTileFailure(error: unknown): boolean {
  return (
    error instanceof HiveTileBatchDrift ||
    error instanceof ApiRequestTimeout ||
    error instanceof TypeError ||
    (error instanceof ApiCommandError && [502, 503, 504].includes(error.status) && error.code !== 'HIVE_TILE_RESPONSE_BUDGET_EXHAUSTED')
  );
}

export default function CognitionHivePage({ eyebrow, title, displayTitle }: PageEntryProps) {
  const { session } = useSession();
  const { resolvedTheme } = useUiPreferences();
  const { openInspector } = useInspector();
  const locale = session?.userControl.locale ?? 'en';
  const [tileSnapshot, setTile] = useState<TileSnapshot | null>(null);
  const [listSnapshot, setList] = useState<{ revision: string; value: CognitionListResponse } | null>(null);
  const [listErrorSnapshot, setListError] = useState<{ revision: string; value: unknown } | null>(null);
  const [errorSnapshot, setError] = useState<{ revision: string; value: unknown } | null>(null);
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: INITIAL_VIEWPORT.width / 2, y: INITIAL_VIEWPORT.height / 2 });
  const [viewport, setViewport] = useState<HiveViewport | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tileBusy, setTileBusy] = useState(false);
  const [listBusy, setListBusy] = useState(false);
  const listEpoch = useRef(0);
  const listRequest = useRef<AbortController | null>(null);
  const retainedTile = useRef<TileSnapshot | null>(null);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const retryAttempt = useRef({ identity: '', count: 0 });
  const [retry, setRetry] = useState<{ identity: string; delayMs: number } | null>(null);
  const cacheRevision = sessionCacheRevision(session, 'hive');
  const list = listSnapshot?.revision === cacheRevision ? listSnapshot.value : null;
  const listError = listErrorSnapshot?.revision === cacheRevision ? listErrorSnapshot.value : null;
  const error = errorSnapshot?.revision === cacheRevision ? errorSnapshot.value : null;
  const tileWindow = useMemo(() => (viewport === null ? null : visibleHiveTileWindow(viewport, scale, pan)), [viewport, scale, pan]);
  const tileKey = useMemo(() => (tileWindow === null ? null : hiveQueryKey(tileWindow)), [tileWindow]);
  const tile = tileSnapshot?.revision === cacheRevision && tileSnapshot.key === tileKey ? tileSnapshot.value : null;
  const renderedTileKey = tile === null ? null : tileSnapshot?.key;
  const tileIdentity = `${cacheRevision}:${tileKey ?? 'no-tile'}`;
  const retryDelay = retry?.identity === tileIdentity ? retry.delayMs : undefined;
  const convergence = useReadModelConvergence(
    error !== null ? 'FAILED' : retryDelay === undefined ? (tile?.readModel.readiness ?? null) : 'UPDATING',
    tileBusy,
    tileIdentity,
    retryDelay,
  );
  const listConvergence = useReadModelConvergence(listError !== null ? 'FAILED' : (list?.readModel.readiness ?? null), listBusy, cacheRevision);

  useEffect(() => {
    void convergence.revision;
    if (!convergence.visible || tileWindow === null || tileKey === null) {
      setTileBusy(false);
      return undefined;
    }
    const requestSession = sessionRef.current;
    if (requestSession === null) return undefined;
    const controller = new AbortController();
    let active = true;
    let confirmedProtection: DisplayCacheProtection | null = null;
    let protectionDrift = false;
    let responseLayout: number | null = null;
    if (retryAttempt.current.identity !== tileIdentity) retryAttempt.current = { identity: tileIdentity, count: 0 };
    const clearTile = () => {
      retainedTile.current = null;
      setTile(null);
    };
    const publish = (value: HiveTileResponse, protection: DisplayCacheProtection) => {
      const snapshot = { revision: cacheRevision, key: tileKey, value, protection };
      retainedTile.current = snapshot;
      setTile(snapshot);
    };
    setTileBusy(true);
    setError(null);
    void (async () => {
      try {
        const batches = hiveTileBatches(tileWindow);
        const cached = await readCachedResponse(HiveTileResponseSchema, 'hive', batches.map(hiveQueryKey), controller.signal);
        controller.signal.throwIfAborted();
        confirmedProtection = cached.protection;
        const requestedProtection = cacheProtection(requestSession, 'hive');
        if (!sameCacheIdentity(cached.protection, requestedProtection)) {
          clearTile();
          protectionDrift = true;
          controller.abort();
          throw new HiveTileBatchDrift('CUT');
        }
        if (retainedTile.current !== null && !sameCacheProtection(retainedTile.current.protection, cached.protection)) clearTile();
        if (cached.value !== null) {
          try {
            const complete = mergeHiveTileBatches(cached.value);
            if (responseMatchesProtection(complete, cached.protection)) publish(complete, cached.protection);
          } catch (failure) {
            if (!(failure instanceof HiveTileBatchDrift)) throw failure;
            if (failure.reason === 'LAYOUT') clearTile();
          }
        }
        const protection = cached.protection;
        const responses = await Promise.all(
          batches.map((batch) =>
            hiveClient
              .hiveTiles({ ...batch, limit: HIVE_TILE_RESPONSE_CELL_LIMIT, edgeLimit: HIVE_TILE_RESPONSE_EDGE_LIMIT }, controller.signal)
              .then((response) => {
                controller.signal.throwIfAborted();
                if (!responseMatchesProtection(response, protection)) {
                  clearTile();
                  // Record before aborting siblings: this lifecycle still needs a fresh confirmation.
                  protectionDrift = true;
                  controller.abort();
                  throw new HiveTileBatchDrift('CUT');
                }
                if (
                  (retainedTile.current !== null && retainedTile.current.value.layoutVersion !== response.layoutVersion) ||
                  (responseLayout !== null && responseLayout !== response.layoutVersion)
                )
                  clearTile();
                responseLayout ??= response.layoutVersion;
                return response;
              }),
          ),
        );
        controller.signal.throwIfAborted();
        const next = mergeHiveTileBatches(responses);
        publish(next, protection);
        retryAttempt.current.count = 0;
        setRetry(null);
        void Promise.all(
          responses.map((response, index) => cacheResponse(requestSession, 'hive', hiveQueryKey(batches[index]!), response, controller.signal)),
        ).catch(() => undefined);
      } catch (failure) {
        if (!active || (controller.signal.aborted && !protectionDrift)) return;
        if (confirmedProtection === null || (failure instanceof ApiCommandError && [401, 403].includes(failure.status))) clearTile();
        if (failure instanceof HiveTileBatchDrift && failure.reason === 'LAYOUT') clearTile();
        if (protectionDrift || retryableTileFailure(failure)) {
          const attempt = retryAttempt.current.count;
          retryAttempt.current.count = Math.min(3, attempt + 1);
          setRetry({ identity: tileIdentity, delayMs: 250 * 2 ** attempt });
        } else {
          setRetry(null);
          setError({ revision: cacheRevision, value: failure });
        }
        controller.abort();
      } finally {
        if (active) setTileBusy(false);
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [cacheRevision, convergence.revision, convergence.visible, tileIdentity, tileKey, tileWindow]);

  const loadList = useCallback(
    async (cursor?: string, signal?: AbortSignal) => {
      if (signal === undefined || signal.aborted) return;
      const epoch = listEpoch.current;
      setListError(null);
      setListBusy(true);
      try {
        const next = await hiveClient.cognitions({ cursor, limit: 100 }, signal);
        if (signal.aborted || epoch !== listEpoch.current) return;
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
        if (!signal.aborted && epoch === listEpoch.current) setListError({ revision: cacheRevision, value: failure });
      } finally {
        if (!signal.aborted && epoch === listEpoch.current) setListBusy(false);
      }
    },
    [cacheRevision],
  );
  useEffect(() => {
    void listConvergence.revision;
    listEpoch.current += 1;
    if (!listConvergence.visible) {
      setListBusy(false);
      return undefined;
    }
    const controller = new AbortController();
    listRequest.current = controller;
    void loadList(undefined, controller.signal);
    return () => {
      controller.abort();
      listRequest.current = null;
    };
  }, [listConvergence.revision, listConvergence.visible, loadList]);
  const cells = useMemo(() => tile?.cells ?? [], [tile]);
  const tileUpdating = (tileBusy || retryDelay !== undefined) && error === null;
  const readState = globalReadState({ data: tile, queryError: error, rowCount: cells.length });
  const listState = globalReadState({ data: list, queryError: listError, rowCount: list?.rows.length ?? 0 });
  const readModel = tile?.readModel ?? null;
  const rowsVisible = readState.kind === 'ready-data' || readState.kind === 'updating' || readState.kind === 'degraded';
  const listRowsVisible = listState.kind === 'ready-data' || listState.kind === 'updating' || listState.kind === 'degraded';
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
      <section
        className={space.hivePage}
        aria-label={title}
        aria-busy={readState.kind === 'loading' || readState.kind === 'updating' || tileBusy || retryDelay !== undefined}
        data-read-state={tileUpdating ? 'updating' : readState.kind}
        data-hive-requested-tile={tileKey ?? ''}
        data-hive-rendered-tile={renderedTileKey ?? ''}
      >
        {readModel === null ? null : (
          <SpaceDeliveryBanner
            kind="hive"
            locale={locale}
            visibleCount={cells.length}
            readiness={tileUpdating ? 'UPDATING' : readModel.readiness}
            backlogCount={readModel.backlogCount}
          />
        )}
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
        {readState.kind === 'ready-empty' && !tileUpdating ? <p role="status">{t('cognitionEmptyHive', locale)}</p> : null}
        {tileUpdating ? <p role="status">{t(tile === null ? 'hiveUpdatingView' : 'hiveRetainedView', locale)}</p> : null}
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
      </section>
      <section aria-label={t('hiveAccessibleList', locale)} aria-busy={listBusy} data-read-state={listState.kind}>
        <h2>{t('hiveAccessibleList', locale)}</h2>
        {listState.kind === 'failed' ? (
          <p role="alert">{typeof listState.error === 'string' ? listState.error : commandErrorText(listState.error, locale)}</p>
        ) : null}
        <ul className={space.accessibleList}>
          {(listRowsVisible ? (list?.rows ?? []) : []).map((cell) => (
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
          <button
            type="button"
            className={space.loadMore}
            disabled={listBusy || !listConvergence.visible}
            onClick={() => void loadList(list.nextCursor ?? undefined, listRequest.current?.signal)}
          >
            {t('cognitionLoadMore', locale)}
          </button>
        ) : null}
        {listBusy ? <p className={space.muted}>{t('cognitionLoading', locale)}</p> : null}
      </section>
      <CognitionMocPanel locale={locale} revision={cacheRevision} />
    </div>
  );
}
