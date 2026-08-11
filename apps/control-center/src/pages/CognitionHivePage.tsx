import { useEffect, useMemo, useRef, useState } from 'react';
import {
  HiveTileResponseSchema,
  type CognitionListResponse,
  type HiveTileResponse,
} from '@sapilume/core/control-center/hive-contract';
import { hiveClient } from '../api/hive-client';
import { commandErrorText } from '../api/command-error';
import { PageHeader } from '../components/PageHeader';
import { HiveCanvas } from '../features/cognition-hive/HiveCanvas';
import { SpaceDeliveryBanner } from '../features/cognition-space/SpaceDeliveryBanner';
import { centerHiveCell, fitHiveView, visibleHiveTileWindow, type HiveViewport } from '../features/cognition-hive/hive-viewport';
import space from '../features/cognition-space/cognition-space.module.css';
import { translate as t } from '../i18n';
import { useInspector } from '../inspector/InspectorProvider';
import { useSession } from '../session/SessionProvider';
import { useUiPreferences } from '../preferences/UiPreferencesProvider';
import {
  cacheResponse,
  readCachedResponse,
  sessionCacheRevision,
} from '../display-cache/read-model-cache';
import primitives from '../components/primitives.module.css';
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
  const [tile, setTile] = useState<HiveTileResponse | null>(null);
  const [list, setList] = useState<CognitionListResponse | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: INITIAL_VIEWPORT.width / 2, y: INITIAL_VIEWPORT.height / 2 });
  const [viewport, setViewport] = useState<HiveViewport | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [listBusy, setListBusy] = useState(false);
  const listEpoch = useRef(0);
  const cacheRevision = sessionCacheRevision(session, 'hive');
  const tileWindow = useMemo(
    () => viewport === null ? null : visibleHiveTileWindow(viewport, scale, pan),
    [viewport, scale, pan],
  );
  const tileKey = useMemo(() => tileWindow === null ? null : hiveQueryKey(tileWindow), [tileWindow]);

  useEffect(() => {
    if (tileWindow === null || tileKey === null) return undefined;
    const controller = new AbortController();
    let active = true;
    setError(null);
    void (async () => {
      try {
        if (session !== null) {
          const cached = await readCachedResponse(HiveTileResponseSchema, 'hive', tileKey)
            .catch(() => null);
          if (active && cached !== null) setTile(cached.value);
        }
        const next = await hiveClient.hiveTiles(
          { ...tileWindow, limit: 1200, edgeLimit: 2400 },
          controller.signal,
        );
        if (!active) return;
        setTile(next);
        if (session !== null) void cacheResponse(session, 'hive', tileKey, next).catch(() => undefined);
      } catch (failure) {
        if (active && !controller.signal.aborted) setError(failure);
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [tileKey, cacheRevision]);

  const loadList = async (cursor?: string, signal?: AbortSignal) => {
    const epoch = listEpoch.current;
    setListBusy(true);
    try {
      const next = await hiveClient.cognitions({ cursor, limit: 100 }, signal);
      if (epoch !== listEpoch.current) return;
      setList((current) => cursor === undefined
        ? next
        : { ...next, rows: [...(current?.rows ?? []), ...next.rows] });
    } catch (failure) {
      if (!signal?.aborted && epoch === listEpoch.current) setError(failure);
    } finally {
      if (epoch === listEpoch.current) setListBusy(false);
    }
  };
  useEffect(() => {
    listEpoch.current += 1;
    const controller = new AbortController();
    void loadList(undefined, controller.signal);
    return () => controller.abort();
  }, [cacheRevision]);

  const cells = useMemo(() => tile?.cells ?? [], [tile]);
  const readModel = tile?.readModel ?? list?.readModel ?? {
    schemaVersion: 1 as const,
    ownerWatermark: 0,
    latestWrittenOwnerWatermark: 0,
    displayCacheGeneration: 0,
    permissionGeneration: 0,
    deletionGeneration: 0,
    readiness: 'UPDATING' as const,
    backlogCount: 0,
    lastErrorCode: null,
  };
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
      <SpaceDeliveryBanner kind="hive" locale={locale} visibleCount={cells.length} readiness={readModel.readiness} backlogCount={readModel.backlogCount} />
      <section className={space.hivePage} aria-label={title}>
        <div className={space.hiveTools}>
          <button type="button" onClick={() => setScale((value) => Math.max(0.8, value - 0.15))}>{t('hiveZoomOut', locale)}</button>
          <button type="button" onClick={() => setScale((value) => Math.min(2.4, value + 0.15))}>{t('hiveZoomIn', locale)}</button>
          <button type="button" onClick={fit}>{t('hiveFit', locale)}</button>
          {selectedId === null ? null : <button type="button" onClick={() => {
            const selected = cells.find((cell) => cell.cognitionId === selectedId);
            if (selected !== undefined) setPan(centerHiveCell(selected, viewport ?? INITIAL_VIEWPORT, scale));
          }}>{t('hiveReturnSelection', locale)}</button>}
        </div>
        {error !== null ? <p role="alert">{commandErrorText(error, locale)}</p> : null}
        {readModel.readiness === 'FAILED' ? <p role="alert">{readModel.lastErrorCode}</p> : null}
        <HiveCanvas
          cells={cells}
          edges={tile?.edges ?? []}
          scale={scale}
          pan={pan}
          selectedId={selectedId}
          ariaLabel={t('hiveCanvasLabel', locale)}
          busy={tile === null}
          onPan={setPan}
          onZoom={(delta) => setScale((value) => Math.max(0.8, Math.min(2.4, value + delta)))}
          onSelect={select}
          onViewportChange={setViewport}
          theme={resolvedTheme}
        />
        {(tile?.edgeWindow.omissionReasons.length ?? 0) > 0
          ? <p className={space.muted} role="status">{t('hiveRelationshipSummary', locale)}</p>
          : null}
        {tile === null
          ? <p>{t('cognitionLoading', locale)}</p>
          : readModel.readiness === 'CURRENT' && cells.length === 0
            ? <p>{t('cognitionEmptyHive', locale)}</p>
            : null}
        <section aria-label={t('hiveAccessibleList', locale)}>
          <h2>{t('hiveAccessibleList', locale)}</h2>
          <ul className={space.accessibleList}>
            {(list?.rows ?? []).map((cell) => (
              <li key={cell.cognitionId}>
                <button
                  type="button"
                  className={`${space.listButton} ${cell.cognitionId === selectedId ? space.selected : ''}`}
                  aria-pressed={cell.cognitionId === selectedId}
                  onClick={(event) => select(cell.cognitionId, event.currentTarget)}
                >{cell.title} · {cell.cognitionType}</button>
              </li>
            ))}
          </ul>
          {list?.nextCursor ? <button type="button" className={space.loadMore} disabled={listBusy} onClick={() => void loadList(list.nextCursor ?? undefined)}>{t('cognitionLoadMore', locale)}</button> : null}
          {listBusy ? <p className={space.muted}>{t('cognitionLoading', locale)}</p> : null}
        </section>
      </section>
    </div>
  );
}
