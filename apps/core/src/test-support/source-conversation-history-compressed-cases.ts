import { describe, expect, it } from 'vitest';
import {
  SyntheticHistoryReader,
  conversationHistoryHarness as harness,
  driveHistoryImport,
  historyEvent,
  rangeReport,
  registerSyntheticStream,
  revisionFacts,
} from './conversation-history-fixture.js';
import {
  ConversationHistoryPreviewInvalid,
  ConversationHistoryRangeNotImportable,
  historyRangeSetDigest,
  type HistoryImportPreviewDisplay,
} from '../modules/source-evidence/source-conversation-history-contract.js';
import { historyRangeCutFacts } from '../modules/source-evidence/source-conversation-history-values.js';

describe('COMPRESSED history gate', () => {
  async function compressedHarness() {
    const stack = harness();
    const reader = new SyntheticHistoryReader();
    stack.readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = registerSyntheticStream(stack.history, reader);
    reader.setEvents('compacted', [historyEvent('turn-summary', 'ASSISTANT_STOP_OBSERVED', 'native summary of the compacted span')]);
    reader.pushPage({
      ranges: [rangeReport('compacted', 'COMPRESSED', 1)],
      nextCursor: null,
      complete: true,
    });
    await stack.history.discoverHistoryRanges({
      historyStreamId: stream.historyStreamId,
      restart: false,
    });
    return { ...stack, reader, stream };
  }

  it('reads nothing and imports nothing before a confirmed preview exists', async () => {
    const { history, reader, stream } = await compressedHarness();
    const [range] = history.listHistoryRanges(stream.historyStreamId);
    expect(range).toMatchObject({ importState: 'AWAITING_CONFIRMATION', importedEventCount: 0 });
    expect(() =>
      history.requestHistoryImport({
        userId: 'user-1',
        historyStreamId: stream.historyStreamId,
        historyRangeIds: [range!.historyRangeId],
      }),
    ).toThrowError(ConversationHistoryRangeNotImportable);
    expect(reader.readCalls).toEqual([]);
    expect(history.listHistoryRanges(stream.historyStreamId)[0]?.importState).toBe('AWAITING_CONFIRMATION');
  });

  it('shows the full display facts, then imports honestly after confirmation', async () => {
    const { database, history, dataLifecycle, reader, stream } = await compressedHarness();
    const preview = history.createHistoryImportPreview({
      requestId: 'preview-1',
      userId: 'user-1',
      historyStreamId: stream.historyStreamId,
    });
    // The idempotent replay returns the same preview.
    const replay = history.createHistoryImportPreview({
      requestId: 'preview-1',
      userId: 'user-1',
      historyStreamId: stream.historyStreamId,
    });
    expect(replay.previewId).toBe(preview.previewId);
    // Building the preview read no range content.
    expect(reader.readCalls).toEqual([]);

    const display = JSON.parse(preview.displayJson) as HistoryImportPreviewDisplay;
    expect(display).toEqual({
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      surfaceId: 'tui',
      nativeSessionId: 'session-1',
      ranges: [
        {
          nativeRangeKey: 'compacted',
          fidelity: 'COMPRESSED',
          missingReason: null,
          compressionSource: 'native compaction marker',
          estimatedLossNote: 'tool outputs folded into the summary',
          plannedEventCount: 1,
        },
      ],
    });
    expect(preview.rangeSetDigest).toBe(
      historyRangeSetDigest(
        {
          agentRegistrationId: 'agent-1',
          connectorInstallationId: 'installation-1',
          surfaceId: 'tui',
          nativeSessionId: 'session-1',
        },
        historyRangeCutFacts(history.listHistoryRanges(stream.historyStreamId)),
      ),
    );

    const operation = history.confirmHistoryImportPreview({
      previewId: preview.previewId,
      userId: 'user-1',
    });
    expect(history.historyImportPreview(preview.previewId)).toMatchObject({
      status: 'CONFIRMED',
      importOperationId: operation.operationId,
    });
    // Confirmation reuses the explicit Agent-scoped history-read grant.
    const grant = dataLifecycle
      .listUseOverviews()
      .find((overview) => overview.useKind === 'CONVERSATION_HISTORY_READ')!
      .grants.find((candidate) => candidate.state === 'granted');
    expect(grant?.scope.agent).toEqual({ mode: 'EXACT', value: 'agent-1' });
    expect(grant?.scope.operation).toEqual({ mode: 'ANY' });
    expect(operation.authorizationPermissionId).toBe(grant?.permissionId);

    await driveHistoryImport(history);
    expect(history.historyImportOperation(operation.operationId)?.state).toBe('COMPLETED');
    // The range imported as COMPRESSED and stays COMPRESSED — never laundered.
    expect(history.listHistoryRanges(stream.historyStreamId)[0]).toMatchObject({
      importState: 'IMPORTED',
      fidelity: 'COMPRESSED',
      importedEventCount: 1,
    });
    expect(revisionFacts(database)).toEqual([
      {
        revision_kind: 'ASSISTANT_STOP_OBSERVED',
        origin: 'HISTORY_BACKFILL',
        native_turn_id: 'turn-summary',
      },
    ]);
    // A consumed preview cannot confirm twice.
    expect(() => history.confirmHistoryImportPreview({ previewId: preview.previewId, userId: 'user-1' })).toThrowError(
      new ConversationHistoryPreviewInvalid('CONSUMED'),
    );
  });

  it('rejects a drifted confirm with the 409-class DRIFTED semantics', async () => {
    const { history, stream } = await (async () => {
      const stack = harness();
      const driftingReader = new SyntheticHistoryReader();
      stack.readers.set(`${driftingReader.readerId}@${driftingReader.readerVersion}`, driftingReader);
      const driftingStream = registerSyntheticStream(stack.history, driftingReader);
      driftingReader.pushPage({
        ranges: [rangeReport('compacted', 'COMPRESSED', 1)],
        nextCursor: 'cursor-1',
        complete: false,
      });
      await stack.history.discoverHistoryRanges({
        historyStreamId: driftingStream.historyStreamId,
        restart: false,
      });
      return { ...stack, stream: driftingStream };
    })();
    const preview = history.createHistoryImportPreview({
      requestId: 'preview-drift',
      userId: 'user-1',
      historyStreamId: stream.historyStreamId,
    });
    // Another valid preview wins the range binding before this confirmation;
    // the frozen range-set digest no longer matches the currently gated set.
    const competing = history.createHistoryImportPreview({
      requestId: 'preview-competing',
      userId: 'user-1',
      historyStreamId: stream.historyStreamId,
    });
    const competingOperation = history.confirmHistoryImportPreview({
      previewId: competing.previewId,
      userId: 'user-1',
    });
    expect(() => history.confirmHistoryImportPreview({ previewId: preview.previewId, userId: 'user-1' })).toThrowError(
      new ConversationHistoryPreviewInvalid('DRIFTED'),
    );
    expect(history.historyImportPreview(preview.previewId)?.status).toBe('ACTIVE');
    expect(history.listHistoryRanges(stream.historyStreamId)[0]).toMatchObject({
      importState: 'PENDING',
      importOperationId: competingOperation.operationId,
    });
  });

  it('expires an unconfirmed preview and never confirms it afterwards', async () => {
    const { history, stream } = await compressedHarness();
    const preview = history.createHistoryImportPreview({
      requestId: 'preview-expiry',
      userId: 'user-1',
      historyStreamId: stream.historyStreamId,
    });
    // The participant's own maintenance sweep (claimDue) expires it.
    history.claimDue(preview.expiresAtMs, 10);
    expect(history.historyImportPreview(preview.previewId)?.status).toBe('EXPIRED');
    expect(() => history.confirmHistoryImportPreview({ previewId: preview.previewId, userId: 'user-1' })).toThrowError(
      new ConversationHistoryPreviewInvalid('EXPIRED'),
    );
    expect(history.listHistoryRanges(stream.historyStreamId)[0]?.importOperationId).toBeNull();
  });

  it('skips an UNAVAILABLE range with zero content reads', async () => {
    const { history, reader, stream } = await (async () => {
      const stack = harness();
      const unavailableReader = new SyntheticHistoryReader();
      stack.readers.set(`${unavailableReader.readerId}@${unavailableReader.readerVersion}`, unavailableReader);
      const unavailableStream = registerSyntheticStream(stack.history, unavailableReader);
      unavailableReader.pushPage({
        ranges: [rangeReport('lost', 'UNAVAILABLE', 0)],
        nextCursor: null,
        complete: true,
      });
      await stack.history.discoverHistoryRanges({
        historyStreamId: unavailableStream.historyStreamId,
        restart: false,
      });
      return { ...stack, reader: unavailableReader, stream: unavailableStream };
    })();
    const [range] = history.listHistoryRanges(stream.historyStreamId);
    expect(range).toMatchObject({
      importState: 'SKIPPED_UNAVAILABLE',
      missingReason: 'native log segment rotated away',
    });
    expect(() =>
      history.requestHistoryImport({
        userId: 'user-1',
        historyStreamId: stream.historyStreamId,
        historyRangeIds: [range!.historyRangeId],
      }),
    ).toThrowError(ConversationHistoryRangeNotImportable);
    expect(() =>
      history.createHistoryImportPreview({
        requestId: 'preview-unavailable',
        userId: 'user-1',
        historyStreamId: stream.historyStreamId,
      }),
    ).toThrowError(new ConversationHistoryPreviewInvalid('NOTHING_TO_CONFIRM'));
    expect(reader.readCalls).toEqual([]);
  });
});
