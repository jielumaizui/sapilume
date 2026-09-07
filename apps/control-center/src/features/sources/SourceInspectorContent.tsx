import { useEffect, useRef, useState } from 'react';
import { sourcesClient } from '../../api/sources-client';
import { commandErrorText } from '../../api/command-error';
import { translate as t } from '../../i18n';
import { useSession } from '../../session/SessionProvider';
import { purgeSessionCacheSpace } from '../../display-cache/read-model-cache';
import { observeDurableOperation } from '../durable-operation-observation';
import { SourceDeletionStatus, SourceInspectorView } from './SourceInspectorView';
import type { DeleteDialogState, DeleteOperation, DeletePreview, SourceDetail, SourceFolders } from './source-inspector-model';

export function SourceInspectorContent({ sourceId, evidenceSpanId }: { sourceId: string; evidenceSpanId?: string }) {
  const { refresh, session } = useSession();
  const locale = session?.userControl.locale ?? 'en';
  const [detail, setDetail] = useState<SourceDetail | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [deleteDialog, setDeleteDialog] = useState<DeleteDialogState | null>(null);
  const [busy, setBusy] = useState(false);
  const [deleteCommitBusy, setDeleteCommitBusy] = useState(false);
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
  const [deleteOperation, setDeleteOperation] = useState<DeleteOperation>(null);
  const [observationCycle, setObservationCycle] = useState(0);
  const [observation, setObservation] = useState<
    { readonly kind: 'IDLE' | 'POLLING' } | { readonly kind: 'PAUSED'; readonly reason: 'PAGE_HIDDEN' | 'AUTOMATIC_WINDOW_EXHAUSTED' }
  >({ kind: 'IDLE' });
  const [folders, setFolders] = useState<SourceFolders>([]);
  const [organizationName, setOrganizationName] = useState('');
  const [organizationFolderId, setOrganizationFolderId] = useState('');
  const [organizationError, setOrganizationError] = useState<unknown | null>(null);
  const [spanCursor, setSpanCursor] = useState<string | null>(null);
  const [spanCursorHistory, setSpanCursorHistory] = useState<Array<string | null>>([]);
  const focusedSpan = useRef<HTMLElement | null>(null);
  const deleteDialogRequest = useRef<AbortController | null>(null);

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
        const next = await sourcesClient.sourceDetail(sourceId, { evidenceSpanId }, controller.signal);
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
      deleteDialogRequest.current?.abort();
      deleteDialogRequest.current = null;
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
    void deleteOperation.operationId;
    void observationCycle;
    const controller = new AbortController();
    let active = true;
    setObservation({ kind: 'POLLING' });
    void (async () => {
      const result = await observeDurableOperation({
        signal: controller.signal,
        readReceipt: async (signal) => {
          const next = await sourcesClient.sourceDeleteStatus(deleteOperation.sourceId, signal);
          if (next === null) throw new Error('the committed delete operation has no status receipt');
          return {
            outcome: next.status === 'pending' ? ('PROCESSING' as const) : ('FINAL' as const),
            operation: next,
          };
        },
        onTransientError: (failure) => active && setObservationError(() => failure),
      });
      if (!active) return;
      if (result.kind === 'FINAL') {
        setDeleteOperation(result.receipt.operation);
        setObservationError(null);
      } else if (result.kind === 'PAUSED') {
        setObservation(result);
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [deleteOperation?.operationId, deleteOperation?.sourceId, deleteOperation?.status, observationCycle]);

  useEffect(() => {
    if (deleteOperation?.status !== 'pending' || observation.kind !== 'PAUSED' || observation.reason !== 'PAGE_HIDDEN') {
      return undefined;
    }
    const resumeWhenVisible = () => {
      if (document.visibilityState !== 'hidden') setObservationCycle((value) => value + 1);
    };
    document.addEventListener('visibilitychange', resumeWhenVisible);
    return () => document.removeEventListener('visibilitychange', resumeWhenVisible);
  }, [deleteOperation?.status, observation]);

  const loadDeletePreview = async (mode: DeletePreview['mode']) => {
    if (detail === null) return;
    deleteDialogRequest.current?.abort();
    const controller = new AbortController();
    deleteDialogRequest.current = controller;
    setBusy(true);
    setCommandError(null);
    setDeleteDialog({ mode, preview: null, page: null, cursor: -1, history: [], error: null });
    try {
      const preview = await sourcesClient.sourceDeletePreview(
        mode === 'DELETE_SOURCE_KEEP_COGNITION'
          ? { sourceId, expectedSourceGeneration: detail.sourceGeneration, mode }
          : {
              sourceId,
              expectedSourceGeneration: detail.sourceGeneration,
              mode,
              requestId: crypto.randomUUID(),
            },
        controller.signal,
      );
      if (deleteDialogRequest.current !== controller || controller.signal.aborted) return;
      setDeleteDialog({
        mode,
        preview,
        page: preview.mode === 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS' ? { items: preview.items, nextOrdinal: preview.nextOrdinal } : null,
        cursor: -1,
        history: [],
        error: null,
      });
    } catch (failure) {
      if (deleteDialogRequest.current === controller && !controller.signal.aborted) {
        setDeleteDialog((current) => (current === null ? null : { ...current, error: failure }));
      }
    } finally {
      if (deleteDialogRequest.current === controller) {
        deleteDialogRequest.current = null;
        setBusy(false);
      }
    }
  };

  const openDeletePreview = () => loadDeletePreview('DELETE_SOURCE_KEEP_COGNITION');

  const confirmDelete = async () => {
    const preview = deleteDialog?.preview;
    if (preview === null || preview === undefined) return;
    setDeleteCommitBusy(true);
    setBusy(true);
    setCommandError(null);
    try {
      const result = await sourcesClient.deleteSource(
        preview.mode === 'DELETE_SOURCE_KEEP_COGNITION'
          ? { sourceId, mode: preview.mode, expectedSourceGeneration: preview.sourceGeneration }
          : { sourceId, mode: preview.mode, previewId: preview.previewId },
      );
      await invalidateCache('sources', ...(preview.mode === 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS' ? ['hive' as const] : []));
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
      setDeleteCommitBusy(false);
      setBusy(false);
    }
  };

  const retryDelete = async () => {
    if (deleteOperation === null) return;
    setBusy(true);
    setCommandError(null);
    try {
      setDeleteOperation(
        await sourcesClient.retrySourceDelete({
          operationId: deleteOperation.operationId,
          expectedDeletionGeneration: deleteOperation.deletionGeneration,
        }),
      );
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

  const loadSpanPage = async (nextCursor: string | null, nextHistory: Array<string | null>) => {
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

  const loadPreviewItemPage = async (nextCursor: number, nextHistory: number[]) => {
    const preview = deleteDialog?.preview;
    if (preview?.mode !== 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS') return;
    deleteDialogRequest.current?.abort();
    const controller = new AbortController();
    deleteDialogRequest.current = controller;
    setBusy(true);
    try {
      const page = await sourcesClient.sourceDeletePreviewItems(
        {
          previewId: preview.previewId,
          afterOrdinal: nextCursor,
        },
        controller.signal,
      );
      if (deleteDialogRequest.current !== controller || controller.signal.aborted) return;
      setDeleteDialog((current) =>
        current?.preview?.mode === 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS' && current.preview.previewId === preview.previewId
          ? { ...current, page, cursor: nextCursor, history: nextHistory, error: null }
          : current,
      );
    } catch (failure) {
      if (deleteDialogRequest.current === controller && !controller.signal.aborted) {
        setDeleteDialog((current) => (current === null ? null : { ...current, error: failure }));
      }
    } finally {
      if (deleteDialogRequest.current === controller) {
        deleteDialogRequest.current = null;
        setBusy(false);
      }
    }
  };

  if (deleteOperation !== null) {
    return (
      <SourceDeletionStatus
        operation={deleteOperation}
        locale={locale}
        busy={busy}
        warning={deleteWarning}
        commandError={commandError}
        observationError={observationError}
        observation={observation}
        onRetry={() => void retryDelete()}
        onRecheck={() => {
          setObservationError(null);
          setObservationCycle((value) => value + 1);
        }}
      />
    );
  }
  if (error !== null) return <p role="alert">{commandErrorText(error, locale)}</p>;
  if (detail === null) return <p>{t('cognitionLoading', locale)}</p>;
  return (
    <SourceInspectorView
      detail={detail}
      locale={locale}
      folders={folders}
      organizationName={organizationName}
      organizationFolderId={organizationFolderId}
      organizationError={organizationError}
      busy={busy}
      commandError={commandError}
      observationError={observationError}
      updateCommitted={updateCommitted}
      spanCursor={spanCursor}
      spanCursorHistory={spanCursorHistory}
      focusedSpan={focusedSpan}
      deleteDialog={deleteDialog}
      deleteCommitBusy={deleteCommitBusy}
      onOrganizationName={setOrganizationName}
      onOrganizationFolder={setOrganizationFolderId}
      onSaveOrganization={() => void saveOrganization()}
      onUpdateFile={(file) => void updateFile(file)}
      onSpanPage={(cursor, history) => void loadSpanPage(cursor, history)}
      onOpenDelete={() => void openDeletePreview()}
      onDeleteMode={(mode) => void loadDeletePreview(mode)}
      onDeletePage={(cursor, history) => void loadPreviewItemPage(cursor, history)}
      onConfirmDelete={() => void confirmDelete()}
      onCloseDelete={() => {
        const request = deleteDialogRequest.current;
        if (request !== null) {
          deleteDialogRequest.current = null;
          request.abort();
          setBusy(false);
        }
        setDeleteDialog(null);
      }}
    />
  );
}
