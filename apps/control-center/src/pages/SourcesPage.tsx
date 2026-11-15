import { hasAgentProvider } from '@sapilume/core/agent-connection-contract';
import { type SourceFolder, type SourceLibraryResponse, SourceLibraryResponseSchema } from '@sapilume/core/control-center/sources-contract';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { commandErrorText } from '../api/command-error';
import { sourcesClient } from '../api/sources-client';
import { PageHeader } from '../components/PageHeader';
import primitives from '../components/primitives.module.css';
import { type VirtualLoadToIndexResult, VirtualWindow } from '../components/VirtualWindow';
import { globalReadState } from '../display-cache/global-read-state';
import {
  cacheProtection,
  sameCacheIdentity,
  sameCacheProtection,
  responseMatchesProtection,
  type DisplayCacheProtection,
  cacheResponse,
  purgeSessionCacheSpace,
  readCachedResponse,
} from '../display-cache/read-model-cache';
import { useReadModelConvergence } from '../display-cache/use-read-model-convergence';
import space from '../features/cognition-space/cognition-space.module.css';
import { SpaceDeliveryBanner } from '../features/cognition-space/SpaceDeliveryBanner';
import { ConversationHistoryPanel } from '../features/conversation-history/ConversationHistoryPanel';
import { DirectorySyncPanel } from '../features/directory-sync/DirectorySyncPanel';
import { translate as t } from '../i18n';
import { useInspector } from '../inspector/InspectorProvider';
import { useSession } from '../session/SessionProvider';
import { sessionCacheRevision } from '../session/session-state';
import type { PageEntryProps } from './page-entry';
import { SourceFolderSelect } from './SourceFolderSelect';
import { buildSourceFolderTree, mergeDeletedSourceFolder, sourceFolderPath, validSourceFolderParents } from './source-folder-state';

