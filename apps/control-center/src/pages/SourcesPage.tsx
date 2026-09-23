import { hasAgentProvider } from '@sapilume/core/agent-connection-contract';
import { type SourceFolder, type SourceLibraryResponse, SourceLibraryResponseSchema } from '@sapilume/core/control-center/sources-contract';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { commandErrorText } from '../api/command-error';
import { sourcesClient } from '../api/sources-client';
import { PageHeader } from '../components/PageHeader';
import primitives from '../components/primitives.module.css';
import { type VirtualLoadToIndexResult, VirtualWindow } from '../components/VirtualWindow';
import { globalReadState } from '../display-cache/global-read-state';
import { cacheResponse, purgeSessionCacheSpace, readCachedResponse } from '../display-cache/read-model-cache';
import { sessionCacheRevision } from '../session/session-state';
import { useReadModelConvergence } from '../display-cache/use-read-model-convergence';
import space from '../features/cognition-space/cognition-space.module.css';
import { SpaceDeliveryBanner } from '../features/cognition-space/SpaceDeliveryBanner';
import { ConversationHistoryPanel } from '../features/conversation-history/ConversationHistoryPanel';
import { DirectorySyncPanel } from '../features/directory-sync/DirectorySyncPanel';
import { translate as t } from '../i18n';
import { useInspector } from '../inspector/InspectorProvider';
import { useSession } from '../session/SessionProvider';
import type { PageEntryProps } from './page-entry';
import { mergeDeletedSourceFolder } from './source-folder-state';

