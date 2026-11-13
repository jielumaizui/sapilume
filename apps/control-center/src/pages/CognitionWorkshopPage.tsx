import { type WorkshopResponse, WorkshopResponseSchema } from '@sapilume/core/control-center/workshop-contract';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { commandErrorText } from '../api/command-error';
import { workshopClient } from '../api/workshop-client';
import { PageHeader } from '../components/PageHeader';
import primitives from '../components/primitives.module.css';
import { type VirtualLoadToIndexResult, VirtualWindow } from '../components/VirtualWindow';
import { globalReadState } from '../display-cache/global-read-state';
import { cacheProtection, sameCacheIdentity, responseMatchesProtection, cacheResponse, readCachedResponse } from '../display-cache/read-model-cache';
import { sessionCacheRevision } from '../session/session-state';
import { useReadModelConvergence } from '../display-cache/use-read-model-convergence';
import space from '../features/cognition-space/cognition-space.module.css';
import { SpaceDeliveryBanner } from '../features/cognition-space/SpaceDeliveryBanner';
import { JudgmentStandardEditor } from '../features/cognition-workshop/JudgmentStandardEditor';
import { JudgmentStandardProposalExtractor } from '../features/cognition-workshop/JudgmentStandardProposalExtractor';
import { ProblemAnalysisPanel } from '../features/cognition-workshop/ProblemAnalysisPanel';
import { JudgmentReviewPanel } from '../features/cognition-workshop/JudgmentReviewPanel';
import { WorkshopQualityPanel } from '../features/cognition-workshop/WorkshopQualityPanel';
import { translate as t } from '../i18n';
import { useInspector } from '../inspector/InspectorProvider';
import { useSession } from '../session/SessionProvider';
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
  discarded_by_restore: 'workshopStateDiscardedByRestore',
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
  const [dataSnapshot, setData] = useState<{ revision: string; value: WorkshopResponse } | null>(null);
  const [failureSnapshot, setError] = useState<{ revision: string; value: unknown } | null>(null);
  const [busy, setBusy] = useState(false);
  const [judgmentRevision, setJudgmentRevision] = useState(0);
  const readRequest = useRef<AbortController | null>(null);
  const cacheRevision = sessionCacheRevision(session, 'workshop');
  const queryKey = state || 'all';
  const resetKey = `${cacheRevision}:${queryKey}`;
  const data = dataSnapshot?.revision === resetKey ? dataSnapshot.value : null;
  const error = failureSnapshot?.revision === resetKey ? failureSnapshot.value : null;
  const convergence = useReadModelConvergence(data?.readModel.readiness ?? null, busy, resetKey);
  const loadInitial = useCallback(
    async (signal: AbortSignal) => {
      setBusy(true);
      setError(null);
      try {
        if (session !== null) {
          const cached = await readCachedResponse(WorkshopResponseSchema, 'workshop', queryKey, signal);
          if (signal.aborted) return;
          if (!sameCacheIdentity(cached.protection, cacheProtection(session, 'workshop'))) {
            setData(null);
            return;
          }
          setData((current) => (current !== null && !responseMatchesProtection(current.value, cached.protection) ? null : current));
          if (cached.value !== null) setData({ revision: resetKey, value: cached.value });
        }
        const next = await workshopClient.cognitionOperations({ states: state || undefined }, signal);
        if (signal.aborted) return;
        if (session !== null) {
          void cacheResponse(session, 'workshop', queryKey, next, signal).catch(() => undefined);
        }
        setData({ revision: resetKey, value: next });
      } catch (failure) {
        if (!signal.aborted) {
          setData(null);
          setError({ revision: resetKey, value: failure });
        }
      } finally {
        if (!signal.aborted) setBusy(false);
      }
    },
    [queryKey, session, state, resetKey],
  );
  const loadToIndex = async (targetIndex: number): Promise<VirtualLoadToIndexResult> => {
    const signal = readRequest.current?.signal;
    if (data === null || signal === undefined || signal.aborted) return { outcome: 'CANCELLED' };
    if (targetIndex < data.rows.length) return { outcome: 'REACHED' };
    setBusy(true);
    setError(null);
    let current = data;
    const seenCursors = new Set<string>();
    try {
      while (targetIndex >= current.rows.length && current.nextCursor !== null) {
        if (signal.aborted) return { outcome: 'CANCELLED' };
        if (seenCursors.has(current.nextCursor)) throw new Error('WORKSHOP_CURSOR_LOOP');
        seenCursors.add(current.nextCursor);
        const next = await workshopClient.cognitionOperations(
          {
            cursor: current.nextCursor,
            states: state || undefined,
          },
          signal,
        );
        if (signal.aborted) return { outcome: 'CANCELLED' };
        current = { ...next, rows: [...current.rows, ...next.rows] };
      }
      setData({ revision: resetKey, value: current });
      return targetIndex < current.rows.length
        ? { outcome: 'REACHED' }
        : { outcome: 'END', lastIndex: current.rows.length === 0 ? null : current.rows.length - 1 };
    } catch (failure) {
      if (signal.aborted) return { outcome: 'CANCELLED' };
      setError({ revision: resetKey, value: failure });
      throw failure;
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };
  useEffect(() => {
    void convergence.revision;
    void judgmentRevision;
    void resetKey;
    if (!convergence.visible) {
      setBusy(false);
      return undefined;
    }
    const controller = new AbortController();
    readRequest.current = controller;
    void loadInitial(controller.signal);
    return () => {
      controller.abort();
      if (readRequest.current === controller) readRequest.current = null;
    };
  }, [convergence.revision, convergence.visible, judgmentRevision, loadInitial, resetKey]);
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
          <ProblemAnalysisPanel locale={locale} revision={cacheRevision} />
          <JudgmentReviewPanel key={judgmentRevision} locale={locale} interactionBusy={readState.kind === 'loading' || readState.kind === 'updating' || busy} />
          <JudgmentStandardEditor
            locale={locale}
            onSaved={() => setJudgmentRevision((value) => value + 1)}
            onSettingsChanged={() => setJudgmentRevision((value) => value + 1)}
          />
          <JudgmentStandardProposalExtractor locale={locale} revision={judgmentRevision} onSubmitted={() => setJudgmentRevision((value) => value + 1)} />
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
