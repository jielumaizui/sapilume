import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { WorkshopResponseSchema, type WorkshopResponse } from '@sapilume/core/control-center/workshop-contract';
import { workshopClient } from '../api/workshop-client';
import { commandErrorText } from '../api/command-error';
import { PageHeader } from '../components/PageHeader';
import { VirtualWindow } from '../components/VirtualWindow';
import { SpaceDeliveryBanner } from '../features/cognition-space/SpaceDeliveryBanner';
import { WorkshopQualityPanel } from '../features/cognition-workshop/WorkshopQualityPanel';
import space from '../features/cognition-space/cognition-space.module.css';
import { translate as t } from '../i18n';
import { useInspector } from '../inspector/InspectorProvider';
import { useSession } from '../session/SessionProvider';
import { cacheResponse, readCachedResponse, sessionCacheRevision } from '../display-cache/read-model-cache';
import primitives from '../components/primitives.module.css';
import type { PageEntryProps } from './page-entry';
import { globalReadState } from '../display-cache/global-read-state';
import { useReadModelConvergenceRevision } from '../display-cache/use-read-model-convergence';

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
  const convergenceRevision = useReadModelConvergenceRevision(data?.readModel.readiness ?? null);
  const queryKey = state || 'all';
  const resetKey = `${cacheRevision}:${queryKey}`;
  const lastResetKey = useRef<string | null>(null);
  const loadInitial = useCallback(
    async (signal?: AbortSignal) => {
      const epoch = requestEpoch.current;
      setBusy(true);
      setError(null);
      try {
        if (session !== null) {
          const cached = await readCachedResponse(WorkshopResponseSchema, 'workshop', queryKey).catch(() => null);
          if (cached !== null && epoch === requestEpoch.current) setData(cached.value);
        }
        const next = await workshopClient.cognitionOperations({ states: state || undefined }, signal);
        if (epoch !== requestEpoch.current) return;
        if (session !== null) {
          void cacheResponse(session, 'workshop', queryKey, next).catch(() => undefined);
        }
        setData(next);
      } catch (failure) {
        if (!signal?.aborted && epoch === requestEpoch.current) setError(failure);
      } finally {
        if (epoch === requestEpoch.current) setBusy(false);
      }
    },
    [queryKey, session, state],
  );
  const loadToIndex = async (targetIndex: number): Promise<boolean> => {
    const epoch = requestEpoch.current;
    if (data === null || targetIndex < data.rows.length) return true;
    setBusy(true);
    setError(null);
    let current = data;
    const seenCursors = new Set<string>();
    try {
      while (targetIndex >= current.rows.length && current.nextCursor !== null) {
        if (seenCursors.has(current.nextCursor)) throw new Error('WORKSHOP_CURSOR_LOOP');
        seenCursors.add(current.nextCursor);
        const next = await workshopClient.cognitionOperations({
          cursor: current.nextCursor,
          states: state || undefined,
        });
        if (epoch !== requestEpoch.current) return false;
        current = { ...next, rows: [...current.rows, ...next.rows] };
      }
      setData(current);
      return targetIndex < current.rows.length;
    } catch (failure) {
      if (epoch === requestEpoch.current) setError(failure);
      return false;
    } finally {
      if (epoch === requestEpoch.current) setBusy(false);
    }
  };
  useEffect(() => {
    void convergenceRevision;
    requestEpoch.current += 1;
    if (lastResetKey.current !== resetKey) {
      lastResetKey.current = resetKey;
      setData(null);
    }
    const controller = new AbortController();
    void loadInitial(controller.signal);
    return () => controller.abort();
  }, [convergenceRevision, loadInitial, resetKey]);
  const rows = useMemo(() => data?.rows ?? [], [data]);
  const readState = globalReadState({ data, queryError: error, rowCount: rows.length });
  const readModel = data?.readModel ?? null;
  const rowsVisible = readState.kind === 'ready-data' || readState.kind === 'updating' || readState.kind === 'degraded';
  if (session === null) return null;
  return (
    <div className={primitives.pageStack} data-page-stack>
      <PageHeader eyebrow={eyebrow} title={title} displayTitle={displayTitle} description={t('workshopDescription', locale)} />
      {readModel === null ? null : (
        <SpaceDeliveryBanner kind="workshop" locale={locale} visibleCount={rows.length} readiness={readModel.readiness} backlogCount={readModel.backlogCount} />
      )}
      <section
        className={space.layout}
        aria-label={title}
        aria-busy={readState.kind === 'loading' || readState.kind === 'updating' || busy}
        data-read-state={readState.kind}
      >
        <aside className={space.rail}>
          <label className={space.filters}>
            <span className={space.muted}>{t('workshopSelected', locale)}</span>
            <select value={state} onChange={(event) => setState(event.target.value)}>
              <option value="">{t('workshopAllStates', locale)}</option>
              {Object.keys(WORKSHOP_STATE_KEYS).map((value) => (
                <option key={value} value={value}>
                  {stateLabel(value, locale)}
                </option>
              ))}
            </select>
          </label>
        </aside>
        <div className={space.stage}>
          {readState.kind === 'failed' ? (
            <p role="alert">{typeof readState.error === 'string' ? readState.error : commandErrorText(readState.error, locale)}</p>
          ) : null}
          {readState.kind === 'loading' ? <p role="status">{t('cognitionLoading', locale)}</p> : null}
          {readState.kind === 'ready-empty' ? <p>{t('cognitionEmptyWorkshop', locale)}</p> : null}
          <WorkshopQualityPanel locale={locale} revision={cacheRevision} />
          {rowsVisible ? (
            <VirtualWindow
              items={rows}
              rowHeight={84}
              viewportHeight={520}
              ariaLabel={locale === 'zh' ? '认知操作列表' : 'Cognition operations'}
              totalCount={data?.totalCount ?? rows.length}
              loadToIndex={loadToIndex}
              itemKey={(row) => row.operationId}
              renderRow={(row, _index, focus) => (
                <button
                  {...focus}
                  type="button"
                  className={space.rowButton}
                  onClick={(event) => openInspector({ kind: 'cognition-operation', id: row.operationId }, event.currentTarget)}
                >
                  <strong>{stateLabel(row.state, locale)}</strong>
                  <span className={space.rowMeta}>{row.finalResult ?? row.detailCode ?? '—'}</span>
                  <span className={space.rowMeta}>{new Date(row.updatedAtMs).toLocaleString(locale)}</span>
                </button>
              )}
            />
          ) : null}
          {busy ? <p className={space.muted}>{t('cognitionLoading', locale)}</p> : null}
        </div>
      </section>
    </div>
  );
}
