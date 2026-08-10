import { useEffect, useMemo, useRef, useState } from 'react';
import type { CognitionListResponse, HiveTileResponse } from '@sapilume/core/control-center/hive-contract';
import { hiveClient } from '../api/hive-client';
import { sourcesClient } from '../api/sources-client';
import { commandErrorText } from '../api/command-error';
import { PageHeader } from '../components/PageHeader';
import { displayCache } from '../display-cache/indexed-display-cache';
import { HiveCanvas } from '../features/cognition-hive/HiveCanvas';
import { SpaceDeliveryBanner } from '../features/cognition-space/SpaceDeliveryBanner';
import { centerHiveCell, fitHiveView, visibleHiveTileWindow, type HiveViewport } from '../features/cognition-hive/hive-viewport';
import space from '../features/cognition-space/cognition-space.module.css';
import { translate as t } from '../i18n';
import { useInspector } from '../inspector/InspectorProvider';
import { useSession } from '../session/SessionProvider';
import { useUiPreferences } from '../preferences/UiPreferencesProvider';
import primitives from '../components/primitives.module.css';
import type { PageEntryProps } from './page-entry';

const INITIAL_VIEWPORT: HiveViewport = { width: 760, height: 520 };

function hiveQueryKey(input: {
  minTileQ: number;
  maxTileQ: number;
  minTileR: number;
  maxTileR: number;
}): string {
  return [input.minTileQ, input.maxTileQ, input.minTileR, input.maxTileR].join(':');
}

