import type {
  ConversationHistoryRangeView,
  ConversationHistoryStreamView,
  HistoryImportOperationView,
  HistoryImportPreviewView,
} from '@sapilume/core/control-center/conversation-history-contract';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { commandErrorText } from '../../api/command-error';
import { conversationHistoryClient } from '../../api/conversation-history-client';
import { ApiCommandError } from '../../api/transport';
import { Dialog } from '../../components/Dialog';
import inspector from '../../components/inspector-content.module.css';
import { type VirtualLoadToIndexResult, VirtualWindow } from '../../components/VirtualWindow';
import { translate as t } from '../../i18n';
import { observeDurableOperation } from '../durable-operation-observation';
import {
  historyFidelityLabelKey,
  historyImportStateLabelKey,
  historyMissingReasonLabelKey,
  historyOperationIsTerminal,
  historyOperationStateLabelKey,
  historyStreamStateLabelKey,
  rangeIsDirectlyImportable,
  rangeNeedsConfirmation,
} from './conversation-history-model';

interface HistoryAgentOption {
  readonly agentRegistrationId: string;
  readonly displayName: string;
}

interface StreamState {
  readonly stream: ConversationHistoryStreamView;
  readonly ranges: readonly ConversationHistoryRangeView[];
  readonly nextCursor: string | null;
  readonly totalRanges: number;
}

function missingReasonText(reason: string, locale: 'zh' | 'en'): string {
  const key = historyMissingReasonLabelKey(reason);
  return key === null ? reason : t(key, locale);
}

function mergeStreamPages(
  currentPage: readonly ConversationHistoryStreamView[],
  retainedPages: readonly ConversationHistoryStreamView[],
  exactStream: ConversationHistoryStreamView | null,
  removedStreamId: string | null,
): readonly ConversationHistoryStreamView[] {
  const merged = new Map<string, ConversationHistoryStreamView>();
  for (const stream of currentPage) merged.set(stream.historyStreamId, stream);
  for (const stream of retainedPages) {
    if (stream.historyStreamId !== removedStreamId && !merged.has(stream.historyStreamId)) {
      merged.set(stream.historyStreamId, stream);
    }
  }
  if (exactStream !== null) merged.set(exactStream.historyStreamId, exactStream);
  return [...merged.values()];
}