export default function SourcesPage({ eyebrow, title, displayTitle }: PageEntryProps) {
  const { refresh, session } = useSession();
  const { openInspector } = useInspector();
  const locale = session?.userControl.locale ?? 'en';
  const [kind, setKind] = useState<'AGENT_CONVERSATION' | 'FILE' | 'VERIFIED_OBSERVATION' | 'USER_COMMAND' | 'WEB' | ''>('');
  const [coverage, setCoverage] = useState<'WAITING' | 'PROCESSED' | 'FAILED' | ''>('');
  const [searchParams, setSearchParams] = useSearchParams();
  const folderId = searchParams.get('folder') ?? '';
  const [originAgentId, setOriginAgentId] = useState('');
  const [receivedAfter, setReceivedAfter] = useState('');
  const [receivedBefore, setReceivedBefore] = useState('');
  const [folderSnapshot, setFolders] = useState<{ revision: string; value: readonly SourceFolder[] } | null>(null);
  const [newFolderName, setNewFolderName] = useState('');
  const [folderDraft, setFolderDraft] = useState<{ folderId: string; name: string; parentId: string } | null>(null);
  const [dataSnapshot, setData] = useState<{ revision: string; value: SourceLibraryResponse } | null>(null);
  const [queryFailure, setQueryError] = useState<{ revision: string; value: unknown } | null>(null);
  const [folderFailure, setFolderError] = useState<{ revision: string; value: unknown } | null>(null);
  const [commandError, setCommandError] = useState<unknown | null>(null);
  const [cacheError, setCacheError] = useState<unknown | null>(null);
  const [busy, setBusy] = useState(false);
  const [commandBusy, setCommandBusy] = useState(false);
  const folderCommand = useRef<AbortController | null>(null);
  const folderRead = useRef<{ revision: string; protection: DisplayCacheProtection; controller: AbortController } | null>(null);
  const selectedFolderId = useRef(folderId);
  useLayoutEffect(() => {
    selectedFolderId.current = folderId;
  }, [folderId]);
  const folderSelector = useRef<HTMLSelectElement | HTMLButtonElement>(null);
  const deletedFolderFocus = useRef<Element | null>(null);
  useLayoutEffect(() => {
    const trigger = deletedFolderFocus.current;
    deletedFolderFocus.current = null;
    if (trigger !== null && (document.activeElement === trigger || document.activeElement === document.body)) folderSelector.current?.focus();
  });
  const readRequest = useRef<AbortController | null>(null);
  const cacheRevision = sessionCacheRevision(session, 'sources');
  const queryKey = [kind || 'all', coverage || 'all', folderId || 'all', originAgentId || 'all', receivedAfter || 'start', receivedBefore || 'end'].join(':');
  const resetKey = `${cacheRevision}:${queryKey}`;
  const folders = folderSnapshot?.revision === cacheRevision ? folderSnapshot.value : [];
  const data = dataSnapshot?.revision === resetKey ? dataSnapshot.value : null;
  const queryError = queryFailure?.revision === resetKey ? queryFailure.value : folderFailure?.revision === cacheRevision ? folderFailure.value : null;
  const convergence = useReadModelConvergence(data?.readModel.readiness ?? null, busy || commandBusy, resetKey);
  useLayoutEffect(() => {
    void cacheRevision;
    setCommandBusy(false);
    setCommandError(null);
    setCacheError(null);
    return () => {
      folderCommand.current?.abort();
      folderCommand.current = null;
    };
  }, [cacheRevision]);
  const sourceQuery = useCallback(
    (cursor?: string) => ({
      cursor,
      sourceKind: kind || undefined,
      coverageState: coverage || undefined,
      folderId: folderId || undefined,
      originAgentId: originAgentId || undefined,
      receivedAfterMs: receivedAfter === '' ? undefined : Date.parse(receivedAfter),
      receivedBeforeMs: receivedBefore === '' ? undefined : Date.parse(receivedBefore),
    }),
    [coverage, folderId, kind, originAgentId, receivedAfter, receivedBefore],
  );
  const invalidateSourcesCache = async (signal: AbortSignal) => {
    if (session === null || signal.aborted) return;
    try {
      await purgeSessionCacheSpace(session, 'sources');
      if (!signal.aborted) setCacheError(null);
    } catch (failure) {
      if (!signal.aborted) setCacheError(failure);
    }
    if (!signal.aborted) await refresh().catch(() => undefined);
  };

  const clearProtectedView = useCallback(() => {
    folderRead.current?.controller.abort();
    folderCommand.current?.abort();
    folderCommand.current = null;
    setData(null);
    setFolders(null);
    setFolderError(null);
    setFolderDraft(null);
    setCommandError(null);
    setCommandBusy(false);
  }, []);
  const startFolderRead = useCallback(
    (protection: DisplayCacheProtection) => {
      folderRead.current?.controller.abort();
      const controller = new AbortController();
      folderRead.current = { revision: cacheRevision, protection, controller };
      const isCurrent = () => !controller.signal.aborted && folderRead.current?.controller === controller;
      setFolderError(null);
      void sourcesClient
        .sourceFolders(controller.signal)
        .then((response) => isCurrent() && setFolders({ revision: cacheRevision, value: response.folders }))
        .catch((failure) => isCurrent() && setFolderError({ revision: cacheRevision, value: failure }));
    },
    [cacheRevision],
  );
  const loadInitial = useCallback(
    async (signal: AbortSignal) => {
      setBusy(true);
      setQueryError(null);
      let confirmed = false;
      try {
        if (session !== null) {
          if (folderRead.current?.revision !== cacheRevision) startFolderRead(cacheProtection(session, 'sources'));
          const cached = await readCachedResponse(SourceLibraryResponseSchema, 'sources', queryKey, signal);
          if (signal.aborted) return;
          confirmed = true;
          if (!sameCacheIdentity(cached.protection, cacheProtection(session, 'sources'))) {
            clearProtectedView();
            return;
          }
          setData((current) => (current !== null && !responseMatchesProtection(current.value, cached.protection) ? null : current));
          if (
            folderRead.current === null ||
            folderRead.current.controller.signal.aborted ||
            !sameCacheProtection(folderRead.current.protection, cached.protection)
          ) {
            clearProtectedView();
            startFolderRead(cached.protection);
          }
          if (cached.value !== null) setData({ revision: resetKey, value: cached.value });
        }
        const next = await sourcesClient.sources(sourceQuery(), signal);
        if (signal.aborted) return;
        if (session !== null) {
          void cacheResponse(session, 'sources', queryKey, next, signal).catch(() => undefined);
        }
        setData({ revision: resetKey, value: next });
      } catch (failure) {
        if (!signal.aborted) {
          if (!confirmed) clearProtectedView();
          setData(null);
          setQueryError({ revision: resetKey, value: failure });
        }
      } finally {
        if (!signal.aborted) setBusy(false);
      }
    },
    [cacheRevision, clearProtectedView, queryKey, session, sourceQuery, resetKey, startFolderRead],
  );
  const loadToIndex = async (targetIndex: number): Promise<VirtualLoadToIndexResult> => {
    const signal = readRequest.current?.signal;
    if (data === null || signal === undefined || signal.aborted) return { outcome: 'CANCELLED' };
    if (targetIndex < data.rows.length) return { outcome: 'REACHED' };
    setBusy(true);
    setQueryError(null);
    let current = data;
    const seenCursors = new Set<string>();
    try {
      const rows = [...data.rows];
      while (targetIndex >= rows.length && current.nextCursor !== null) {
        if (signal.aborted) return { outcome: 'CANCELLED' };
        if (seenCursors.has(current.nextCursor)) throw new Error('SOURCE_CURSOR_LOOP');
        seenCursors.add(current.nextCursor);
        const next = await sourcesClient.sources(sourceQuery(current.nextCursor), signal);
        if (signal.aborted) return { outcome: 'CANCELLED' };
        for (const row of next.rows) rows.push(row);
        current = next;
      }
      setData({ revision: resetKey, value: { ...current, rows } });
      return targetIndex < rows.length ? { outcome: 'REACHED' } : { outcome: 'END', lastIndex: rows.length === 0 ? null : rows.length - 1 };
    } catch (failure) {
      if (signal.aborted) return { outcome: 'CANCELLED' };
      setQueryError({ revision: resetKey, value: failure });
      throw failure;
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

  useEffect(() => {
    void convergence.revision;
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
  }, [convergence.revision, convergence.visible, loadInitial, resetKey]);
  useEffect(() => {
    void cacheRevision;
    return () => {
      folderRead.current?.controller.abort();
      folderRead.current = null;
    };
  }, [cacheRevision]);
  const folderTree = useMemo(() => buildSourceFolderTree(folders), [folders]);
  const folderOptions = folderTree.options;
  const selectedFolder = folderTree.byId.get(folderId);
  const selectedFolderInvalid = folderTree.invalidIds.has(folderId);
  const validParentFolders = useMemo(() => validSourceFolderParents(folderTree, selectedFolder?.folderId ?? null), [folderTree, selectedFolder]);
  const draft = folderDraft?.folderId === folderId ? folderDraft : null;
  const editFolderName = draft?.name ?? selectedFolder?.displayName ?? '';
  const folderParentId = draft?.parentId ?? selectedFolder?.parentFolderId ?? '';
  const selectFolder = (nextFolderId: string) => {
    selectedFolderId.current = nextFolderId;
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (nextFolderId === '') next.delete('folder');
        else next.set('folder', nextFolderId);
        return next;
      },
      { replace: true },
    );
    setFolderDraft(null);
  };
  const createFolder = async () => {
    if (newFolderName.trim().length === 0 || folderCommand.current !== null) return;
    const controller = new AbortController();
    folderCommand.current = controller;
    setCommandBusy(true);
    setCommandError(null);
    try {
      const created = await sourcesClient.createSourceFolder({
        parentFolderId: folderId || null,
        displayName: newFolderName.trim(),
      });
      if (controller.signal.aborted) return;
      setFolders((current) => (current?.revision === cacheRevision ? { ...current, value: [...current.value, created] } : current));
      setNewFolderName((current) => (current === newFolderName ? '' : current));
    } catch (failure) {
      if (!controller.signal.aborted) setCommandError(failure);
    } finally {
      if (folderCommand.current === controller) {
        folderCommand.current = null;
        setCommandBusy(false);
      }
    }
  };
  const updateFolder = async () => {
    if (selectedFolder === undefined || editFolderName.trim().length === 0 || folderCommand.current !== null) return;
    const controller = new AbortController();
    folderCommand.current = controller;
    setCommandBusy(true);
    setCommandError(null);
    try {
      const updated = await sourcesClient.updateSourceFolder({
        folderId: selectedFolder.folderId,
        parentFolderId: folderParentId || null,
        displayName: editFolderName.trim(),
        expectedFolderRevision: selectedFolder.folderRevision,
      });
      if (controller.signal.aborted) return;
      setFolders((current) =>
        current?.revision === cacheRevision
          ? {
              ...current,
              value: current.value.map((folder) => (folder.folderId === updated.folderId ? updated : folder)),
            }
          : current,
      );
      await invalidateSourcesCache(controller.signal);
    } catch (failure) {
      if (!controller.signal.aborted) setCommandError(failure);
    } finally {
      if (folderCommand.current === controller) {
        folderCommand.current = null;
        setCommandBusy(false);
      }
    }
  };
  const deleteFolder = async () => {
    if (selectedFolder === undefined || folderCommand.current !== null) return;
    const trigger = document.activeElement;
    const controller = new AbortController();
    folderCommand.current = controller;
    setCommandBusy(true);
    setCommandError(null);
    try {
      const deleted = await sourcesClient.deleteSourceFolder({
        folderId: selectedFolder.folderId,
        expectedFolderRevision: selectedFolder.folderRevision,
      });
      if (controller.signal.aborted) return;
      const parentFolderId = selectedFolder.parentFolderId;
      setFolders((current) =>
        current?.revision === cacheRevision
          ? {
              ...current,
              value: mergeDeletedSourceFolder(current.value, selectedFolder.folderId, deleted),
            }
          : current,
      );
      setData((current) =>
        current === null || current.revision !== resetKey
          ? current
          : {
              ...current,
              value: {
                ...current.value,
                rows: current.value.rows.map((row) => (row.folderId === selectedFolder.folderId ? { ...row, folderId: parentFolderId } : row)),
              },
            },
      );
      if (selectedFolderId.current === selectedFolder.folderId) {
        selectFolder(parentFolderId ?? '');
        const disabledTriggerLostFocus = document.activeElement === document.body && trigger instanceof HTMLButtonElement && trigger.disabled;
        if (document.activeElement === trigger || disabledTriggerLostFocus) deletedFolderFocus.current = trigger;
      }
      await invalidateSourcesCache(controller.signal);
    } catch (failure) {
      if (!controller.signal.aborted) setCommandError(failure);
    } finally {
      if (folderCommand.current === controller) {
        folderCommand.current = null;
        setCommandBusy(false);
      }
    }
  };
  const rows = useMemo(() => data?.rows ?? [], [data]);
  const readState = globalReadState({ data, queryError, rowCount: rows.length });
  const readModel = data?.readModel ?? null;
  const rowsVisible = readState.kind === 'ready-data' || readState.kind === 'updating' || readState.kind === 'degraded';
  if (session === null) return null;
  return (
    <div className={primitives.pageStack} data-page-stack>
      <PageHeader eyebrow={eyebrow} title={title} displayTitle={displayTitle} description={t('sourcesDescription', locale)} />
      {readModel === null ? null : (
        <SpaceDeliveryBanner kind="sources" locale={locale} visibleCount={rows.length} readiness={readModel.readiness} backlogCount={readModel.backlogCount} />
      )}
      <section
        className={space.layout}
        aria-label={title}
        aria-busy={readState.kind === 'loading' || readState.kind === 'updating' || busy}
        data-read-state={readState.kind}
      >
        <aside className={space.rail}>
          <div className={space.filters}>
            <label>
              <span className={space.muted}>{t('sourcesTitle', locale)}</span>
              <select value={kind} onChange={(event) => setKind(event.target.value as typeof kind)}>
                <option value="">{t('sourcesTitle', locale)}</option>
                <option value="AGENT_CONVERSATION">{t('sourceConversation', locale)}</option>
                <option value="FILE">{t('sourceFile', locale)}</option>
                <option value="VERIFIED_OBSERVATION">Verified observation</option>
                <option value="USER_COMMAND">User command</option>
                <option value="WEB">{t('sourceWeb', locale)}</option>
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
            <SourceFolderSelect
              resetKey={cacheRevision}
              controlRef={folderSelector}
              options={folderOptions}
              value={folderId}
              label={locale === 'zh' ? '文件夹' : 'Folder'}
              emptyLabel={locale === 'zh' ? '全部来源' : 'All Sources'}
              locale={locale}
              onChange={selectFolder}
            />
            <label>
              <span className={space.muted}>Agent</span>
              <select value={originAgentId} onChange={(event) => setOriginAgentId(event.target.value)}>
                <option value="">{locale === 'zh' ? '全部 Agent' : 'All Agents'}</option>
                {session.agents.filter(hasAgentProvider).map((agent) => (
                  <option key={agent.provider.agentRegistrationId} value={agent.provider.agentRegistrationId}>
                    {agent.displayName}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span className={space.muted}>{locale === 'zh' ? '接收时间起点' : 'Received after'}</span>
              <input type="datetime-local" value={receivedAfter} onChange={(event) => setReceivedAfter(event.target.value)} />
            </label>
            <label>
              <span className={space.muted}>{locale === 'zh' ? '接收时间终点' : 'Received before'}</span>
              <input type="datetime-local" value={receivedBefore} onChange={(event) => setReceivedBefore(event.target.value)} />
            </label>
            <label>
              <span className={space.muted}>{locale === 'zh' ? '新文件夹名称' : 'New folder name'}</span>
              <input value={newFolderName} maxLength={512} onChange={(event) => setNewFolderName(event.target.value)} />
            </label>
            <button
              type="button"
              disabled={busy || commandBusy || selectedFolderInvalid || newFolderName.trim().length === 0}
              onClick={() => void createFolder()}
            >
              {locale === 'zh' ? (folderId ? '新建子文件夹' : '新建文件夹') : folderId ? 'New child' : 'New folder'}
            </button>
            {selectedFolder === undefined ? null : (
              <>
                <label>
                  <span className={space.muted}>{locale === 'zh' ? '名称' : 'Name'}</span>
                  <input
                    value={editFolderName}
                    maxLength={512}
                    onChange={(event) => setFolderDraft({ folderId, name: event.target.value, parentId: folderParentId })}
                  />
                </label>
                <SourceFolderSelect
                  resetKey={cacheRevision}
                  options={validParentFolders}
                  value={folderParentId}
                  label={locale === 'zh' ? '上级文件夹' : 'Parent folder'}
                  emptyLabel={locale === 'zh' ? '顶层' : 'Top level'}
                  locale={locale}
                  onChange={(parentId) => setFolderDraft({ folderId, name: editFolderName, parentId })}
                />
                <button
                  type="button"
                  disabled={busy || commandBusy || selectedFolderInvalid || editFolderName.trim().length === 0}
                  onClick={() => void updateFolder()}
                >
                  {locale === 'zh' ? '保存名称和位置' : 'Save name and location'}
                </button>
                <button type="button" disabled={busy || commandBusy || selectedFolderInvalid} onClick={() => void deleteFolder()}>
                  {locale === 'zh' ? '删除文件夹' : 'Delete folder'}
                </button>
              </>
            )}
          </div>
        </aside>
        <div className={space.stage}>
          {folderTree.invalidIds.size > 0 ? (
            <p role="alert">
              {locale === 'zh'
                ? `${folderTree.invalidIds.size} 个文件夹的层级数据异常。这些文件夹仍可筛选，但暂不可修改。`
                : `${folderTree.invalidIds.size} folders have invalid hierarchy data. They remain available for filtering, but cannot be modified.`}
            </p>
          ) : null}
          {readState.kind === 'failed' ? (
            <p role="alert">{typeof readState.error === 'string' ? readState.error : commandErrorText(readState.error, locale)}</p>
          ) : null}
          {commandError !== null ? <p role="alert">{commandErrorText(commandError, locale)}</p> : null}
          {cacheError !== null ? <p role="alert">{t('displayCacheCleanupFailed', locale)}</p> : null}
          {data?.exactQuoteReadiness === 'UPDATING' ? (
            <p role="status">{locale === 'zh' ? '原文定位索引正在更新。' : 'Exact-quote targeting is updating.'}</p>
          ) : null}
          {data?.exactQuoteReadiness === 'FAILED' ? (
            <p role="alert">{locale === 'zh' ? '原文定位暂不可用。' : 'Exact-quote targeting is unavailable.'}</p>
          ) : null}
          {readState.kind === 'loading' ? <p role="status">{t('cognitionLoading', locale)}</p> : null}
          {readState.kind === 'ready-empty' ? <p>{t('cognitionEmptySources', locale)}</p> : null}
          {rowsVisible ? (
            <VirtualWindow
              items={rows}
              rowHeight={92}
              viewportHeight={520}
              ariaLabel={locale === 'zh' ? '来源列表' : 'Sources list'}
              totalCount={data?.totalCount ?? rows.length}
              loadToIndex={loadToIndex}
              itemKey={(row) => row.sourceId}
              renderRow={(row, _index, focus) => (
                <button
                  {...focus}
                  type="button"
                  className={space.rowButton}
                  onClick={(event) => openInspector({ kind: 'source', id: row.sourceId }, event.currentTarget)}
                >
                  <strong>{row.displayName ?? row.sourceKind}</strong>
                  <span className={space.rowMeta}>
                    {new Date(row.receivedAtMs).toLocaleString(locale)} · {row.latestRevisionKind}
                  </span>
                  <span className={space.rowMeta}>
                    {row.folderId === null
                      ? locale === 'zh'
                        ? '未归档'
                        : 'Unfiled'
                      : (sourceFolderPath(folderTree, row.folderId) ?? (locale === 'zh' ? '文件夹路径不可用' : 'Folder path unavailable'))}{' '}
                    · {row.lifecycleState} · {row.coverageState} · {row.evidenceSpanCount} spans
                  </span>
                </button>
              )}
            />
          ) : null}
          {busy ? <p className={space.muted}>{t('cognitionLoading', locale)}</p> : null}
        </div>
      </section>
      <ConversationHistoryPanel
        locale={locale}
        agents={session.agents.filter(hasAgentProvider).map((agent) => ({
          agentRegistrationId: agent.provider.agentRegistrationId,
          displayName: agent.displayName,
        }))}
      />
      <DirectorySyncPanel locale={locale} />
    </div>
  );
}
