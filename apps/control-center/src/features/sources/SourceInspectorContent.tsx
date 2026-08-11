import { useEffect, useRef, useState } from 'react';
import { sourcesClient } from '../../api/sources-client';
import { commandErrorText } from '../../api/command-error';
import { Dialog } from '../../components/Dialog';
import inspector from '../../components/inspector-content.module.css';
import { translate as t } from '../../i18n';
import { useSession } from '../../session/SessionProvider';
import { purgeSessionCacheSpace } from '../../display-cache/read-model-cache';

type DeletePreview = Awaited<ReturnType<typeof sourcesClient.sourceDeletePreview>>;
type DeletePreviewPage = Awaited<ReturnType<typeof sourcesClient.sourceDeletePreviewItems>>;

interface DeleteDialogState {
  readonly mode: DeletePreview['mode'];
  readonly preview: DeletePreview | null;
  readonly page: DeletePreviewPage | null;
  readonly cursor: number;
  readonly history: readonly number[];
  readonly error: unknown | null;
}

export function SourceInspectorContent({
  sourceId,
  evidenceSpanId,
}: {
  sourceId: string;
  evidenceSpanId?: string;
}) {
  const { refresh, session } = useSession();
  const locale = session?.userControl.locale ?? 'en';
  const [detail, setDetail] = useState<Awaited<ReturnType<typeof sourcesClient.sourceDetail>> | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [deleteDialog, setDeleteDialog] = useState<DeleteDialogState | null>(null);
  const [busy, setBusy] = useState(false);
  const [commandError, setCommandError] = useState<unknown | null>(null);
  const [observationError, setObservationError] = useState<unknown | null>(null);
  const [updateCommitted, setUpdateCommitted] = useState(false);
  const invalidateCache = async (...spaces: readonly ('sources' | 'hive')[]) => {
    if (session === null) return;
    try {
      await Promise.all(spaces.map((space) => purgeSessionCacheSpace(session, space)));
      setObservationError(null);
    } catch (failure) {
      setObservationError(failure);
    }
    await refresh().catch(() => undefined);
  };
  const [deleteWarning, setDeleteWarning] = useState<'ACTIVITY_LOG_WRITE_FAILED' | null>(null);
  const [deleteOperation, setDeleteOperation] = useState<Awaited<ReturnType<typeof sourcesClient.sourceDeleteStatus>>>(null);
  const [folders, setFolders] = useState<Awaited<ReturnType<typeof sourcesClient.sourceFolders>>['folders']>([]);
  const [organizationName, setOrganizationName] = useState('');
  const [organizationFolderId, setOrganizationFolderId] = useState('');
  const [organizationError, setOrganizationError] = useState<unknown | null>(null);
  const [spanCursor, setSpanCursor] = useState<string | null>(null);
  const [spanCursorHistory, setSpanCursorHistory] = useState<Array<string | null>>([]);
  const focusedSpan = useRef<HTMLElement | null>(null);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setDetail(null);
    setError(null);
    setDeleteDialog(null);
    setDeleteOperation(null);
    setCommandError(null);
    setObservationError(null);
    setUpdateCommitted(false);
    setOrganizationError(null);
    setSpanCursor(null);
    setSpanCursorHistory([]);
    void (async () => {
      try {
        // Status is deliberately checked first: after the barrier commits,
        // only content-free tombstone metadata remains, while the user still
        // needs the truthful deletion receipt.
        const existing = await sourcesClient.sourceDeleteStatus(sourceId, controller.signal);
        if (!active) return;
        if (existing !== null) {
          setDeleteOperation(existing);
          return;
        }
        const next = await sourcesClient.sourceDetail(
          sourceId,
          { evidenceSpanId },
          controller.signal,
        );
        if (active) {
          setDetail(next);
          setOrganizationName(next.organization?.displayName ?? '');
          setOrganizationFolderId(next.organization?.folderId ?? '');
          try {
            setFolders((await sourcesClient.sourceFolders(controller.signal)).folders);
          } catch (failure) {
            if (!controller.signal.aborted) setOrganizationError(failure);
          }
        }
      } catch (failure) {
        if (active && !controller.signal.aborted) setError(failure);
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [evidenceSpanId, sourceId]);

  useEffect(() => {
    if (detail?.focusedSpanId == null) return;
    const target = focusedSpan.current;
    if (target === null) return;
    requestAnimationFrame(() => {
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      target.focus({ preventScroll: true });
    });
  }, [detail]);

  useEffect(() => {
    if (deleteOperation?.status !== 'pending') return undefined;
    let active = true;
    const poll = async () => {
      try {
        const next = await sourcesClient.sourceDeleteStatus(deleteOperation.sourceId);
        if (active && next !== null) {
          setDeleteOperation(next);
          setObservationError(null);
        }
      } catch (failure) {
        if (active) setObservationError(() => failure);
      }
    };
    const timer = window.setInterval(() => void poll(), 1200);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [deleteOperation?.operationId, deleteOperation?.status]);

  const loadDeletePreview = async (mode: DeletePreview['mode']) => {
    if (detail === null) return;
    setBusy(true);
    setCommandError(null);
    setDeleteDialog({ mode, preview: null, page: null, cursor: -1, history: [], error: null });
    try {
      const preview = await sourcesClient.sourceDeletePreview(mode === 'DELETE_SOURCE_KEEP_COGNITION'
        ? { sourceId, expectedSourceGeneration: detail.sourceGeneration, mode }
        : {
            sourceId,
            expectedSourceGeneration: detail.sourceGeneration,
            mode,
            requestId: crypto.randomUUID(),
          });
      setDeleteDialog({
        mode,
        preview,
        page: preview.mode === 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS'
          ? { items: preview.items, nextOrdinal: preview.nextOrdinal }
          : null,
        cursor: -1,
        history: [],
        error: null,
      });
    } catch (failure) {
      setDeleteDialog((current) => current === null ? null : { ...current, error: failure });
    } finally {
      setBusy(false);
    }
  };

  const openDeletePreview = () => loadDeletePreview('DELETE_SOURCE_KEEP_COGNITION');

  const confirmDelete = async () => {
    const preview = deleteDialog?.preview;
    if (preview === null || preview === undefined) return;
    setBusy(true);
    setCommandError(null);
    try {
      const result = await sourcesClient.deleteSource(preview.mode === 'DELETE_SOURCE_KEEP_COGNITION'
        ? { sourceId, mode: preview.mode, expectedSourceGeneration: preview.sourceGeneration }
        : { sourceId, mode: preview.mode, previewId: preview.previewId });
      await invalidateCache('sources', ...(preview.mode === 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS'
        ? ['hive' as const]
        : []));
      setDeleteWarning(result.warningCode);
      setDeleteOperation({
        ...result,
        operationKind: preview.mode,
        failure: null,
      });
      setDeleteDialog(null);
      try {
        const observed = await sourcesClient.sourceDeleteStatus(result.sourceId);
        if (observed === null) throw new Error('the committed delete operation has no status receipt');
        setDeleteOperation(observed);
      } catch (failure) {
        setObservationError(() => failure);
      }
    } catch (failure) {
      setCommandError(() => failure);
    } finally {
      setBusy(false);
    }
  };

  const retryDelete = async () => {
    if (deleteOperation === null) return;
    setBusy(true);
    setCommandError(null);
    try {
      setDeleteOperation(await sourcesClient.retrySourceDelete({
        operationId: deleteOperation.operationId,
        expectedDeletionGeneration: deleteOperation.deletionGeneration,
      }));
      await invalidateCache('sources', 'hive');
    } catch (failure) {
      setCommandError(() => failure);
    } finally {
      setBusy(false);
    }
  };

  const saveOrganization = async () => {
    if (detail?.organization === null || detail === null) return;
    setBusy(true);
    setCommandError(null);
    try {
      const organization = await sourcesClient.organizeSource({
        sourceId,
        displayName: organizationName.trim() || null,
        folderId: organizationFolderId || null,
        expectedOrganizationRevision: detail.organization.organizationRevision,
      });
      setDetail({ ...detail, organization });
      await invalidateCache('sources');
    } catch (failure) {
      setCommandError(() => failure);
    } finally {
      setBusy(false);
    }
  };

  const updateFile = async (file: File | undefined) => {
    if (file === undefined || detail?.sourceKind !== 'FILE' || detail.latestRevision === null) return;
    setBusy(true);
    setCommandError(null);
    setObservationError(null);
    setUpdateCommitted(false);
    try {
      await sourcesClient.importSourceFile({
        importRequestId: crypto.randomUUID(),
        file,
        target: {
          sourceId,
          expectedSourceRevisionId: detail.latestRevision.sourceRevisionId,
        },
      });
      await invalidateCache('sources');
      setUpdateCommitted(true);
      setSpanCursor(null);
      setSpanCursorHistory([]);
      try {
        const next = await sourcesClient.sourceDetail(sourceId);
        setDetail(next);
        setOrganizationName(next.organization?.displayName ?? '');
        setOrganizationFolderId(next.organization?.folderId ?? '');
      } catch (failure) {
        setObservationError(() => failure);
      }
    } catch (failure) {
      setCommandError(() => failure);
    } finally {
      setBusy(false);
    }
  };

  const loadSpanPage = async (
    nextCursor: string | null,
    nextHistory: Array<string | null>,
  ) => {
    setBusy(true);
    setObservationError(null);
    try {
      const next = await sourcesClient.sourceDetail(sourceId, {
        evidenceSpanId: nextCursor === null ? evidenceSpanId : undefined,
        spanCursor: nextCursor ?? undefined,
      });
      setDetail(next);
      setSpanCursor(nextCursor);
      setSpanCursorHistory(nextHistory);
    } catch (failure) {
      setObservationError(() => failure);
    } finally {
      setBusy(false);
    }
  };

  const loadPreviewItemPage = async (
    nextCursor: number,
    nextHistory: number[],
  ) => {
    const preview = deleteDialog?.preview;
    if (preview?.mode !== 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS') return;
    setBusy(true);
    try {
      const page = await sourcesClient.sourceDeletePreviewItems({
        previewId: preview.previewId,
        afterOrdinal: nextCursor,
      });
      setDeleteDialog((current) => current === null
        ? null
        : { ...current, page, cursor: nextCursor, history: nextHistory, error: null });
    } catch (failure) {
      setDeleteDialog((current) => current === null ? null : { ...current, error: failure });
    } finally {
      setBusy(false);
    }
  };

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
        <p>{deleteOperation.operationKind === 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS'
          ? (locale === 'zh' ? '只依赖该来源的认知已撤回。' : 'Cognitions exclusively based on this Source were retracted.')
          : (locale === 'zh' ? '认知会保留；来源可用性将显示为缺失或降级。' : 'Cognition is preserved; provenance becomes missing or degraded.')}</p>
        {deleteWarning === null ? null : <p role="status">{t('sourceDeleteActivityLogWarning', locale)}</p>}
        {failure === null ? null : (
          <p role="alert">{failure.participantName}: {failure.errorCode} ({failure.attempts})</p>
        )}
        {commandError === null ? null : <p role="alert">{commandErrorText(commandError, locale)}</p>}
        {observationError === null ? null : (
          <p role="alert">{locale === 'zh' ? '删除已提交，但状态观察暂不可用。' : 'Deletion committed; status observation is unavailable.'}</p>
        )}
        {deleteOperation.status !== 'failed' ? null : (
          <div className={inspector.actionRow}>
            <button type="button" disabled={busy} onClick={() => void retryDelete()}>
              {busy ? t('sourceDeleteRetrying', locale) : t('sourceDeleteRetry', locale)}
            </button>
          </div>
        )}
      </div>
    );
  }
  if (error !== null) return <p role="alert">{commandErrorText(error, locale)}</p>;
  if (detail === null) return <p>{t('cognitionLoading', locale)}</p>;
  const deletePreview = deleteDialog?.preview ?? null;
  const deletePreviewItems = deleteDialog?.page ?? null;
  const displayedSpans = detail.focusedSpanId === null
    ? detail.spans
    : [...detail.spans].sort((left, right) =>
      Number(right.evidenceSpanId === detail.focusedSpanId)
      - Number(left.evidenceSpanId === detail.focusedSpanId));
  return (
    <div className={inspector.stack}>
      <dl className={inspector.factList}>
        <dt>{t('detailRevision', locale)}</dt><dd>{detail.latestRevision?.revisionSeq ?? '—'}</dd>
        <dt>Lifecycle</dt><dd>{detail.lifecycleState}</dd>
        <dt>{t('detailSourceSpans', locale)}</dt><dd>{detail.evidenceSpanCount}</dd>
      </dl>
      {detail.organization === null ? null : (
        <section>
          <h3>{locale === 'zh' ? '整理来源' : 'Organize Source'}</h3>
          <label>{locale === 'zh' ? '显示名称' : 'Display name'}
            <input
              value={organizationName}
              maxLength={512}
              onChange={(event) => setOrganizationName(event.target.value)}
            />
          </label>
          <label>{locale === 'zh' ? '文件夹' : 'Folder'}
            <select
              value={organizationFolderId}
              disabled={busy || organizationError !== null}
              onChange={(event) => setOrganizationFolderId(event.target.value)}
            >
              <option value="">{locale === 'zh' ? '未归档' : 'Unfiled'}</option>
              {folders.map((folder) => <option key={folder.folderId} value={folder.folderId}>{folder.displayName}</option>)}
            </select>
          </label>
          {organizationError === null ? null : (
            <p role="alert">{commandErrorText(organizationError, locale)}</p>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => void saveOrganization()}
          >
            {locale === 'zh' ? '保存整理' : 'Save organization'}
          </button>
        </section>
      )}
      {detail.sourceKind !== 'FILE' || detail.latestRevision === null ? null : (
        <label>{locale === 'zh' ? '更新此文件来源' : 'Update this file Source'}
          <input
            type="file"
            accept=".txt,.md,text/plain,text/markdown"
            disabled={busy}
            onChange={(event) => void updateFile(event.currentTarget.files?.[0])}
          />
        </label>
      )}
      {displayedSpans.map((span) => {
        const focused = span.evidenceSpanId === detail.focusedSpanId;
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
      {spanCursorHistory.length === 0 && detail.nextSpanCursor === null ? null : (
        <div className={inspector.actionRow}>
          <button
            type="button"
            disabled={busy || spanCursorHistory.length === 0}
            onClick={() => {
              const previous = spanCursorHistory.at(-1);
              if (previous !== undefined) {
                void loadSpanPage(previous, spanCursorHistory.slice(0, -1));
              }
            }}
          >
            {locale === 'zh' ? '上一页证据' : 'Previous evidence page'}
          </button>
          <button
            type="button"
            disabled={busy || detail.nextSpanCursor === null}
            onClick={() => {
              if (detail.nextSpanCursor !== null) {
                void loadSpanPage(detail.nextSpanCursor, [...spanCursorHistory, spanCursor]);
              }
            }}
          >
            {locale === 'zh' ? '下一页证据' : 'Next evidence page'}
          </button>
        </div>
      )}
      {commandError === null ? null : <p role="alert">{commandErrorText(commandError, locale)}</p>}
      {updateCommitted ? (
        <p role="status">{locale === 'zh' ? '文件更新已提交。' : 'File update committed.'}</p>
      ) : null}
      {observationError === null ? null : (
        <p role="alert">{locale === 'zh' ? '更改已提交，但刷新后的详情暂不可用。' : 'The change committed, but refreshed details are unavailable.'}</p>
      )}
      <div className={inspector.actionRow}>
        <button type="button" disabled={busy} onClick={() => void openDeletePreview()}>
          {busy ? t('sourceDeletePreviewLoading', locale) : t('sourceDelete', locale)}
        </button>
      </div>
      <Dialog
        open={deleteDialog !== null}
        title={t('sourceDeleteTitle', locale)}
        closeLabel={t('dialogClose', locale)}
        onClose={() => !busy && setDeleteDialog(null)}
      >
        {deletePreview === null ? <p>{t('sourceDeletePreviewLoading', locale)}</p> : (
          <>
            <p>{t('sourceDeleteConfirm', locale)}</p>
            <fieldset disabled={busy}>
              <legend>{locale === 'zh' ? '删除方式' : 'Deletion mode'}</legend>
              <label>
                <input
                  type="radio"
                  checked={deleteDialog?.mode === 'DELETE_SOURCE_KEEP_COGNITION'}
                  onChange={() => void loadDeletePreview('DELETE_SOURCE_KEEP_COGNITION')}
                />
                {locale === 'zh' ? '仅删除来源，保留认知' : 'Delete Source, keep Cognition'}
              </label>
              <label>
                <input
                  type="radio"
                  checked={deleteDialog?.mode === 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS'}
                  onChange={() => void loadDeletePreview('DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS')}
                />
                {locale === 'zh' ? '同时撤回仅依赖此来源的认知' : 'Also retract exclusively based Cognitions'}
              </label>
            </fieldset>
            <dl className={inspector.factList}>
              <dt>Mode</dt><dd>{deletePreview.mode}</dd>
              {deletePreview.mode === 'DELETE_SOURCE_KEEP_COGNITION' ? (
                <><dt>Cognition</dt><dd>{deletePreview.cognitionPolicy}</dd>
                  <dt>Provenance</dt><dd>{deletePreview.provenanceAfterDeletion}</dd></>
              ) : (
                <><dt>{locale === 'zh' ? '将撤回' : 'Will retract'}</dt><dd>{deletePreview.deleteCount}</dd>
                  <dt>{locale === 'zh' ? '将降级' : 'Will degrade'}</dt><dd>{deletePreview.degradeCount}</dd>
                  <dt>{locale === 'zh' ? '将保留' : 'Will keep'}</dt><dd>{deletePreview.keepCount}</dd>
                  <dt>{locale === 'zh' ? '预览失效时间' : 'Preview expires'}</dt>
                  <dd>{new Date(deletePreview.expiresAtMs).toLocaleTimeString()}</dd></>
              )}
            </dl>
            {deletePreview.mode === 'DELETE_SOURCE_KEEP_COGNITION'
              ? <p>{locale === 'zh' ? '默认删除不会撤回或改写 Cognition。' : 'Default deletion never retracts or rewrites Cognition.'}</p>
              : deletePreviewItems === null || deletePreviewItems.items.length === 0
                ? <p>{locale === 'zh' ? '没有仅依赖此来源的认知。' : 'No Cognition depends exclusively on this Source.'}</p>
                : <><ul>{deletePreviewItems.items.map((item) => (
                    <li key={item.cognitionId}>{item.statementExcerpt}</li>
                  ))}</ul>
                  <div className={inspector.actionRow}>
                    <button
                      type="button"
                      disabled={busy || (deleteDialog?.history.length ?? 0) === 0}
                      onClick={() => {
                        const previous = deleteDialog?.history.at(-1);
                        if (previous !== undefined) {
                          void loadPreviewItemPage(previous, deleteDialog?.history.slice(0, -1) ?? []);
                        }
                      }}
                    >
                      {locale === 'zh' ? '上一页候选项' : 'Previous candidates'}
                    </button>
                    <button
                      type="button"
                      disabled={busy || deletePreviewItems.nextOrdinal === null}
                      onClick={() => {
                        if (deletePreviewItems.nextOrdinal !== null) {
                          void loadPreviewItemPage(
                            deletePreviewItems.nextOrdinal,
                            [...(deleteDialog?.history ?? []), deleteDialog?.cursor ?? -1],
                          );
                        }
                      }}
                    >
                      {locale === 'zh' ? '下一页候选项' : 'Next candidates'}
                    </button>
                  </div></>}
            <p>{t('sourceDeletePhysicalCleanup', locale)}</p>
          </>
        )}
        {deleteDialog?.error === null || deleteDialog?.error === undefined
          ? null
          : <p role="alert">{commandErrorText(deleteDialog.error, locale)}</p>}
        {commandError === null ? null : <p role="alert">{commandErrorText(commandError, locale)}</p>}
        <div className={inspector.dialogActions}>
          <button
            type="button"
            className="primary"
            disabled={busy || deletePreview === null}
            onClick={() => void confirmDelete()}
          >
            {t('sourceDeleteConfirmButton', locale)}
          </button>
          <button type="button" disabled={busy} onClick={() => setDeleteDialog(null)}>
            {t('sourceDeleteCancel', locale)}
          </button>
        </div>
      </Dialog>
    </div>
  );
}
