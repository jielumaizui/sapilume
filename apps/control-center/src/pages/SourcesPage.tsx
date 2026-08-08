import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  SourceLibraryChangesResponse,
  SourceLibraryResponse,
} from '@sapilume/core/control-center-contract';
import { controlCenterClient } from '../api/control-center-client';
import { commandErrorText } from '../api/command-error';
import { PageHeader } from '../components/PageHeader';
import { VirtualWindow } from '../components/VirtualWindow';
import { SpaceDeliveryBanner } from '../features/cognition-space/SpaceDeliveryBanner';
import { displayCache } from '../display-cache/indexed-display-cache';
import space from '../features/cognition-space/cognition-space.module.css';
import { translate as t } from '../i18n';
import { useInspector } from '../inspector/InspectorProvider';
import { useSession } from '../session/SessionProvider';
import primitives from '../components/primitives.module.css';
import type { PageEntryProps } from './page-entry';

function mergeSourceChanges(
  cached: SourceLibraryResponse,
  delta: SourceLibraryChangesResponse,
): SourceLibraryResponse {
  const rows = new Map(cached.rows.map((row) => [row.sourceId, row] as const));
  for (const change of delta.changes) {
    if (change.row === null) rows.delete(change.sourceId);
    else rows.set(change.sourceId, change.row);
  }
  return {
    ...cached,
    rows: [...rows.values()].sort(
      (left, right) => right.receivedAtMs - left.receivedAtMs || right.sourceId.localeCompare(left.sourceId),
    ),
    readModel: delta.readModel,
  };
}

