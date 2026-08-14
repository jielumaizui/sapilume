import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ConversationHistoryRangeView,
  ConversationHistoryStreamDetailResponse,
  ConversationHistoryStreamView,
  HistoryImportOperationView,
  HistoryImportPreviewView,
} from '@sapilume/core/control-center/conversation-history-contract';
import { conversationHistoryClient } from '../../api/conversation-history-client';
import { ApiCommandError } from '../../api/transport';
import { commandErrorText } from '../../api/command-error';
import { Dialog } from '../../components/Dialog';
import inspector from '../../components/inspector-content.module.css';
import { translate as t } from '../../i18n';
import { observeDurableOperation } from '../durable-operation-observation';
import {
  historyFidelityLabelKey,
  historyImportStateLabelKey,
  historyOperationIsTerminal,
  historyOperationStateLabelKey,
  historyStreamStateLabelKey,
  rangeIsDirectlyImportable,
  rangeNeedsConfirmation,
  streamMatchesConversation,
  type ConversationIdentity,
} from './conversation-history-model';

interface StreamDetail {
  readonly ranges: readonly ConversationHistoryRangeView[];
  readonly nextCursor: string | null;
  readonly totalRanges: number;
}

/**
 * The Source Inspector history block (P2-01D Part 2): the streams and ranges
 * a reader registered for this conversation, with honest per-range fidelity,
 * import state and counts. COMPRESSED ranges only import through the
 * preview → confirm gate; no range content is ever read before confirmation.
 */
