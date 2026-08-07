import { useEffect, useMemo, useRef, useState } from 'react';
import type { CognitionListResponse, HiveTileResponse } from '@sapilume/core/control-center-contract';
import { controlCenterClient } from '../api/control-center-client';
import { commandErrorText } from '../api/command-error';
import { PageHeader } from '../components/PageHeader';
import { displayCache } from '../display-cache/indexed-display-cache';
import { HiveCanvas } from '../features/cognition-hive/HiveCanvas';
import { centerHiveCell, fitHiveView, visibleHiveTileWindow, type HiveViewport } from '../features/cognition-hive/hive-viewport';
import space from '../features/cognition-space/cognition-space.module.css';
import { translate as t } from '../i18n';
import { useInspector } from '../inspector/InspectorProvider';
import { useSession } from '../session/SessionProvider';
import primitives from '../components/primitives.module.css';
import type { PageEntryProps } from './page-entry';

function permissionGeneration(dataUses: readonly { generation: number }[]): number {
  return Math.max(0, ...dataUses.map((item) => item.generation));
}

const INITIAL_VIEWPORT: HiveViewport = { width: 760, height: 520 };

export default function CognitionHivePage({ eyebrow, title }: PageEntryProps) {
  const { session } = useSession();
  const { openInspector } = useInspector();
  const locale = session?.userControl.locale ?? 'en';
  const projectId = session?.userControl.defaultProjectId ?? null;
  const [tile, setTile] = useState<HiveTileResponse | null>(null);
  const [list, setList] = useState<CognitionListResponse | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: INITIAL_VIEWPORT.width / 2, y: INITIAL_VIEWPORT.height / 2 });
  const [viewport, setViewport] = useState<HiveViewport>(INITIAL_VIEWPORT);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [listBusy, setListBusy] = useState(false);
  const listEpoch = useRef(0);
  const currentPermissionGeneration = permissionGeneration(session?.dataUses ?? []);
  const tileWindow = useMemo(
    () => visibleHiveTileWindow(viewport, scale, pan),
    [viewport, scale, pan],
  );

  useEffect(() => {
    setTile(null);
    setList(null);
    setSelectedId(null);
    setError(null);
    listEpoch.current += 1;
    if (projectId === null) return undefined;
    let active = true;
    void displayCache.readLatest<HiveTileResponse>({
      installation: window.location.host,
      projectId,
      space: 'hive',
    }).then((cached) => {
      if (
        active && cached !== null && cached.key.schemaVersion === 1 &&
        cached.key.permissionGeneration === currentPermissionGeneration && cached.key.deletionGeneration === 0
      ) {
        setTile((current) => current ?? cached.value);
      }
    });
    return () => {
      active = false;
    };
  }, [projectId, currentPermissionGeneration]);

  useEffect(() => {
    if (projectId === null) return undefined;
    const controller = new AbortController();
    setError(null);
    void controlCenterClient.hiveTiles({ projectId, ...tileWindow, limit: 1200 }, controller.signal).then(async (nextTile) => {
      setTile(nextTile);
      await displayCache.write({
        installation: window.location.host,
        projectId,
        space: 'hive',
        schemaVersion: nextTile.readModel.schemaVersion,
        watermark: nextTile.readModel.watermark,
        permissionGeneration: currentPermissionGeneration,
        deletionGeneration: 0,
        layoutVersion: nextTile.layoutVersion,
      }, nextTile);
    }, (failure) => !controller.signal.aborted && setError(failure));
    return () => controller.abort();
  }, [
    projectId,
    currentPermissionGeneration,
    tileWindow.minTileQ,
    tileWindow.maxTileQ,
    tileWindow.minTileR,
    tileWindow.maxTileR,
  ]);

  const loadList = async (cursor?: string, signal?: AbortSignal) => {
    if (projectId === null) return;
    const epoch = listEpoch.current;
    setListBusy(true);
    try {
      const next = await controlCenterClient.cognitions({ projectId, cursor, limit: 100 }, signal);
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
  }, [projectId, currentPermissionGeneration]);

  const cells = useMemo(() => tile?.cells ?? [], [tile]);
  const select = (cognitionId: string, target: HTMLElement) => {
    setSelectedId(cognitionId);
    openInspector({ kind: 'cognition', id: cognitionId }, target);
  };
  const fit = () => {
    const view = fitHiveView(cells, viewport);
    setScale(view.scale);
    setPan(view.pan);
  };
  if (session === null) return null;
  return (
    <div className={primitives.pageStack} data-page-stack>
      <PageHeader eyebrow={eyebrow} title={title} description={t('hiveDescription', locale)} />
      {projectId === null ? <p>{t('cognitionProjectRequired', locale)}</p> : (
        <section className={space.hivePage} aria-label={title}>
          <div className={space.hiveTools}>
            <button type="button" onClick={() => setScale((value) => Math.max(0.8, value - 0.15))}>{t('hiveZoomOut', locale)}</button>
            <button type="button" onClick={() => setScale((value) => Math.min(2.4, value + 0.15))}>{t('hiveZoomIn', locale)}</button>
            <button type="button" onClick={fit}>{t('hiveFit', locale)}</button>
            {selectedId === null ? null : <button type="button" onClick={() => {
              const selected = cells.find((cell) => cell.cognitionId === selectedId);
              if (selected !== undefined) setPan(centerHiveCell(selected, viewport, scale));
            }}>{t('hiveReturnSelection', locale)}</button>}
            {tile !== null && tile.readModel.pendingReceipts > 0 ? <span className={space.muted}>{t('readModelUpdating', locale)}</span> : null}
          </div>
          {error !== null ? <p role="alert">{commandErrorText(error, locale)}</p> : null}
          {tile === null ? <p>{t('cognitionLoading', locale)}</p> : cells.length === 0 ? <p>{t('cognitionEmptyHive', locale)}</p> : (
            <HiveCanvas cells={cells} edges={tile.edges} scale={scale} pan={pan} selectedId={selectedId} ariaLabel={t('hiveCanvasLabel', locale)} onPan={setPan} onZoom={(delta) => setScale((value) => Math.max(0.8, Math.min(2.4, value + delta)))} onSelect={select} onViewportChange={setViewport} />
          )}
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