export function ConversationHistoryPanel(input: { readonly agents: readonly HistoryAgentOption[]; readonly locale: 'zh' | 'en' }) {
  const { agents, locale } = input;
  const [agentRegistrationId, setAgentRegistrationId] = useState(agents[0]?.agentRegistrationId ?? '');
  const [streams, setStreams] = useState<readonly ConversationHistoryStreamView[] | null>(null);
  const [selectedStreamId, setSelectedStreamId] = useState<string | null>(null);
  const [selectedStream, setSelectedStream] = useState<StreamState | null>(null);
  const [streamNextCursor, setStreamNextCursor] = useState<string | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [readerDriftSessionCount, setReaderDriftSessionCount] = useState(0);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<HistoryImportPreviewView | null>(null);
  const [operation, setOperation] = useState<HistoryImportOperationView | null>(null);
  const refreshEpoch = useRef(0);
  const refreshController = useRef<AbortController | null>(null);
  const operationController = useRef<AbortController | null>(null);
  const streamsRef = useRef<readonly ConversationHistoryStreamView[] | null>(null);
  const streamNextCursorRef = useRef<string | null>(null);
  const selectedStreamIdRef = useRef<string | null>(null);
  const lifetime = useRef<object | null>(null);
  useLayoutEffect(() => {
    void agentRegistrationId;
    lifetime.current = {};
    setBusy(false);
    setPreview(null);
    setOperation(null);
    setReaderDriftSessionCount(0);
    return () => {
      lifetime.current = null;
      refreshController.current?.abort();
      refreshController.current = null;
      operationController.current?.abort();
      operationController.current = null;
    };
  }, [agentRegistrationId]);

  useEffect(() => {
    if (!agents.some((agent) => agent.agentRegistrationId === agentRegistrationId)) {
      setAgentRegistrationId(agents[0]?.agentRegistrationId ?? '');
    }
  }, [agentRegistrationId, agents]);

  const refresh = useCallback(
    async (preferredStreamId: string | null) => {
      if (lifetime.current === null) return;
      refreshController.current?.abort();
      const controller = new AbortController();
      refreshController.current = controller;
      const epoch = ++refreshEpoch.current;
      setError(null);
      if (agentRegistrationId === '') {
        streamsRef.current = [];
        streamNextCursorRef.current = null;
        selectedStreamIdRef.current = null;
        setStreams([]);
        setStreamNextCursor(null);
        setSelectedStreamId(null);
        setSelectedStream(null);
        return;
      }
      try {
        const retainedStreams = streamsRef.current;
        const retainedNextCursor = streamNextCursorRef.current;
        const listed = await conversationHistoryClient.conversationHistoryStreams({ agentRegistrationId, limit: 50 }, controller.signal);
        if (controller.signal.aborted) return;
        let removedStreamId: string | null = null;
        let detail = null;
        if (preferredStreamId !== null) {
          try {
            detail = await conversationHistoryClient.conversationHistoryStream(preferredStreamId, { limit: 100 }, controller.signal);
          } catch (failure) {
            if (failure instanceof ApiCommandError && failure.status === 404) removedStreamId = preferredStreamId;
            else throw failure;
          }
        }
        if (controller.signal.aborted) return;
        if (detail === null) {
          const fallback = listed.streams[0] ?? null;
          detail =
            fallback === null ? null : await conversationHistoryClient.conversationHistoryStream(fallback.historyStreamId, { limit: 100 }, controller.signal);
        }
        if (epoch === refreshEpoch.current && !controller.signal.aborted) {
          const mergedStreams = mergeStreamPages(listed.streams, retainedStreams ?? [], detail?.stream ?? null, removedStreamId);
          const nextCursor = retainedStreams === null ? listed.nextCursor : retainedNextCursor;
          const nextSelectedStreamId = detail?.stream.historyStreamId ?? null;
          streamsRef.current = mergedStreams;
          streamNextCursorRef.current = nextCursor;
          selectedStreamIdRef.current = nextSelectedStreamId;
          setStreams(mergedStreams);
          setStreamNextCursor(nextCursor);
          setSelectedStreamId(nextSelectedStreamId);
          setSelectedStream(
            detail === null
              ? null
              : {
                  stream: detail.stream,
                  ranges: detail.ranges,
                  nextCursor: detail.nextCursor,
                  totalRanges: detail.totalRanges,
                },
          );
        }
      } catch (failure) {
        if (epoch === refreshEpoch.current && !controller.signal.aborted) setError(failure);
      }
    },
    [agentRegistrationId],
  );

  useEffect(() => {
    streamsRef.current = null;
    streamNextCursorRef.current = null;
    selectedStreamIdRef.current = null;
    setStreams(null);
    setStreamNextCursor(null);
    setSelectedStreamId(null);
    setSelectedStream(null);
    void refresh(null);
  }, [refresh]);

  const runCommand = async (command: (owner: object) => Promise<void>) => {
    const owner = lifetime.current;
    if (owner === null) return;
    setBusy(true);
    setError(null);
    try {
      await command(owner);
      if (lifetime.current !== owner) return;
      await refresh(selectedStreamIdRef.current);
    } catch (failure) {
      if (lifetime.current === owner) setError(failure);
    } finally {
      if (lifetime.current === owner) setBusy(false);
    }
  };

  const watchOperation = (watched: HistoryImportOperationView, owner: object) => {
    if (lifetime.current !== owner) return;
    setOperation(watched);
    operationController.current?.abort();
    operationController.current = null;
    if (historyOperationIsTerminal(watched.state)) return;
    const controller = new AbortController();
    operationController.current = controller;
    void observeDurableOperation({
      signal: controller.signal,
      readReceipt: async (signal) => {
        const receipt = await conversationHistoryClient.historyImportOperation(watched.operationId, signal);
        return {
          outcome: historyOperationIsTerminal(receipt.operation.state) ? ('FINAL' as const) : ('PROCESSING' as const),
          operation: receipt.operation,
        };
      },
      onTransientError: () => undefined,
    }).then((result) => {
      if (result.kind !== 'FINAL' || lifetime.current !== owner || operationController.current !== controller || controller.signal.aborted) return;
      setOperation(result.receipt.operation);
      void refresh(selectedStreamIdRef.current);
    });
  };

  const importRange = (streamId: string, historyRangeId: string) =>
    runCommand(async (owner) => {
      const requested = await conversationHistoryClient.requestHistoryImport(streamId, [historyRangeId]);
      watchOperation(requested.operation, owner);
    });

  const confirmPreview = () => {
    if (preview === null) return;
    void runCommand(async (owner) => {
      try {
        const confirmed = await conversationHistoryClient.confirmHistoryImportPreview(preview.requestId);
        if (lifetime.current !== owner) return;
        setPreview(null);
        watchOperation(confirmed.operation, owner);
      } catch (failure) {
        if (lifetime.current === owner && failure instanceof ApiCommandError && failure.code === 'HISTORY_IMPORT_PREVIEW_INVALID') setPreview(null);
        throw failure;
      }
    });
  };

  const selectStream = async (historyStreamId: string) => {
    refreshController.current?.abort();
    const controller = new AbortController();
    refreshController.current = controller;
    const epoch = ++refreshEpoch.current;
    selectedStreamIdRef.current = historyStreamId;
    setSelectedStreamId(historyStreamId);
    setSelectedStream(null);
    setError(null);
    try {
      const detail = await conversationHistoryClient.conversationHistoryStream(historyStreamId, { limit: 100 }, controller.signal);
      if (epoch !== refreshEpoch.current || controller.signal.aborted) return;
      setSelectedStream({
        stream: detail.stream,
        ranges: detail.ranges,
        nextCursor: detail.nextCursor,
        totalRanges: detail.totalRanges,
      });
    } catch (failure) {
      if (epoch === refreshEpoch.current && !controller.signal.aborted) setError(failure);
    }
  };

  const loadMore = async (state: StreamState, targetIndex: number): Promise<VirtualLoadToIndexResult> => {
    if (targetIndex < state.ranges.length) return { outcome: 'REACHED' };
    if (state.nextCursor === null) return { outcome: 'END', lastIndex: state.ranges.length === 0 ? null : state.ranges.length - 1 };
    refreshController.current?.abort();
    const controller = new AbortController();
    refreshController.current = controller;
    const epoch = refreshEpoch.current;
    setBusy(true);
    let ranges = [...state.ranges];
    let cursor: string | null = state.nextCursor;
    const seenCursors = new Set<string>();
    try {
      while (targetIndex >= ranges.length && cursor !== null) {
        if (seenCursors.has(cursor)) throw new Error('HISTORY_RANGE_CURSOR_LOOP');
        seenCursors.add(cursor);
        const page = await conversationHistoryClient.conversationHistoryStream(state.stream.historyStreamId, { cursor, limit: 100 }, controller.signal);
        if (epoch !== refreshEpoch.current || controller.signal.aborted) return { outcome: 'CANCELLED' };
        ranges = [...ranges, ...page.ranges];
        cursor = page.nextCursor;
        setSelectedStream((current) =>
          current?.stream.historyStreamId === state.stream.historyStreamId
            ? { ...current, stream: page.stream, ranges, nextCursor: cursor, totalRanges: page.totalRanges }
            : current,
        );
      }
      return targetIndex < ranges.length ? { outcome: 'REACHED' } : { outcome: 'END', lastIndex: ranges.length === 0 ? null : ranges.length - 1 };
    } catch (failure) {
      if (epoch !== refreshEpoch.current || controller.signal.aborted) return { outcome: 'CANCELLED' };
      setError(failure);
      throw failure;
    } finally {
      if (epoch === refreshEpoch.current && !controller.signal.aborted) setBusy(false);
    }
  };

  const loadMoreStreams = async () => {
    if (streamNextCursor === null) return;
    refreshController.current?.abort();
    const controller = new AbortController();
    refreshController.current = controller;
    const epoch = refreshEpoch.current;
    setBusy(true);
    try {
      const listed = await conversationHistoryClient.conversationHistoryStreams(
        { agentRegistrationId, cursor: streamNextCursor, limit: 50 },
        controller.signal,
      );
      if (epoch !== refreshEpoch.current || controller.signal.aborted) return;
      const mergedStreams = mergeStreamPages([], streamsRef.current ?? [], null, null);
      const appendedStreams = mergeStreamPages(mergedStreams, listed.streams, null, null);
      streamsRef.current = appendedStreams;
      streamNextCursorRef.current = listed.nextCursor;
      setStreams(appendedStreams);
      setStreamNextCursor(listed.nextCursor);
    } catch (failure) {
      if (epoch === refreshEpoch.current && !controller.signal.aborted) setError(failure);
    } finally {
      if (epoch === refreshEpoch.current && !controller.signal.aborted) setBusy(false);
    }
  };

  return (
    <section className={inspector.stack} aria-label={t('historySectionTitle', locale)}>
      <h2>{t('historySectionTitle', locale)}</h2>
      <p>
        {locale === 'zh'
          ? '读取原始 Agent 历史需要单独的数据使用授权；连接 Agent 本身不会自动授权。'
          : 'Reading original Agent history requires its own data-use grant; connecting an Agent does not grant it.'}
      </p>
      <label>
        Agent
        <select value={agentRegistrationId} disabled={busy} onChange={(event) => setAgentRegistrationId(event.target.value)}>
          {agents.length === 0 ? <option value="">—</option> : null}
          {agents.map((agent) => (
            <option key={agent.agentRegistrationId} value={agent.agentRegistrationId}>
              {agent.displayName}
            </option>
          ))}
        </select>
      </label>
      <div className={inspector.actionRow}>
        <button
          type="button"
          disabled={busy || agentRegistrationId === ''}
          onClick={() =>
            void runCommand(async (owner) => {
              setReaderDriftSessionCount(0);
              const result = await conversationHistoryClient.discoverSessions(agentRegistrationId);
              if (lifetime.current === owner) setReaderDriftSessionCount(result.readerDriftSessionCount);
            })
          }
        >
          {locale === 'zh' ? '查找历史会话' : 'Find history sessions'}
        </button>
      </div>
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
      {readerDriftSessionCount === 0 ? null : (
        <p role="status" data-testid="history-reader-drift-sessions">
          {t('historyReaderDriftDuringDiscovery', locale).replace('{count}', String(readerDriftSessionCount))}
        </p>
      )}
      {operation === null ? null : (
        <p role="status" data-testid="history-import-operation">
          {t(historyOperationStateLabelKey(operation.state), locale)}
          {' — '}
          {operation.importedEventCount}/{operation.plannedEventCount}
        </p>
      )}
      {streams === null ? <p>{t('cognitionLoading', locale)}</p> : null}
      {streams !== null && streams.length > 0 ? (
        <label>
          {locale === 'zh' ? '原生会话' : 'Native session'}
          <select value={selectedStreamId ?? ''} disabled={busy} onChange={(event) => void selectStream(event.target.value)}>
            {streams.map((stream) => (
              <option key={stream.historyStreamId} value={stream.historyStreamId}>
                {stream.nativeSessionId}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {streams !== null && streams.length === 0 ? <p>{locale === 'zh' ? '尚未发现历史会话。' : 'No history sessions discovered.'}</p> : null}
      {selectedStreamId !== null && selectedStream === null ? <p>{t('cognitionLoading', locale)}</p> : null}
      {selectedStream === null ? null : (
        <article key={selectedStream.stream.historyStreamId} className={inspector.stack}>
          <h3>{selectedStream.stream.nativeSessionId}</h3>
          <p>
            {selectedStream.stream.surfaceId} · {t(historyStreamStateLabelKey(selectedStream.stream.state), locale)}
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void runCommand(async () => {
                await conversationHistoryClient.discoverRanges(selectedStream.stream.historyStreamId, selectedStream.stream.state === 'COMPLETED');
              })
            }
          >
            {selectedStream.stream.state === 'COMPLETED' ? (locale === 'zh' ? '重新扫描' : 'Rescan') : locale === 'zh' ? '读取下一页' : 'Read next page'}
          </button>
          {selectedStream.ranges.length === 0 ? (
            <p>{locale === 'zh' ? '尚未读取范围。' : 'No ranges read yet.'}</p>
          ) : (
            <VirtualWindow
              items={selectedStream.ranges}
              rowHeight={144}
              viewportHeight={576}
              totalCount={selectedStream.totalRanges}
              ariaLabel={locale === 'zh' ? '历史范围' : 'History ranges'}
              itemKey={(range) => range.historyRangeId}
              loadToIndex={(targetIndex) => loadMore(selectedStream, targetIndex)}
              renderRow={(range, _index, focus) => (
                <div {...focus} data-testid={`history-range-${range.nativeRangeKey}`} style={{ height: '100%', overflow: 'hidden' }}>
                  <strong>{t(historyFidelityLabelKey(range.fidelity), locale)}</strong>
                  {' · '}
                  {t(historyImportStateLabelKey(range.importState), locale)}
                  {' · '}
                  {t('historyRangeCounts', locale)
                    .replace('{imported}', String(range.importedEventCount))
                    .replace('{planned}', String(range.plannedEventCount))}
                  {range.missingReason === null ? null : <p>{missingReasonText(range.missingReason, locale)}</p>}
                  {rangeIsDirectlyImportable(range) ? (
                    <button type="button" disabled={busy} onClick={() => void importRange(selectedStream.stream.historyStreamId, range.historyRangeId)}>
                      {t('historyImportRange', locale)}
                    </button>
                  ) : null}
                  {rangeNeedsConfirmation(range) ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void runCommand(async (owner) => {
                          const created = await conversationHistoryClient.createHistoryImportPreview(
                            selectedStream.stream.historyStreamId,
                            crypto.randomUUID(),
                          );
                          if (lifetime.current === owner) setPreview(created.preview);
                        })
                      }
                    >
                      {t('historyReviewCompressed', locale)}
                    </button>
                  ) : null}
                </div>
              )}
            />
          )}
        </article>
      )}
      {streamNextCursor === null ? null : (
        <button type="button" data-testid="history-streams-load-more" disabled={busy} onClick={() => void loadMoreStreams()}>
          {t('historyLoadMore', locale)}
        </button>
      )}
      <Dialog open={preview !== null} title={t('historyPreviewTitle', locale)} closeLabel={t('dialogClose', locale)} onClose={() => setPreview(null)}>
        {preview === null ? null : (
          <>
            <p>{t('historyConfirmContentHidden', locale)}</p>
            <p>
              {preview.display.nativeSessionId} · {preview.plannedEventCount}
            </p>
            <ul>
              {preview.display.ranges.map((range) => (
                <li key={range.nativeRangeKey}>
                  {t(historyFidelityLabelKey(range.fidelity), locale)} · {range.nativeRangeKey}
                  {' · '}
                  {t('historyPreviewPlanned', locale)} {range.plannedEventCount}
                  {range.missingReason === null ? null : <p>{missingReasonText(range.missingReason, locale)}</p>}
                  {range.compressionSource === null ? null : <p>{range.compressionSource}</p>}
                  {range.estimatedLossNote === null ? null : <p>{range.estimatedLossNote}</p>}
                </li>
              ))}
            </ul>
            <div className={inspector.dialogActions}>
              <button type="button" className="primary" disabled={busy} onClick={confirmPreview}>
                {t('historyConfirmButton', locale)}
              </button>
              <button type="button" onClick={() => setPreview(null)}>
                {t('historyCancelButton', locale)}
              </button>
            </div>
          </>
        )}
      </Dialog>
    </section>
  );
}