export default function SourcesPage({ eyebrow, title, displayTitle }: PageEntryProps) {
  const { session } = useSession();
  const { openInspector } = useInspector();
  const locale = session?.userControl.locale ?? 'en';
  const projectId = session?.userControl.defaultProjectId ?? null;
  const [kind, setKind] = useState<'AGENT_CONVERSATION' | 'MANUAL_FILE' | ''>('');
  const [coverage, setCoverage] = useState<'WAITING' | 'PROCESSED' | 'FAILED' | ''>('');
  const [data, setData] = useState<SourceLibraryResponse | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [busy, setBusy] = useState(false);
  const requestEpoch = useRef(0);

  const load = async (
    cursor: string | undefined,
    signal: AbortSignal | undefined,
    cacheVersion: { permissionGeneration: number; deletionGeneration: number } | null,
  ) => {
    if (projectId === null) return;
    const epoch = requestEpoch.current;
    setBusy(true);
    setError(null);
    try {
      const next = await controlCenterClient.sources({
        projectId,
        cursor,
        sourceKind: kind || undefined,
        coverageState: coverage || undefined,
      }, signal);
      if (epoch !== requestEpoch.current) return;
      setData((current) => cursor === undefined
        ? next
        : { ...next, rows: [...(current?.rows ?? []), ...next.rows] });
      // Only the unfiltered bounded first page is a reusable collection cache.
      // A later cursor page must never replace the latest pointer.
      if (cursor === undefined && kind === '' && coverage === '' && cacheVersion !== null) {
        await displayCache.write({
          installation: window.location.host,
          projectId,
          space: 'sources',
          schemaVersion: next.readModel.schemaVersion,
          watermark: next.readModel.watermark,
          permissionGeneration: cacheVersion.permissionGeneration,
          deletionGeneration: cacheVersion.deletionGeneration,
          layoutVersion: null,
          queryKey: null,
        }, next);
      }
    } catch (failure) {
      if (signal?.aborted || epoch !== requestEpoch.current) return;
      setError(() => failure);
    } finally {
      if (epoch === requestEpoch.current) setBusy(false);
    }
  };

  useEffect(() => {
    requestEpoch.current += 1;
    setData(null);
    if (projectId === null) return;
    const controller = new AbortController();
    const epoch = requestEpoch.current;
    let active = true;
    void (async () => {
      setBusy(true);
      setError(null);
      try {
        // The version is authoritative and is fetched before IndexedDB can
        // render. Local data never gets to decide whether it is eligible.
        const version = await controlCenterClient.displayCacheVersion(projectId, controller.signal);
        if (!active || epoch !== requestEpoch.current) return;
        if (kind === '' && coverage === '') {
          const cached = await displayCache.readLatest<SourceLibraryResponse>({
            installation: window.location.host,
            projectId,
            space: 'sources',
          });
          const eligible =
            cached !== null &&
            cached.key.schemaVersion === 2 &&
            cached.key.queryKey === null &&
            cached.key.permissionGeneration === version.permissionGeneration &&
            cached.key.deletionGeneration === version.deletionGeneration;
          if (eligible && cached !== null) {
            setData(cached.value);
            const delta = await controlCenterClient.sourceChanges(
              projectId,
              cached.key.watermark,
              controller.signal,
            );
            if (!active || epoch !== requestEpoch.current) return;
            const merged = mergeSourceChanges(cached.value, delta);
            setData(merged);
            await displayCache.write({
              installation: window.location.host,
              projectId,
              space: 'sources',
              schemaVersion: delta.readModel.schemaVersion,
              watermark: delta.watermark,
              permissionGeneration: version.permissionGeneration,
              deletionGeneration: version.deletionGeneration,
              layoutVersion: null,
              queryKey: null,
            }, merged);
            // A nonempty delta gets an immediate merged render, then a bounded
            // first-page reconciliation for cursor correctness. An unchanged
            // cache performs no full collection fetch.
            if (delta.changes.length === 0) return;
          }
        }
        await load(undefined, controller.signal, version);
      } catch (failure) {
        if (!controller.signal.aborted && epoch === requestEpoch.current) {
          setError(() => failure);
        }
      } finally {
        if (epoch === requestEpoch.current) setBusy(false);
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [projectId, kind, coverage]);
  const rows = useMemo(() => data?.rows ?? [], [data]);
  if (session === null) return null;
  return (
    <div className={primitives.pageStack} data-page-stack>
      <PageHeader eyebrow={eyebrow} title={title} displayTitle={displayTitle} description={t('sourcesDescription', locale)} />
      <SpaceDeliveryBanner kind="sources" locale={locale} visibleCount={rows.length} pendingReceipts={data?.readModel.pendingReceipts ?? 0} />
      {projectId === null ? <p>{t('cognitionProjectRequired', locale)}</p> : (
        <section className={space.layout} aria-label={title}>
          <aside className={space.rail}>
            <div className={space.filters}>
              <label>
                <span className={space.muted}>{t('sourcesTitle', locale)}</span>
                <select value={kind} onChange={(event) => setKind(event.target.value as typeof kind)}>
                  <option value="">{t('sourcesTitle', locale)}</option>
                  <option value="AGENT_CONVERSATION">{t('sourceConversation', locale)}</option>
                  <option value="MANUAL_FILE">{t('sourceFile', locale)}</option>
                </select>
              </label>
              <label>
                <span className={space.muted}>{t('sourceCoverageFilter', locale)}</span>
                <select value={coverage} onChange={(event) => setCoverage(event.target.value as typeof coverage)}>
                  <option value="">{t('sourceCoverageAll', locale)}</option>
                  <option value="WAITING">{t('sourceWaiting', locale)}</option>
                  <option value="PROCESSED">{t('sourceProcessed', locale)}</option>
                  <option value="FAILED">{t('sourceFailed', locale)}</option>
                </select>
              </label>
            </div>
            {data !== null && data.readModel.pendingReceipts > 0 ? <p className={space.muted}>{t('readModelUpdating', locale)}</p> : null}
          </aside>
          <div className={space.stage}>
            {error !== null ? <p role="alert">{commandErrorText(error, locale)}</p> : null}
            {rows.length === 0 && !busy ? <p>{t('cognitionEmptySources', locale)}</p> : null}
            <VirtualWindow
              items={rows}
              rowHeight={92}
              viewportHeight={520}
              itemKey={(row) => row.sourceId}
              renderRow={(row) => (
                <button
                  type="button"
                  className={space.rowButton}
                  onClick={(event) => openInspector({ kind: 'source', id: row.sourceId }, event.currentTarget)}
                >
                  <strong>{row.sourceKind === 'MANUAL_FILE' ? t('sourceFile', locale) : t('sourceConversation', locale)}</strong>
                  <span className={space.rowMeta}>{new Date(row.receivedAtMs).toLocaleString(locale)} · {row.latestRevisionKind}</span>
                  <span className={space.rowMeta}>
                    {t(row.coverageState === 'PROCESSED' ? 'sourceProcessed' : row.coverageState === 'FAILED' ? 'sourceFailed' : 'sourceWaiting', locale)}
                    {' · '}{t('sourceEvidenceCount', locale).replace('{count}', String(row.evidenceSpanCount))}
                    {' · '}{t('sourceReferencedCount', locale).replace('{count}', String(row.referencedOperationCount))}
                  </span>
                </button>
              )}
            />
            {data?.nextCursor !== null && data?.nextCursor !== undefined ? (
              <button className={space.loadMore} type="button" disabled={busy} onClick={() => void load(data.nextCursor ?? undefined, undefined, null)}>{t('cognitionLoadMore', locale)}</button>
            ) : null}
            {busy ? <p className={space.muted}>{t('cognitionLoading', locale)}</p> : null}
          </div>
        </section>
      )}
    </div>
  );
}
