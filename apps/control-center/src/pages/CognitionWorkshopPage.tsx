import { useEffect, useMemo, useRef, useState } from 'react';
import {
  WorkshopResponseSchema,
  type WorkshopResponse,
} from '@sapilume/core/control-center/workshop-contract';
import { workshopClient } from '../api/workshop-client';
import { commandErrorText } from '../api/command-error';
import { PageHeader } from '../components/PageHeader';
import { VirtualWindow } from '../components/VirtualWindow';
import { SpaceDeliveryBanner } from '../features/cognition-space/SpaceDeliveryBanner';
import space from '../features/cognition-space/cognition-space.module.css';
import { translate as t } from '../i18n';
import { useInspector } from '../inspector/InspectorProvider';
import { useSession } from '../session/SessionProvider';
import {
  cacheResponse,
  readCachedResponse,
  sessionCacheRevision,
} from '../display-cache/read-model-cache';
import primitives from '../components/primitives.module.css';
import type { PageEntryProps } from './page-entry';

const WORKSHOP_STATE_KEYS = {
  received: 'workshopStateReceived',
  waiting_for_evidence: 'workshopStateWaiting',
  target_resolved: 'workshopStateTargetResolved',
  interpreting: 'workshopStateInterpreting',
  retry_pending: 'workshopStateRetry',
  applying: 'workshopStateApplying',
  completed: 'workshopStateCompleted',
  needs_target: 'workshopStateNeedsTarget',
  blocked_model_setup: 'workshopStateModelSetup',
  blocked_permission: 'workshopStatePermission',
  conflict: 'workshopStateConflict',
  failed: 'workshopStateFailed',
  discarded_deleted_generation: 'workshopStateDiscarded',
} as const;
function stateLabel(state: string, locale: 'zh' | 'en'): string {
  const key = WORKSHOP_STATE_KEYS[state as keyof typeof WORKSHOP_STATE_KEYS];
  return key === undefined ? state : t(key, locale);
}

export default function CognitionWorkshopPage({ eyebrow, title, displayTitle }: PageEntryProps) {
  const { session } = useSession();
  const { openInspector } = useInspector();
  const locale = session?.userControl.locale ?? 'en';
  const [state, setState] = useState('');
  const [data, setData] = useState<WorkshopResponse | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [busy, setBusy] = useState(false);
  const requestEpoch = useRef(0);
  const cacheRevision = sessionCacheRevision(session, 'workshop');
  const load = async (cursor?: string, signal?: AbortSignal) => {
    const epoch = requestEpoch.current;
    const queryKey = state || 'all';
    setBusy(true);
    setError(null);
    try {
      if (cursor === undefined && session !== null) {
        const cached = await readCachedResponse(WorkshopResponseSchema, 'workshop', queryKey)
          .catch(() => null);
        if (cached !== null && epoch === requestEpoch.current) setData(cached.value);
      }
      const next = await workshopClient.cognitionOperations({ cursor, states: state || undefined }, signal);
      if (epoch !== requestEpoch.current) return;
      if (cursor === undefined && session !== null) {
        void cacheResponse(session, 'workshop', queryKey, next).catch(() => undefined);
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
  }, [state, cacheRevision]);
  const rows = useMemo(() => data?.rows ?? [], [data]);
  const readModel = data?.readModel ?? {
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
  if (session === null) return null;
  return (
    <div className={primitives.pageStack} data-page-stack>
      <PageHeader eyebrow={eyebrow} title={title} displayTitle={displayTitle} description={t('workshopDescription', locale)} />
      <SpaceDeliveryBanner kind="workshop" locale={locale} visibleCount={rows.length} readiness={readModel.readiness} backlogCount={readModel.backlogCount} />
      <section className={space.layout} aria-label={title}>
        <aside className={space.rail}>
          <label className={space.filters}><span className={space.muted}>{t('workshopSelected', locale)}</span>
            <select value={state} onChange={(event) => setState(event.target.value)}>
              <option value="">{t('workshopAllStates', locale)}</option>
              {Object.keys(WORKSHOP_STATE_KEYS).map((value) => (
                <option key={value} value={value}>{stateLabel(value, locale)}</option>
              ))}
            </select>
          </label>
        </aside>
        <div className={space.stage}>
          {error !== null ? <p role="alert">{commandErrorText(error, locale)}</p> : null}
          {readModel.readiness === 'FAILED' ? <p role="alert">{readModel.lastErrorCode}</p> : null}
          {readModel.readiness === 'CURRENT' && rows.length === 0 && !busy
            ? <p>{t('cognitionEmptyWorkshop', locale)}</p>
            : null}
          <VirtualWindow
            items={rows}
            rowHeight={84}
            viewportHeight={520}
            itemKey={(row) => row.operationId}
            renderRow={(row) => (
              <button type="button" className={space.rowButton} onClick={(event) => openInspector({ kind: 'cognition-operation', id: row.operationId }, event.currentTarget)}>
                <strong>{stateLabel(row.state, locale)}</strong>
                <span className={space.rowMeta}>{row.finalResult ?? row.detailCode ?? '—'}</span>
                <span className={space.rowMeta}>{new Date(row.updatedAtMs).toLocaleString(locale)}</span>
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
