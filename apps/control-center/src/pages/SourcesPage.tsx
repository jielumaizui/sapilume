import { useEffect, useMemo, useRef, useState } from 'react';
import type { SourceLibraryResponse } from '@sapilume/core/control-center-contract';
import { controlCenterClient } from '../api/control-center-client';
import { commandErrorText } from '../api/command-error';
import { PageHeader } from '../components/PageHeader';
import { VirtualWindow } from '../components/VirtualWindow';
import { displayCache } from '../display-cache/indexed-display-cache';
import space from '../features/cognition-space/cognition-space.module.css';
import { translate as t } from '../i18n';
import { useInspector } from '../inspector/InspectorProvider';
import { useSession } from '../session/SessionProvider';
import primitives from '../components/primitives.module.css';
import type { PageEntryProps } from './page-entry';

function permissionGeneration(dataUses: readonly { generation: number }[]): number {
  return Math.max(0, ...dataUses.map((item) => item.generation));
}

export default function SourcesPage({ eyebrow, title }: PageEntryProps) {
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
  const currentPermissionGeneration = permissionGeneration(session?.dataUses ?? []);

  const load = async (cursor?: string, signal?: AbortSignal) => {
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
      setData((current) => cursor === undefined ? next : { ...next, rows: [...(current?.rows ?? []), ...next.rows] });
      await displayCache.write({
        installation: window.location.host,
        projectId,
        space: 'sources',
        schemaVersion: next.readModel.schemaVersion,
        watermark: next.readModel.watermark,
        permissionGeneration: currentPermissionGeneration,
        deletionGeneration: 0,
        layoutVersion: null,
      }, next);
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
    let active = true;
    if (kind === '' && coverage === '') {
      void displayCache.readLatest<SourceLibraryResponse>({
        installation: window.location.host,
        projectId,
        space: 'sources',
      }).then((cached) => {
        if (
          active && cached !== null && cached.key.schemaVersion === 1 &&
          cached.key.permissionGeneration === currentPermissionGeneration && cached.key.deletionGeneration === 0
        ) {
          setData((current) => current ?? cached.value);
        }
      });
    }
    void load(undefined, controller.signal);
    return () => {
      active = false;
      controller.abort();
    };
  }, [projectId, kind, coverage, currentPermissionGeneration]);
  const rows = useMemo(() => data?.rows ?? [], [data]);
  if (session === null) return null;
  return (
    <div className={primitives.pageStack} data-page-stack>
      <PageHeader eyebrow={eyebrow} title={title} description={t('sourcesDescription', locale)} />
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
              <button className={space.loadMore} type="button" disabled={busy} onClick={() => void load(data.nextCursor ?? undefined)}>{t('cognitionLoadMore', locale)}</button>
            ) : null}
            {busy ? <p className={space.muted}>{t('cognitionLoading', locale)}</p> : null}
          </div>
        </section>
      )}
    </div>
  );
}