export function ConversationHistorySection({
  conversation,
  locale,
}: {
  readonly conversation: ConversationIdentity;
  readonly locale: 'zh' | 'en';
}) {
  const [streams, setStreams] = useState<readonly ConversationHistoryStreamView[] | null>(null);
  const [details, setDetails] = useState<ReadonlyMap<string, StreamDetail>>(new Map());
  const [error, setError] = useState<unknown | null>(null);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<HistoryImportPreviewView | null>(null);
  const [previewError, setPreviewError] = useState<unknown | null>(null);
  const [operation, setOperation] = useState<HistoryImportOperationView | null>(null);
  const watchController = useRef<AbortController | null>(null);

  // An unmounted section never keeps polling an operation receipt.
  useEffect(() => () => watchController.current?.abort(), []);

  const load = useCallback(async (signal?: AbortSignal) => {
    const listed = await conversationHistoryClient.conversationHistoryStreams(signal);
    const matching = listed.streams.filter((stream) =>
      streamMatchesConversation(stream, conversation));
    const loaded = new Map<string, StreamDetail>();
    for (const stream of matching) {
      const detail: ConversationHistoryStreamDetailResponse =
        await conversationHistoryClient.conversationHistoryStream(
          stream.historyStreamId,
          { limit: 100 },
          signal,
        );
      loaded.set(stream.historyStreamId, {
        ranges: detail.ranges,
        nextCursor: detail.nextCursor,
        totalRanges: detail.totalRanges,
      });
    }
    setStreams(matching);
    setDetails(loaded);
  }, [conversation]);

  useEffect(() => {
    const controller = new AbortController();
    setStreams(null);
    setError(null);
    setPreview(null);
    setPreviewError(null);
    setOperation(null);
    load(controller.signal).catch((failure) => {
      if (!controller.signal.aborted) setError(failure);
    });
    return () => controller.abort();
  }, [load]);

  const watchOperation = useCallback((watched: HistoryImportOperationView) => {
    setOperation(watched);
    if (historyOperationIsTerminal(watched.state)) {
      void load().catch((failure) => setError(failure));
      return;
    }
    watchController.current?.abort();
    const controller = new AbortController();
    watchController.current = controller;
    void (async () => {
      const result = await observeDurableOperation({
        signal: controller.signal,
        readReceipt: async (signal) => {
          const receipt = await conversationHistoryClient.historyImportOperation(
            watched.operationId,
            signal,
          );
          return {
            outcome: historyOperationIsTerminal(receipt.operation.state)
              ? 'FINAL' as const
              : 'PROCESSING' as const,
            operation: receipt.operation,
          };
        },
        onTransientError: () => undefined,
      });
      if (result.kind === 'FINAL') {
        setOperation(result.receipt.operation);
        await load().catch((failure) => setError(failure));
      }
    })();
  }, [load]);

  const importRange = async (streamId: string, historyRangeId: string) => {
    setBusy(true);
    setError(null);
    try {
      const requested = await conversationHistoryClient.requestHistoryImport(
        streamId,
        [historyRangeId],
      );
      watchOperation(requested.operation);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const openPreview = async (streamId: string) => {
    setBusy(true);
    setError(null);
    setPreviewError(null);
    try {
      const created = await conversationHistoryClient.createHistoryImportPreview(
        streamId,
        crypto.randomUUID(),
      );
      setPreview(created.preview);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const confirmPreview = async () => {
    if (preview === null) return;
    setBusy(true);
    setPreviewError(null);
    try {
      const confirmed = await conversationHistoryClient.confirmHistoryImportPreview(
        preview.requestId,
      );
      setPreview(null);
      watchOperation(confirmed.operation);
    } catch (failure) {
      // A drifted or expired preview can never confirm; close it and re-read
      // the range truth so the next preview is built from current facts.
      if (
        failure instanceof ApiCommandError &&
        failure.code === 'HISTORY_IMPORT_PREVIEW_INVALID'
      ) {
        setPreview(null);
        setError(failure);
        await load().catch((loadFailure) => setError(loadFailure));
      } else {
        setPreviewError(failure);
      }
    } finally {
      setBusy(false);
    }
  };

  const loadMoreRanges = async (streamId: string) => {
    const current = details.get(streamId);
    if (current?.nextCursor == null) return;
    setBusy(true);
    try {
      const page = await conversationHistoryClient.conversationHistoryStream(streamId, {
        cursor: current.nextCursor,
        limit: 100,
      });
      setDetails((existing) => new Map(existing).set(streamId, {
        ranges: [...current.ranges, ...page.ranges],
        nextCursor: page.nextCursor,
        totalRanges: page.totalRanges,
      }));
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  if (streams === null) return <p>{t('cognitionLoading', locale)}</p>;
  if (streams.length === 0) return null;
  return (
    <section className={inspector.stack} aria-label={t('historySectionTitle', locale)}>
      <h3>{t('historySectionTitle', locale)}</h3>
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
      {operation === null ? null : (
        <p role="status" data-testid="history-import-operation">
          {t(historyOperationStateLabelKey(operation.state), locale)}
          {' — '}{operation.importedEventCount}/{operation.plannedEventCount}
          {operation.lastErrorCode === null ? '' : ` (${operation.lastErrorCode})`}
        </p>
      )}
      {streams.map((stream) => {
        const detail = details.get(stream.historyStreamId);
        return (
          <div key={stream.historyStreamId} className={inspector.stack}>
            <dl className={inspector.factList}>
              <dt>{t('historySurfaceLabel', locale)}</dt>
              <dd>{stream.surfaceId}</dd>
              <dt>{t('historyPreviewAgent', locale)}</dt>
              <dd>{stream.nativeSessionId}</dd>
              <dt>{t('historySectionTitle', locale)}</dt>
              <dd>{t(historyStreamStateLabelKey(stream.state), locale)}</dd>
            </dl>
            <ul>
              {(detail?.ranges ?? []).map((range) => (
                <li key={range.historyRangeId} data-testid={`history-range-${range.nativeRangeKey}`}>
                  <strong>{t(historyFidelityLabelKey(range.fidelity), locale)}</strong>
                  {' · '}{t(historyImportStateLabelKey(range.importState), locale)}
                  {' · '}{t('historyRangeCounts', locale)
                    .replace('{imported}', String(range.importedEventCount))
                    .replace('{planned}', String(range.plannedEventCount))}
                  {range.missingReason === null ? null : (
                    <p>{t('historyGapLabel', locale)}: {range.missingReason}</p>
                  )}
                  {range.estimatedLossNote === null ? null : (
                    <p>{t('historyPreviewLoss', locale)}: {range.estimatedLossNote}</p>
                  )}
                  {rangeIsDirectlyImportable(range) ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void importRange(stream.historyStreamId, range.historyRangeId)}
                    >
                      {busy ? t('historyImporting', locale) : t('historyImportRange', locale)}
                    </button>
                  ) : null}
                  {rangeNeedsConfirmation(range) ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void openPreview(stream.historyStreamId)}
                    >
                      {t('historyReviewCompressed', locale)}
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
            {detail?.nextCursor == null ? null : (
              <div className={inspector.actionRow}>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void loadMoreRanges(stream.historyStreamId)}
                >
                  {t('historyLoadMore', locale)}
                </button>
              </div>
            )}
          </div>
        );
      })}
      <Dialog
        open={preview !== null}
        title={t('historyPreviewTitle', locale)}
        closeLabel={t('dialogClose', locale)}
        onClose={() => {
          if (!busy) setPreview(null);
        }}
      >
        {preview === null ? null : (
          <>
            <p>{t('historyConfirmContentHidden', locale)}</p>
            <dl className={inspector.factList}>
              <dt>{t('historyPreviewAgent', locale)}</dt>
              <dd>{preview.display.agentRegistrationId} / {preview.display.nativeSessionId}</dd>
              <dt>{t('historyPreviewPlanned', locale)}</dt>
              <dd>{preview.plannedEventCount}</dd>
            </dl>
            <ul>
              {preview.display.ranges.map((range) => (
                <li key={range.nativeRangeKey}>
                  <strong>{t(historyFidelityLabelKey(range.fidelity), locale)}</strong>
                  {' · '}{range.nativeRangeKey}
                  {' · '}{t('historyPreviewPlanned', locale)} {range.plannedEventCount}
                  {range.missingReason === null ? null : (
                    <p>{t('historyPreviewMissing', locale)}: {range.missingReason}</p>
                  )}
                  {range.compressionSource === null ? null : (
                    <p>{t('historyPreviewCompression', locale)}: {range.compressionSource}</p>
                  )}
                  {range.estimatedLossNote === null ? null : (
                    <p>{t('historyPreviewLoss', locale)}: {range.estimatedLossNote}</p>
                  )}
                </li>
              ))}
            </ul>
            {previewError === null ? null : (
              <p role="alert">{commandErrorText(previewError, locale)}</p>
            )}
            <div className={inspector.dialogActions}>
              <button
                type="button"
                className="primary"
                disabled={busy}
                data-dialog-initial-focus
                onClick={() => void confirmPreview()}
              >
                {t('historyConfirmButton', locale)}
              </button>
              <button type="button" disabled={busy} onClick={() => setPreview(null)}>
                {t('historyCancelButton', locale)}
              </button>
            </div>
          </>
        )}
      </Dialog>
    </section>
  );
}
