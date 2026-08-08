import { useEffect, useRef, useState } from 'react';
import { controlCenterClient } from '../../api/control-center-client';
import { commandErrorText } from '../../api/command-error';
import { Dialog } from '../../components/Dialog';
import inspector from '../../components/inspector-content.module.css';
import { translate as t } from '../../i18n';
import { useSession } from '../../session/SessionProvider';

export function SourceInspectorContent({
  sourceId,
  evidenceSpanId,
}: {
  sourceId: string;
  evidenceSpanId?: string;
}) {
  const { session } = useSession();
  const locale = session?.userControl.locale ?? 'en';
  const projectId = session?.userControl.defaultProjectId ?? null;
  const [detail, setDetail] = useState<Awaited<ReturnType<typeof controlCenterClient.sourceDetail>> | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [deletePreview, setDeletePreview] = useState<Awaited<ReturnType<typeof controlCenterClient.sourceDeletePreview>> | null>(null);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<unknown | null>(null);
  const [deleteWarning, setDeleteWarning] = useState<'ACTIVITY_LOG_WRITE_FAILED' | null>(null);
  const [deleteOperation, setDeleteOperation] = useState<Awaited<ReturnType<typeof controlCenterClient.sourceDeleteStatus>>>(null);
  const focusedSpan = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (projectId === null) return;
    let active = true;
    const controller = new AbortController();
    setDetail(null);
    setError(null);
    setDeletePreview(null);
    setDeleteOperation(null);
    void (async () => {
      try {
        // Status is deliberately checked first: after the barrier commits,
        // owner content must 404 but the user still needs a truthful receipt.
        const existing = await controlCenterClient.sourceDeleteStatus(sourceId, projectId, controller.signal);
        if (!active) return;
        if (existing !== null) {
          setDeleteOperation(existing);
          return;
        }
        const next = await controlCenterClient.sourceDetail(
          sourceId,
          projectId,
          controller.signal,
          evidenceSpanId,
        );
        if (active) setDetail(next);
      } catch (failure) {
        if (active && !controller.signal.aborted) setError(failure);
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [evidenceSpanId, projectId, sourceId]);

  useEffect(() => {
    if (detail === null || evidenceSpanId === undefined) return;
    const target = focusedSpan.current;
    if (target === null) return;
    requestAnimationFrame(() => {
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      target.focus({ preventScroll: true });
    });
  }, [detail, evidenceSpanId]);

  useEffect(() => {
    if (projectId === null || deleteOperation?.status !== 'pending') return undefined;
    let active = true;
    const poll = async () => {
      try {
        const next = await controlCenterClient.sourceDeleteStatus(deleteOperation.sourceId, projectId);
        if (active && next !== null) setDeleteOperation(next);
      } catch (failure) {
        if (active) setDeleteError(() => failure);
      }
    };
    const timer = window.setInterval(() => void poll(), 1200);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [projectId, deleteOperation?.operationId, deleteOperation?.status]);

  const openDeletePreview = async () => {
    if (projectId === null) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      setDeletePreview(await controlCenterClient.sourceDeletePreview(sourceId, projectId));
      setDeleteDialogOpen(true);
    } catch (failure) {
      setDeleteError(() => failure);
    } finally {
      setDeleteBusy(false);
    }
  };

  const confirmDelete = async () => {
    if (projectId === null || deletePreview === null) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      const result = await controlCenterClient.deleteSource({
        sourceId,
        projectId,
        expectedSourceGeneration: deletePreview.sourceGeneration,
      });
      setDeleteWarning(result.warningCode);
      const status = await controlCenterClient.sourceDeleteStatus(result.sourceId, projectId);
      if (status === null) throw new Error('the committed delete operation has no status receipt');
      setDeleteOperation(status);
      setDeleteDialogOpen(false);
    } catch (failure) {
      setDeleteError(() => failure);
    } finally {
      setDeleteBusy(false);
    }
  };

  const retryDelete = async () => {
    if (projectId === null || deleteOperation === null) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      setDeleteOperation(await controlCenterClient.retrySourceDelete({
        operationId: deleteOperation.operationId,
        projectId,
        expectedDeletionGeneration: deleteOperation.deletionGeneration,
      }));
    } catch (failure) {
      setDeleteError(() => failure);
    } finally {
      setDeleteBusy(false);
    }
  };

  if (projectId === null) return <p>{t('cognitionProjectRequired', locale)}</p>;
  if (deleteOperation !== null) {
    const failure = deleteOperation.failure;
    return (
      <div className={inspector.stack}>
        <p role="status">
          {deleteOperation.completed
            ? t('sourceDeleteComplete', locale)
            : deleteOperation.status === 'failed'
              ? t('sourceDeleteFailed', locale)
              : t('sourceDeleteProcessing', locale)}
        </p>
        <p>{t('sourceDeleteContextStopped', locale)}</p>
        {deleteWarning === null ? null : <p role="status">{t('sourceDeleteActivityLogWarning', locale)}</p>}
        {failure === null ? null : (
          <p role="alert">{failure.participantName}: {failure.errorCode} ({failure.attempts})</p>
        )}
        {deleteError === null ? null : <p role="alert">{commandErrorText(deleteError, locale)}</p>}
        {deleteOperation.status !== 'failed' ? null : (
          <div className={inspector.actionRow}>
            <button type="button" disabled={deleteBusy} onClick={() => void retryDelete()}>
              {deleteBusy ? t('sourceDeleteRetrying', locale) : t('sourceDeleteRetry', locale)}
            </button>
          </div>
        )}
      </div>
    );
  }
  if (error !== null) return <p role="alert">{commandErrorText(error, locale)}</p>;
  if (detail === null) return <p>{t('cognitionLoading', locale)}</p>;
  const displayedSpans =
    detail.focusedSpan === null
      ? detail.spans
      : [
          detail.focusedSpan,
          ...detail.spans.filter(
            (span) => span.evidenceSpanId !== detail.focusedSpan?.evidenceSpanId,
          ),
        ];
  return (
    <div className={inspector.stack}>
      <dl className={inspector.factList}>
        <dt>{t('detailRevision', locale)}</dt><dd>{detail.latestRevision.revisionSeq}</dd>
        <dt>{t('detailSourceSpans', locale)}</dt><dd>{detail.spans.length}</dd>
      </dl>
      {displayedSpans.map((span) => {
        const focused = span.evidenceSpanId === detail.focusedSpan?.evidenceSpanId;
        return (
          <section
            key={span.evidenceSpanId}
            ref={focused ? focusedSpan : undefined}
            className={focused ? inspector.focusedEvidence : undefined}
            data-evidence-span-id={span.evidenceSpanId}
            tabIndex={focused ? -1 : undefined}
            aria-label={focused ? t('sourceFocusedEvidence', locale) : undefined}
          >
            <h3>{span.role}</h3>
            {focused ? <strong>{t('sourceFocusedEvidence', locale)}</strong> : null}
            <p>{span.quote}</p>
          </section>
        );
      })}
      {deleteError === null ? null : <p role="alert">{commandErrorText(deleteError, locale)}</p>}
      <div className={inspector.actionRow}>
        <button type="button" disabled={deleteBusy} onClick={() => void openDeletePreview()}>
          {deleteBusy ? t('sourceDeletePreviewLoading', locale) : t('sourceDelete', locale)}
        </button>
      </div>
      <Dialog
        open={deleteDialogOpen}
        title={t('sourceDeleteTitle', locale)}
        closeLabel={t('dialogClose', locale)}
        onClose={() => !deleteBusy && setDeleteDialogOpen(false)}
      >
        {deletePreview === null ? <p>{t('sourceDeletePreviewLoading', locale)}</p> : (
          <>
            <p>{t('sourceDeleteConfirm', locale)}</p>
            <dl className={inspector.factList}>
              <dt>{t('sourceDeleteAffected', locale)}</dt>
              <dd>{deletePreview.affectedCognitionCount}</dd>
              <dt>{t('sourceDeleteSuccessors', locale)}</dt>
              <dd>{deletePreview.successorCount}</dd>
              <dt>{t('sourceDeleteRetractions', locale)}</dt>
              <dd>{deletePreview.retractionCount}</dd>
            </dl>
            <p>{t('sourceDeleteContextStopped', locale)}</p>
            <p>{t('sourceDeletePhysicalCleanup', locale)}</p>
          </>
        )}
        {deleteError === null ? null : <p role="alert">{commandErrorText(deleteError, locale)}</p>}
        <div className={inspector.dialogActions}>
          <button
            type="button"
            className="primary"
            disabled={deleteBusy || deletePreview === null}
            onClick={() => void confirmDelete()}
          >
            {t('sourceDeleteConfirmButton', locale)}
          </button>
          <button type="button" disabled={deleteBusy} onClick={() => setDeleteDialogOpen(false)}>
            {t('sourceDeleteCancel', locale)}
          </button>
        </div>
      </Dialog>
    </div>
  );
}