export default function SourcesPage({ eyebrow, title, displayTitle }: PageEntryProps) {
  const { refresh, session } = useSession();
  const { openInspector } = useInspector();
  const locale = session?.userControl.locale ?? 'en';
  const [kind, setKind] = useState<'AGENT_CONVERSATION' | 'FILE' | 'VERIFIED_OBSERVATION' | 'USER_COMMAND' | 'WEB' | ''>('');
  const [coverage, setCoverage] = useState<'WAITING' | 'PROCESSED' | 'FAILED' | ''>('');
  const [folderId, setFolderId] = useState('');
  const [originAgentId, setOriginAgentId] = useState('');
  const [receivedAfter, setReceivedAfter] = useState('');
  const [receivedBefore, setReceivedBefore] = useState('');
  const [folderSnapshot, setFolders] = useState<{ revision: string; value: readonly SourceFolder[] } | null>(null);
  const [newFolderName, setNewFolderName] = useState('');
  const [editFolderName, setEditFolderName] = useState('');
  const [folderParentId, setFolderParentId] = useState('');
  const [dataSnapshot, setData] = useState<{ revision: string; value: SourceLibraryResponse } | null>(null);
  const [queryFailure, setQueryError] = useState<{ revision: string; value: unknown } | null>(null);
  const [folderFailure, setFolderError] = useState<{ revision: string; value: unknown } | null>(null);
  const [commandError, setCommandError] = useState<unknown | null>(null);
  const [cacheError, setCacheError] = useState<unknown | null>(null);
  const [busy, setBusy] = useState(false);
  const [commandBusy, setCommandBusy] = useState(false);
  const folderCommand = useRef<AbortController | null>(null);
  const selectedFolderId = useRef('');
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

  const loadInitial = useCallback(
    async (signal: AbortSignal) => {
      setBusy(true);
      setQueryError(null);
      try {
        if (session !== null) {
          const cached = await readCachedResponse(SourceLibraryResponseSchema, 'sources', queryKey).catch(() => null);
          if (signal.aborted) return;
          if (cached !== null) setData({ revision: resetKey, value: cached.value });
        }
        const next = await sourcesClient.sources(sourceQuery(), signal);
        if (signal.aborted) return;
        if (session !== null) {
          void cacheResponse(session, 'sources', queryKey, next).catch(() => undefined);
        }
        setData({ revision: resetKey, value: next });
      } catch (failure) {
        if (!signal.aborted) setQueryError({ revision: resetKey, value: failure });
      } finally {
        if (!signal.aborted) setBusy(false);
      }
    },
    [queryKey, session, sourceQuery, resetKey],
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
      while (targetIndex >= current.rows.length && current.nextCursor !== null) {
        if (signal.aborted) return { outcome: 'CANCELLED' };
        if (seenCursors.has(current.nextCursor)) throw new Error('SOURCE_CURSOR_LOOP');
        seenCursors.add(current.nextCursor);
        const next = await sourcesClient.sources(sourceQuery(current.nextCursor), signal);
        if (signal.aborted) return { outcome: 'CANCELLED' };
        current = { ...next, rows: [...current.rows, ...next.rows] };
      }
      setData({ revision: resetKey, value: current });
      return targetIndex < current.rows.length
        ? { outcome: 'REACHED' }
        : { outcome: 'END', lastIndex: current.rows.length === 0 ? null : current.rows.length - 1 };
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
    const controller = new AbortController();
    setFolderError(null);
    void sourcesClient
      .sourceFolders(controller.signal)
      .then((response) => !controller.signal.aborted && setFolders({ revision: cacheRevision, value: response.folders }))
      .catch((failure) => !controller.signal.aborted && setFolderError({ revision: cacheRevision, value: failure }));
    return () => controller.abort();
  }, [cacheRevision]);
  const folderOptions = useMemo(() => {
    const children = new Map<string | null, SourceFolder[]>();
    for (const folder of folders) {
      const siblings = children.get(folder.parentFolderId) ?? [];
      siblings.push(folder);
      children.set(folder.parentFolderId, siblings);
    }
    const result: Array<{ folder: SourceFolder; depth: number }> = [];
    const visit = (parent: string | null, depth: number) => {
      for (const folder of (children.get(parent) ?? []).sort((left, right) => left.displayName.localeCompare(right.displayName))) {
        result.push({ folder, depth });
        visit(folder.folderId, depth + 1);
      }
    };
    visit(null, 0);
    return result;
  }, [folders]);
  const folderPaths = useMemo(() => {
    const paths = new Map<string, string>();
    for (const { folder } of folderOptions) {
      const parentPath = folder.parentFolderId === null ? null : paths.get(folder.parentFolderId);
      paths.set(folder.folderId, parentPath === undefined || parentPath === null ? folder.displayName : `${parentPath} / ${folder.displayName}`);
    }
    return paths;
  }, [folderOptions]);
  const selectedFolder = folders.find((folder) => folder.folderId === folderId);
  const validParentFolders = useMemo(() => {
    if (selectedFolder === undefined) return folderOptions;
    const byId = new Map(folders.map((folder) => [folder.folderId, folder]));
    return folderOptions.filter(({ folder }) => {
      let cursor: SourceFolder | undefined = folder;
      while (cursor !== undefined) {
        if (cursor.folderId === selectedFolder.folderId) return false;
        cursor = cursor.parentFolderId === null ? undefined : byId.get(cursor.parentFolderId);
      }
      return true;
    });
  }, [folderOptions, folders, selectedFolder]);
  const selectFolder = (nextFolderId: string) => {
    selectedFolderId.current = nextFolderId;
    const selected = folders.find((folder) => folder.folderId === nextFolderId);
    setFolderId(nextFolderId);
    setEditFolderName(selected?.displayName ?? '');
    setFolderParentId(selected?.parentFolderId ?? '');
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
      if (selectedFolderId.current === selectedFolder.folderId) selectFolder(parentFolderId ?? '');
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
            <label>
              <span className={space.muted}>{locale === 'zh' ? '文件夹' : 'Folder'}</span>
              <select value={folderId} onChange={(event) => selectFolder(event.target.value)}>
                <option value="">{locale === 'zh' ? '全部来源' : 'All Sources'}</option>
                {folderOptions.map(({ folder, depth }) => (
                  <option key={folder.folderId} value={folder.folderId}>
                    {'— '.repeat(depth)}
                    {folder.displayName}
                  </option>
                ))}
              </select>
            </label>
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
            <button type="button" disabled={busy || commandBusy || newFolderName.trim().length === 0} onClick={() => void createFolder()}>
              {locale === 'zh' ? (folderId ? '新建子文件夹' : '新建文件夹') : folderId ? 'New child' : 'New folder'}
            </button>
            {selectedFolder === undefined ? null : (
              <>
                <label>
                  <span className={space.muted}>{locale === 'zh' ? '名称' : 'Name'}</span>
                  <input value={editFolderName} maxLength={512} onChange={(event) => setEditFolderName(event.target.value)} />
                </label>
                <label>
                  <span className={space.muted}>{locale === 'zh' ? '上级文件夹' : 'Parent folder'}</span>
                  <select value={folderParentId} onChange={(event) => setFolderParentId(event.target.value)}>
                    <option value="">{locale === 'zh' ? '顶层' : 'Top level'}</option>
                    {validParentFolders.map(({ folder, depth }) => (
                      <option key={folder.folderId} value={folder.folderId}>
                        {'— '.repeat(depth)}
                        {folder.displayName}
                      </option>
                    ))}
                  </select>
                </label>
                <button type="button" disabled={busy || commandBusy || editFolderName.trim().length === 0} onClick={() => void updateFolder()}>
                  {locale === 'zh' ? '保存名称和位置' : 'Save name and location'}
                </button>
                <button type="button" disabled={busy || commandBusy} onClick={() => void deleteFolder()}>
                  {locale === 'zh' ? '删除文件夹' : 'Delete folder'}
                </button>
              </>
            )}
          </div>
        </aside>
        <div className={space.stage}>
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
                    {(row.folderId === null ? null : folderPaths.get(row.folderId)) ?? (locale === 'zh' ? '未归档' : 'Unfiled')} · {row.lifecycleState} ·{' '}
                    {row.coverageState} · {row.evidenceSpanCount} spans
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