export default function CognitionHivePage({ eyebrow, title, displayTitle }: PageEntryProps) {
  const { session } = useSession();
  const { resolvedTheme } = useUiPreferences();
  const { openInspector } = useInspector();
  const locale = session?.userControl.locale ?? 'en';
  const projectId = session?.userControl.defaultProjectId ?? null;
  const [tile, setTile] = useState<HiveTileResponse | null>(null);
  const [list, setList] = useState<CognitionListResponse | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: INITIAL_VIEWPORT.width / 2, y: INITIAL_VIEWPORT.height / 2 });
  // The tile key must describe the physical canvas, not a guessed fallback.
  // Rendering the empty canvas first lets ResizeObserver provide that fact
  // before any tile request. Otherwise a reload fetches a 760px fallback tile
  // and immediately fetches the real viewport tile again.
  const [viewport, setViewport] = useState<HiveViewport | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [listBusy, setListBusy] = useState(false);
  const listEpoch = useRef(0);
  const tileWindow = useMemo(
    () => viewport === null ? null : visibleHiveTileWindow(viewport, scale, pan),
    [viewport, scale, pan],
  );
  const tileKey = useMemo(() => tileWindow === null ? null : hiveQueryKey(tileWindow), [tileWindow]);

  useEffect(() => {
    setTile(null);
    setList(null);
    setSelectedId(null);
    setError(null);
    listEpoch.current += 1;
  }, [projectId]);

  useEffect(() => {
    if (projectId === null || tileWindow === null || tileKey === null) return undefined;
    const requestWindow = tileWindow;
    const controller = new AbortController();
    let active = true;
    void (async () => {
      setError(null);
      try {
        // The local cache cannot decide eligibility. Read it concurrently with
        // the fresh server authority stamp so a long-lived session never
        // accepts a projection after a revoke or deletion generation change.
        const [version, cached] = await Promise.all([
          sourcesClient.displayCacheVersion(projectId, controller.signal),
          displayCache.readLatest<HiveTileResponse>({
            installation: window.location.host,
            projectId,
            space: 'hive',
            queryKey: tileKey,
          }),
        ]);
        if (!active) return;
        const eligible =
          cached !== null &&
          cached.key.schemaVersion === 2 &&
          cached.key.queryKey === tileKey &&
          cached.key.permissionGeneration === version.permissionGeneration &&
          cached.key.deletionGeneration === version.deletionGeneration;
        if (eligible && cached !== null) {
          setTile(cached.value);
          const delta = await hiveClient.hiveChanges(
            projectId,
            cached.key.watermark,
            controller.signal,
          );
          if (!active) return;
          if (delta.changes.length === 0) {
            const unchanged = { ...cached.value, readModel: delta.readModel };
            setTile(unchanged);
            await displayCache.write({
              installation: window.location.host,
              projectId,
              space: 'hive',
              schemaVersion: delta.readModel.schemaVersion,
              watermark: delta.watermark,
              permissionGeneration: version.permissionGeneration,
              deletionGeneration: version.deletionGeneration,
              layoutVersion: unchanged.layoutVersion,
              queryKey: tileKey,
            }, unchanged);
            return;
          }
          // A delta anywhere in the Project can move deterministic layout
          // coordinates, so reconcile only this visible bounded tile.
        }
        const nextTile = await hiveClient.hiveTiles(
          { projectId, ...requestWindow, limit: 1200 },
          controller.signal,
        );
        if (!active) return;
        setTile(nextTile);
        await displayCache.write({
          installation: window.location.host,
          projectId,
          space: 'hive',
          schemaVersion: nextTile.readModel.schemaVersion,
          watermark: nextTile.readModel.watermark,
          permissionGeneration: version.permissionGeneration,
          deletionGeneration: version.deletionGeneration,
          layoutVersion: nextTile.layoutVersion,
          queryKey: tileKey,
        }, nextTile);
      } catch (failure) {
        if (!controller.signal.aborted && active) setError(failure);
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [
    projectId,
    tileKey,
  ]);

  const loadList = async (cursor?: string, signal?: AbortSignal) => {
    if (projectId === null) return;
    const epoch = listEpoch.current;
    setListBusy(true);
    try {
      const next = await hiveClient.cognitions({ projectId, cursor, limit: 100 }, signal);
      if (epoch !== listEpoch.current) return;
      setList((current) => cursor === undefined ? next : { ...next, rows: [...(current?.rows ?? []), ...next.rows] });
    } catch (failure) {
      if (!signal?.aborted && epoch === listEpoch.current) setError(failure);
    } finally {
      if (epoch === listEpoch.current) setListBusy(false);
    }
  };

  useEffect(() => {
    if (projectId === null) return undefined;
    const controller = new AbortController();
    void loadList(undefined, controller.signal);
    return () => controller.abort();
  }, [projectId]);

  const cells = useMemo(() => tile?.cells ?? [], [tile]);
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
      <SpaceDeliveryBanner kind="hive" locale={locale} visibleCount={cells.length} pendingReceipts={tile?.readModel.pendingReceipts ?? 0} />
      {projectId === null ? <p>{t('cognitionProjectRequired', locale)}</p> : (
        <section className={space.hivePage} aria-label={title}>
          <div className={space.hiveTools}>
            <button type="button" onClick={() => setScale((value) => Math.max(0.8, value - 0.15))}>{t('hiveZoomOut', locale)}</button>
            <button type="button" onClick={() => setScale((value) => Math.min(2.4, value + 0.15))}>{t('hiveZoomIn', locale)}</button>
            <button type="button" onClick={fit}>{t('hiveFit', locale)}</button>
            {selectedId === null ? null : <button type="button" onClick={() => {
              const selected = cells.find((cell) => cell.cognitionId === selectedId);
              if (selected !== undefined) setPan(centerHiveCell(selected, viewport ?? INITIAL_VIEWPORT, scale));
            }}>{t('hiveReturnSelection', locale)}</button>}
            {tile !== null && tile.readModel.pendingReceipts > 0 ? <span className={space.muted}>{t('readModelUpdating', locale)}</span> : null}
          </div>
          {error !== null ? <p role="alert">{commandErrorText(error, locale)}</p> : null}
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
          {tile === null ? <p>{t('cognitionLoading', locale)}</p> : cells.length === 0 ? <p>{t('cognitionEmptyHive', locale)}</p> : null}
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
                  >{cell.title} · {cell.cognitionType} · {cell.effectiveScope}</button>
                </li>
              ))}
            </ul>
            {list?.nextCursor !== null && list?.nextCursor !== undefined ? (
              <button type="button" className={space.loadMore} disabled={listBusy} onClick={() => void loadList(list.nextCursor ?? undefined)}>{t('cognitionLoadMore', locale)}</button>
            ) : null}
            {listBusy ? <p className={space.muted}>{t('cognitionLoading', locale)}</p> : null}
          </section>
        </section>
      )}
    </div>
  );
}
