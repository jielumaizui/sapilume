import { describe, expect, it } from 'vitest';
import {
  SyntheticHistoryReader,
  acceptLiveTurn,
  conversationHistoryHarness as harness,
  driveHistoryImport,
  historyEvent,
  rangeReport,
  registerSyntheticStream,
  revisionFacts,
} from './conversation-history-fixture.js';
import {
  ConversationHistoryRangeNotImportable,
  ConversationHistoryReaderCancelled,
  ConversationHistoryReaderDeadline,
  ConversationHistoryReaderReportInvalid,
  HISTORY_EVENT_PAGE_MAX_BYTES,
  HISTORY_IMPORT_MAX_PLANNED_EVENTS,
  HISTORY_RANGE_PAGE_MAX_RANGES,
} from '../modules/source-evidence/source-conversation-history-contract.js';
import { SourceEvidenceStateCorrupt } from '../modules/source-evidence/source-evidence-values.js';

describe('conversation history audit hardening', () => {
  it('rejects a persisted stream state outside the domain and schema algebra', () => {
    const { database, repository } = harness();
    database.exec('PRAGMA ignore_check_constraints = ON');
    database.run(
      `INSERT INTO se_conversation_history_streams (
         history_stream_id, user_id, agent_registration_id, connector_installation_id,
         surface_id, native_session_id, reader_id, reader_version, cursor_json,
         state, created_at_ms, updated_at_ms
       ) VALUES ('stream-corrupt', 'user-1', 'agent-1', 'installation-1',
                 'tui', 'session-corrupt', 'reader-corrupt', 1, NULL,
                 'PAUSED', 1, 1)`,
    );
    database.exec('PRAGMA ignore_check_constraints = OFF');

    expect(() => repository.findHistoryStream('stream-corrupt')).toThrow(SourceEvidenceStateCorrupt);
  });

  it('completes two interleaved import operations without false revocation', async () => {
    const { database, history, readers } = harness();
    const reader = new SyntheticHistoryReader();
    readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = registerSyntheticStream(history, reader);
    reader.setEvents('range-a', [historyEvent('turn-a', 'USER_PROMPT_SUBMITTED', 'alpha')]);
    reader.setEvents('range-b', [historyEvent('turn-b', 'USER_PROMPT_SUBMITTED', 'beta')]);
    reader.pushPage({
      ranges: [rangeReport('range-a', 'ORIGINAL_COMPLETE', 1), rangeReport('range-b', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: null,
      complete: true,
    });
    await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    const [rangeA, rangeB] = history.listHistoryRanges(stream.historyStreamId);
    const first = history.requestHistoryImport({
      userId: 'user-1',
      historyStreamId: stream.historyStreamId,
      historyRangeIds: [rangeA!.historyRangeId],
    });
    // The second request bumps the use-kind generation while the first
    // operation is still in flight; neither operation may notice.
    const second = history.requestHistoryImport({
      userId: 'user-1',
      historyStreamId: stream.historyStreamId,
      historyRangeIds: [rangeB!.historyRangeId],
    });
    await driveHistoryImport(history);
    expect(history.historyImportOperation(first.operationId)).toMatchObject({
      state: 'COMPLETED',
      importedEventCount: 1,
    });
    expect(history.historyImportOperation(second.operationId)).toMatchObject({
      state: 'COMPLETED',
      importedEventCount: 1,
    });
    expect(revisionFacts(database)).toHaveLength(2);
  });

  it('reports committed ranges when a later range fails terminally on a payload conflict', async () => {
    const { database, history, sourceEvidence, drainer, readers } = harness();
    const live = acceptLiveTurn(sourceEvidence, drainer, {
      nativeTurnId: 'turn-1',
      eventKind: 'USER_PROMPT_SUBMITTED',
      payload: 'live prompt',
    });
    expect(live.drained).toBe('committed');
    const committedTurn = sourceEvidence.connectorCapture.findEvent({
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'turn-1',
      eventKind: 'USER_PROMPT_SUBMITTED',
    });
    expect(committedTurn?.sourceRevisionId).not.toBeNull();

    const reader = new SyntheticHistoryReader();
    readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = registerSyntheticStream(history, reader);
    reader.setEvents('range-a', [historyEvent('turn-a', 'USER_PROMPT_SUBMITTED', 'committed history')]);
    // Same turn identity, different payload: a conflict, never a silent skip.
    reader.setEvents('range-b', [historyEvent('turn-1', 'USER_PROMPT_SUBMITTED', 'tampered prompt')]);
    reader.pushPage({
      ranges: [rangeReport('range-a', 'ORIGINAL_COMPLETE', 1), rangeReport('range-b', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: null,
      complete: true,
    });
    await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    const [rangeA, rangeB] = history.listHistoryRanges(stream.historyStreamId);
    const operation = history.requestHistoryImport({
      userId: 'user-1',
      historyStreamId: stream.historyStreamId,
      historyRangeIds: [rangeA!.historyRangeId, rangeB!.historyRangeId],
    });
    await driveHistoryImport(history);

    const failed = history.historyImportOperation(operation.operationId);
    // Exactly maxAttempts executions, then a content-free terminal failure.
    expect(reader.readCalls.filter(({ nativeRangeKey }) => nativeRangeKey === 'range-a')).toHaveLength(1);
    expect(reader.readCalls.filter(({ nativeRangeKey }) => nativeRangeKey === 'range-b')).toHaveLength(3);
    expect(failed).toMatchObject({
      state: 'FAILED',
      attemptCount: 3,
      lastErrorCode: 'SOURCE_EVENT_CONFLICT',
      importedEventCount: 1,
    });
    // The committed live turn and the first imported range remain untouched.
    expect(revisionFacts(database)).toHaveLength(2);
    expect(revisionFacts(database)[0]).toMatchObject({ origin: 'LIVE' });
    expect(revisionFacts(database)[1]).toMatchObject({ origin: 'HISTORY_BACKFILL', native_turn_id: 'turn-a' });
    expect(
      sourceEvidence.connectorCapture.findEvent({
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        nativeSessionId: 'session-1',
        nativeTurnId: 'turn-1',
        eventKind: 'USER_PROMPT_SUBMITTED',
      })?.sourceRevisionId,
    ).toBe(committedTurn!.sourceRevisionId!);
    // Only the failed range is released; the committed range remains the durable receipt.
    const [committed, released] = history.listHistoryRanges(stream.historyStreamId);
    expect(committed).toMatchObject({ importState: 'IMPORTED', importOperationId: operation.operationId, importedEventCount: 1 });
    expect(released).toMatchObject({ importState: 'PENDING', importOperationId: null, importedEventCount: 0 });
    const reRequested = history.requestHistoryImport({
      userId: 'user-1',
      historyStreamId: stream.historyStreamId,
      historyRangeIds: [rangeB!.historyRangeId],
    });
    expect(reRequested.state).toBe('PENDING');
  });

  it('notes a plan/count drift on the completed receipt', async () => {
    const { history, readers } = harness();
    const reader = new SyntheticHistoryReader();
    readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = registerSyntheticStream(history, reader);
    // The reader plans five events but currently exposes two exact events.
    reader.setEvents('rollout-0', [historyEvent('turn-1', 'USER_PROMPT_SUBMITTED', 'one'), historyEvent('turn-2', 'USER_PROMPT_SUBMITTED', 'two')]);
    reader.pushPage({
      ranges: [rangeReport('rollout-0', 'ORIGINAL_COMPLETE', 5)],
      nextCursor: null,
      complete: true,
    });
    await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    const [range] = history.listHistoryRanges(stream.historyStreamId);
    const operation = history.requestHistoryImport({
      userId: 'user-1',
      historyStreamId: stream.historyStreamId,
      historyRangeIds: [range!.historyRangeId],
    });
    await driveHistoryImport(history);
    expect(history.historyImportOperation(operation.operationId)).toMatchObject({
      state: 'COMPLETED',
      plannedEventCount: 5,
      importedEventCount: 2,
      lastErrorCode: 'HISTORY_IMPORT_COUNT_DRIFT',
    });
  });

  it('rejects an oversize opaque cursor as a domain error before any write', async () => {
    const { history, readers } = harness();
    const reader = new SyntheticHistoryReader();
    readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({
      ranges: [rangeReport('rollout-0', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: 'x'.repeat(4_097),
      complete: false,
    });
    await expect(
      history.discoverHistoryRanges({
        historyStreamId: stream.historyStreamId,
        restart: false,
      }),
    ).rejects.toThrowError(ConversationHistoryReaderReportInvalid);
    const after = history.historyStream(stream.historyStreamId)!;
    expect(after.cursorJson).toBeNull();
    expect(after.state).toBe('ACTIVE');
    expect(history.listHistoryRanges(stream.historyStreamId)).toEqual([]);
  });

  const invalidDiscoveryPages: ReadonlyArray<readonly [string, () => unknown]> = [
    [
      'range count',
      () => ({
        ranges: Array.from({ length: HISTORY_RANGE_PAGE_MAX_RANGES + 1 }, (_, index) => rangeReport(`range-${index}`, 'ORIGINAL_COMPLETE', 1)),
        nextCursor: null,
        complete: true,
      }),
    ],
    [
      'range key bytes',
      () => ({
        ranges: [rangeReport('界'.repeat(171), 'ORIGINAL_COMPLETE', 1)],
        nextCursor: null,
        complete: true,
      }),
    ],
    [
      'detail bytes',
      () => ({
        ranges: [rangeReport('lost', 'UNAVAILABLE', 0, { missingReason: '界'.repeat(342) })],
        nextCursor: null,
        complete: true,
      }),
    ],
    [
      'duplicate key',
      () => ({
        ranges: [rangeReport('duplicate', 'ORIGINAL_COMPLETE', 1), rangeReport('duplicate', 'ORIGINAL_COMPLETE', 1)],
        nextCursor: null,
        complete: true,
      }),
    ],
    [
      'fidelity metadata',
      () => ({
        ranges: [rangeReport('complete', 'ORIGINAL_COMPLETE', 1, { missingReason: 'not complete' })],
        nextCursor: null,
        complete: true,
      }),
    ],
    [
      'planned count',
      () => ({
        ranges: [rangeReport('huge', 'ORIGINAL_COMPLETE', HISTORY_IMPORT_MAX_PLANNED_EVENTS + 1)],
        nextCursor: null,
        complete: true,
      }),
    ],
    [
      'cursor progress',
      () => ({
        ranges: [],
        nextCursor: null,
        complete: false,
      }),
    ],
    [
      'range page bytes',
      () => ({
        ranges: Array.from({ length: HISTORY_RANGE_PAGE_MAX_RANGES }, (_, index) =>
          rangeReport(`compressed-${index}`, 'COMPRESSED', 1, {
            compressionSource: 'x'.repeat(1_024),
            estimatedLossNote: 'y'.repeat(1_024),
          }),
        ),
        nextCursor: null,
        complete: true,
      }),
    ],
  ];

  it.each(invalidDiscoveryPages)('rejects invalid discovery %s before any owner write', async (_caseName, page) => {
    const { history } = harness();
    const reader = new SyntheticHistoryReader();
    const stream = registerSyntheticStream(history, reader);
    reader.describeOverride = async () => page() as never;
    await expect(
      history.discoverHistoryRanges({
        historyStreamId: stream.historyStreamId,
        restart: false,
      }),
    ).rejects.toBeInstanceOf(ConversationHistoryReaderReportInvalid);
    expect(history.historyStream(stream.historyStreamId)).toMatchObject({
      cursorJson: null,
      state: 'ACTIVE',
    });
    expect(history.listHistoryRanges(stream.historyStreamId)).toEqual([]);
  });

  const invalidEventPages: ReadonlyArray<readonly [string, () => unknown]> = [
    [
      'event count',
      () => ({
        events: Array.from({ length: 101 }, (_, index) => historyEvent(`turn-${index}`, 'USER_PROMPT_SUBMITTED', 'bounded')),
        nextCursor: null,
        complete: true,
      }),
    ],
    [
      'payload bytes',
      () => ({
        events: [historyEvent('oversized', 'USER_PROMPT_SUBMITTED', 'x'.repeat(HISTORY_EVENT_PAGE_MAX_BYTES + 1))],
        nextCursor: null,
        complete: true,
      }),
    ],
    [
      'duplicate identity',
      () => ({
        events: [historyEvent('duplicate', 'USER_PROMPT_SUBMITTED', 'first'), historyEvent('duplicate', 'USER_PROMPT_SUBMITTED', 'second')],
        nextCursor: null,
        complete: true,
      }),
    ],
    [
      'event algebra',
      () => ({
        events: [
          {
            ...historyEvent('bad-stop', 'USER_PROMPT_SUBMITTED', 'payload'),
            stopCycle: 1,
          },
        ],
        nextCursor: null,
        complete: true,
      }),
    ],
    [
      'cursor progress',
      () => ({
        events: [],
        nextCursor: null,
        complete: false,
      }),
    ],
  ];

  it.each(invalidEventPages)('rejects invalid event %s before importing that page', async (_caseName, page) => {
    const { database, history, readers } = harness();
    const reader = new SyntheticHistoryReader();
    readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({
      ranges: [rangeReport('events', 'ORIGINAL_COMPLETE', 200)],
      nextCursor: null,
      complete: true,
    });
    await history.discoverHistoryRanges({
      historyStreamId: stream.historyStreamId,
      restart: false,
    });
    const [range] = history.listHistoryRanges(stream.historyStreamId);
    history.requestHistoryImport({
      userId: 'user-1',
      historyStreamId: stream.historyStreamId,
      historyRangeIds: [range!.historyRangeId],
    });
    reader.readOverride = async () => page() as never;
    const [claim] = history.claimDue(Date.now(), 1);
    await expect(history.executeClaim(claim!, new AbortController().signal)).rejects.toBeInstanceOf(ConversationHistoryReaderReportInvalid);
    expect(revisionFacts(database)).toEqual([]);
    expect(history.listHistoryRanges(stream.historyStreamId)[0]).toMatchObject({
      importState: 'PENDING',
      importedEventCount: 0,
    });
  });

  it('uses planned event count as an operation admission budget before grant creation', async () => {
    const { history, dataLifecycle } = harness();
    const reader = new SyntheticHistoryReader();
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({
      ranges: [rangeReport('first', 'ORIGINAL_COMPLETE', 25_001), rangeReport('second', 'ORIGINAL_COMPLETE', 25_000)],
      nextCursor: null,
      complete: true,
    });
    await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    const ranges = history.listHistoryRanges(stream.historyStreamId);
    expect(() =>
      history.requestHistoryImport({
        userId: 'user-1',
        historyStreamId: stream.historyStreamId,
        historyRangeIds: ranges.map((range) => range.historyRangeId),
      }),
    ).toThrowError(ConversationHistoryRangeNotImportable);
    expect(dataLifecycle.listUseOverviews().find((overview) => overview.useKind === 'CONVERSATION_HISTORY_READ')?.grants).toHaveLength(1);
  });

  it('cancels a reader hung before its first event page and releases the claim', async () => {
    const { history, readers } = harness();
    const reader = new SyntheticHistoryReader();
    readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({
      ranges: [rangeReport('hung', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: null,
      complete: true,
    });
    await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    const [range] = history.listHistoryRanges(stream.historyStreamId);
    const operation = history.requestHistoryImport({
      userId: 'user-1',
      historyStreamId: stream.historyStreamId,
      historyRangeIds: [range!.historyRangeId],
    });
    let readerAborted = false;
    reader.readOverride = (input) =>
      new Promise((_resolve) => {
        input.signal.addEventListener(
          'abort',
          () => {
            readerAborted = true;
          },
          { once: true },
        );
      });
    const [claim] = history.claimDue(Date.now(), 1);
    const controller = new AbortController();
    const execution = history.executeClaim(claim!, controller.signal);
    controller.abort();
    await expect(execution).rejects.toBeInstanceOf(ConversationHistoryReaderCancelled);
    expect(readerAborted).toBe(true);
    history.failClaim(claim!, { errorCode: 'CONVERSATION_HISTORY_READER_CANCELLED' });
    expect(history.historyImportOperation(operation.operationId)).toMatchObject({
      state: 'PENDING',
      claimToken: null,
      attemptCount: 1,
    });
  });

  it('terminates a slow reader page at the operation deadline', async () => {
    const { history, readers } = harness({ importDeadlineMs: 150 });
    const reader = new SyntheticHistoryReader();
    readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({
      ranges: [rangeReport('slow', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: null,
      complete: true,
    });
    await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    const [range] = history.listHistoryRanges(stream.historyStreamId);
    history.requestHistoryImport({
      userId: 'user-1',
      historyStreamId: stream.historyStreamId,
      historyRangeIds: [range!.historyRangeId],
    });
    reader.readOverride = () => new Promise(() => {});
    const [claim] = history.claimDue(Date.now(), 1);
    await expect(history.executeClaim(claim!, new AbortController().signal)).rejects.toBeInstanceOf(ConversationHistoryReaderDeadline);
  });

  it('bounds an infinite event stream by its admitted planned count', async () => {
    const { database, history, readers } = harness();
    const reader = new SyntheticHistoryReader();
    readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({
      ranges: [rangeReport('infinite', 'ORIGINAL_COMPLETE', 2)],
      nextCursor: null,
      complete: true,
    });
    await history.discoverHistoryRanges({
      historyStreamId: stream.historyStreamId,
      restart: false,
    });
    const [infinite] = history.listHistoryRanges(stream.historyStreamId);

    reader.readOverride = async (input) => {
      const index = input.cursor === null ? 0 : Number(input.cursor);
      return {
        events: [historyEvent(`turn-${index}`, 'USER_PROMPT_SUBMITTED', 'bounded')],
        nextCursor: String(index + 1),
        complete: false,
      };
    };
    history.requestHistoryImport({
      userId: 'user-1',
      historyStreamId: stream.historyStreamId,
      historyRangeIds: [infinite!.historyRangeId],
    });
    const [infiniteClaim] = history.claimDue(Date.now(), 1);
    await expect(history.executeClaim(infiniteClaim!, new AbortController().signal)).rejects.toBeInstanceOf(ConversationHistoryReaderReportInvalid);
    expect(revisionFacts(database)).toEqual([]);
  });
});
