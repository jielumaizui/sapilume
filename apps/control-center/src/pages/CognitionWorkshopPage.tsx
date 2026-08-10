import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  WorkshopChangesResponse,
  WorkshopResponse,
} from '@sapilume/core/control-center/workshop-contract';
import { sourcesClient } from '../api/sources-client';
import { workshopClient } from '../api/workshop-client';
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

const WORKSHOP_STATE_KEYS = {
  received: 'workshopStateReceived',
  waiting_for_evidence: 'workshopStateWaiting',
  target_resolved: 'workshopStateTargetResolved',
  interpreting: 'workshopStateInterpreting',
  retry_pending: 'workshopStateRetry',
  applying: 'workshopStateApplying',
  completed: 'workshopStateCompleted',
  needs_target: 'workshopStateNeedsTarget',
  needs_scope: 'workshopStateNeedsScope',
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

function mergeWorkshopChanges(
  cached: WorkshopResponse,
  delta: WorkshopChangesResponse,
): WorkshopResponse {
  const rows = new Map(cached.rows.map((row) => [row.operationId, row] as const));
  for (const change of delta.changes) {
    if (change.row === null) rows.delete(change.operationId);
    else rows.set(change.operationId, change.row);
  }
  return {
    ...cached,
    rows: [...rows.values()].sort(
      (left, right) => right.createdAtMs - left.createdAtMs || right.operationId.localeCompare(left.operationId),
    ),
    readModel: delta.readModel,
  };
}

export default function CognitionWorkshopPage({ eyebrow, title, displayTitle }: PageEntryProps) {
  const { session } = useSession();
  const { openInspector } = useInspector();
  const locale = session?.userControl.locale ?? 'en';
  const projectId = session?.userControl.defaultProjectId ?? null;
  const [state, setState] = useState('');
  const [data, setData] = useState<WorkshopResponse | null>(null);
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
      const next = await workshopClient.cognitionOperations({
        projectId,
        cursor,
        states: state || undefined,
      }, signal);
      if (epoch !== requestEpoch.current) return;
      setData((current) => cursor === undefined
        ? next
        : { ...next, rows: [...(current?.rows ?? []), ...next.rows] });
      if (cursor === undefined && state === '' && cacheVersion !== null) {
        await displayCache.write({
          installation: window.location.host,
          projectId,
          space: 'workshop',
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
        const version = await sourcesClient.displayCacheVersion(projectId, controller.signal);
        if (!active || epoch !== requestEpoch.current) return;
        if (state === '') {
          const cached = await displayCache.readLatest<WorkshopResponse>({
            installation: window.location.host,
            projectId,
            space: 'workshop',
          });
          const eligible =
            cached !== null &&
            cached.key.schemaVersion === 2 &&
            cached.key.queryKey === null &&
            cached.key.permissionGeneration === version.permissionGeneration &&
            cached.key.deletionGeneration === version.deletionGeneration;
          if (eligible && cached !== null) {
            setData(cached.value);
            const delta = await workshopClient.workshopChanges(
              projectId,
              cached.key.watermark,
              controller.signal,
            );
            if (!active || epoch !== requestEpoch.current) return;
            const merged = mergeWorkshopChanges(cached.value, delta);
            setData(merged);
            await displayCache.write({
              installation: window.location.host,
              projectId,
              space: 'workshop',
              schemaVersion: delta.readModel.schemaVersion,
              watermark: delta.watermark,
              permissionGeneration: version.permissionGeneration,
              deletionGeneration: version.deletionGeneration,
              layoutVersion: null,
              queryKey: null,
            }, merged);
            if (delta.changes.length === 0) return;
          }
        }
        await load(undefined, controller.signal, version);
      } catch (failure) {
        if (!controller.signal.aborted && epoch === requestEpoch.current) setError(() => failure);
      } finally {
        if (epoch === requestEpoch.current) setBusy(false);
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [projectId, state]);
  const rows = useMemo(() => data?.rows ?? [], [data]);
  if (session === null) return null;
  return (
    <div className={primitives.pageStack} data-page-stack>
      <PageHeader eyebrow={eyebrow} title={title} displayTitle={displayTitle} description={t('workshopDescription', locale)} />
      <SpaceDeliveryBanner kind="workshop" locale={locale} visibleCount={rows.length} pendingReceipts={data?.readModel.pendingReceipts ?? 0} />
      {projectId === null ? <p>{t('cognitionProjectRequired', locale)}</p> : (
        <section className={space.layout} aria-label={title}>
          <aside className={space.rail}>
            <label className={space.filters}>
              <span className={space.muted}>{t('workshopSelected', locale)}</span>
              <select value={state} onChange={(event) => setState(event.target.value)}>
                <option value="">{t('workshopAllStates', locale)}</option>
                <option value="received">{t('workshopStateReceived', locale)}</option>
                <option value="waiting_for_evidence">{t('workshopStateWaiting', locale)}</option>
                <option value="target_resolved">{t('workshopStateTargetResolved', locale)}</option>
                <option value="interpreting">{t('workshopStateInterpreting', locale)}</option>
                <option value="retry_pending">{t('workshopStateRetry', locale)}</option>
                <option value="applying">{t('workshopStateApplying', locale)}</option>
                <option value="completed">{t('workshopStateCompleted', locale)}</option>
                <option value="needs_target">{t('workshopStateNeedsTarget', locale)}</option>
                <option value="needs_scope">{t('workshopStateNeedsScope', locale)}</option>
                <option value="blocked_model_setup">{t('workshopStateModelSetup', locale)}</option>
                <option value="blocked_permission">{t('workshopStatePermission', locale)}</option>
                <option value="conflict">{t('workshopStateConflict', locale)}</option>
                <option value="failed">{t('workshopStateFailed', locale)}</option>
                <option value="discarded_deleted_generation">{t('workshopStateDiscarded', locale)}</option>
              </select>
            </label>
            {data !== null && data.readModel.pendingReceipts > 0 ? <p className={space.muted}>{t('readModelUpdating', locale)}</p> : null}
          </aside>
          <div className={space.stage}>
            {error !== null ? <p role="alert">{commandErrorText(error, locale)}</p> : null}
            {rows.length === 0 && !busy ? <p>{t('cognitionEmptyWorkshop', locale)}</p> : null}
            <VirtualWindow
              items={rows}
              rowHeight={84}
              viewportHeight={520}
              itemKey={(row) => row.operationId}
              renderRow={(row) => (
                <button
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
