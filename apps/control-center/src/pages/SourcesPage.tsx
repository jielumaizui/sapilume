import { useEffect, useMemo, useRef, useState } from 'react';
import type { SourceLibraryResponse } from '@sapilume/core/control-center/sources-contract';
import { sourcesClient } from '../api/sources-client';
import { commandErrorText } from '../api/command-error';
import { PageHeader } from '../components/PageHeader';
import { VirtualWindow } from '../components/VirtualWindow';
import { SpaceDeliveryBanner } from '../features/cognition-space/SpaceDeliveryBanner';
import space from '../features/cognition-space/cognition-space.module.css';
import { translate as t } from '../i18n';
import { useInspector } from '../inspector/InspectorProvider';
import { useSession } from '../session/SessionProvider';
import { displayCache } from '../display-cache/indexed-display-cache';
import primitives from '../components/primitives.module.css';
import type { PageEntryProps } from './page-entry';

export default function SourcesPage({ eyebrow, title, displayTitle }: PageEntryProps) {
  const { session } = useSession();
  const { openInspector } = useInspector();
  const locale = session?.userControl.locale ?? 'en';
  const [kind, setKind] = useState<'AGENT_CONVERSATION' | 'FILE' | 'VERIFIED_OBSERVATION' | 'USER_COMMAND' | ''>('');
  const [coverage, setCoverage] = useState<'WAITING' | 'PROCESSED' | 'FAILED' | ''>('');
  const [data, setData] = useState<SourceLibraryResponse | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [busy, setBusy] = useState(false);
  const requestEpoch = useRef(0);

  const load = async (cursor?: string, signal?: AbortSignal) => {
    const epoch = requestEpoch.current;
    setBusy(true);
    setError(null);
    try {
      const next = await sourcesClient.sources({
        cursor,
        sourceKind: kind || undefined,
        coverageState: coverage || undefined,
      }, signal);
      if (epoch !== requestEpoch.current) return;
      if (cursor === undefined && session !== null) {
        void displayCache.write({
          installation: session.controlCenterAddress,
          userId: session.userControl.userId,
          space: 'sources',
          schemaVersion: next.readModel.schemaVersion,
          watermark: next.readModel.ownerWatermark,
          layoutVersion: null,
          queryKey: `${kind || 'all'}:${coverage || 'all'}`,
        }, next).catch(() => undefined);
      }
      setData((current) => cursor === undefined
        ? next
        : { ...next, rows: [...(current?.rows ?? []), ...next.rows] });
    } catch (failure) {
      if (!signal?.aborted && epoch === requestEpoch.current) setError(failure);
    } finally {
      if (epoch === requestEpoch.current) setBusy(false);
    }
  };

  useEffect(() => {
    requestEpoch.current += 1;
    setData(null);
    const controller = new AbortController();
    void load(undefined, controller.signal);
    return () => controller.abort();
  }, [kind, coverage]);
  const rows = useMemo(() => data?.rows ?? [], [data]);
  const readModel = data?.readModel ?? {
    schemaVersion: 1 as const,
    ownerWatermark: 0,
    readiness: 'UPDATING' as const,
    backlogCount: 0,
    lastErrorCode: null,
  };
  if (session === null) return null;
  return (
    <div className={primitives.pageStack} data-page-stack>
      <PageHeader eyebrow={eyebrow} title={title} displayTitle={displayTitle} description={t('sourcesDescription', locale)} />
      <SpaceDeliveryBanner kind="sources" locale={locale} visibleCount={rows.length} readiness={readModel.readiness} backlogCount={readModel.backlogCount} />
      <section className={space.layout} aria-label={title}>
        <aside className={space.rail}>
          <div className={space.filters}>
            <label><span className={space.muted}>{t('sourcesTitle', locale)}</span>
              <select value={kind} onChange={(event) => setKind(event.target.value as typeof kind)}>
                <option value="">{t('sourcesTitle', locale)}</option>
                <option value="AGENT_CONVERSATION">{t('sourceConversation', locale)}</option>
                <option value="FILE">{t('sourceFile', locale)}</option>
                <option value="VERIFIED_OBSERVATION">Verified observation</option>
                <option value="USER_COMMAND">User command</option>
              </select>
            </label>
            <label><span className={space.muted}>{t('sourceCoverageFilter', locale)}</span>
              <select value={coverage} onChange={(event) => setCoverage(event.target.value as typeof coverage)}>
                <option value="">{t('sourceCoverageAll', locale)}</option>
                <option value="WAITING">{t('sourceWaiting', locale)}</option>
                <option value="PROCESSED">{t('sourceProcessed', locale)}</option>
                <option value="FAILED">{t('sourceFailed', locale)}</option>
              </select>
            </label>
          </div>
        </aside>
        <div className={space.stage}>
          {error !== null ? <p role="alert">{commandErrorText(error, locale)}</p> : null}
          {readModel.readiness === 'FAILED' ? <p role="alert">{readModel.lastErrorCode}</p> : null}
          {rows.length === 0 && !busy ? <p>{t('cognitionEmptySources', locale)}</p> : null}
          <VirtualWindow
            items={rows}
            rowHeight={92}
            viewportHeight={520}
            itemKey={(row) => row.sourceId}
            renderRow={(row) => (
              <button type="button" className={space.rowButton} onClick={(event) => openInspector({ kind: 'source', id: row.sourceId }, event.currentTarget)}>
                <strong>{row.displayName ?? row.sourceKind}</strong>
                <span className={space.rowMeta}>{new Date(row.receivedAtMs).toLocaleString(locale)} · {row.latestRevisionKind}</span>
                <span className={space.rowMeta}>{row.lifecycleState} · {row.coverageState} · {row.evidenceSpanCount} spans</span>
              </button>
            )}
          />
          {data?.nextCursor ? <button className={space.loadMore} type="button" disabled={busy} onClick={() => void load(data.nextCursor ?? undefined)}>{t('cognitionLoadMore', locale)}</button> : null}
          {busy ? <p className={space.muted}>{t('cognitionLoading', locale)}</p> : null}
        </div>
      </section>
    </div>
  );
}
