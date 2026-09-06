import { describe, expect, it } from 'vitest';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import {
  SyntheticHistoryReader,
  acceptLiveTurn,
  conversationHistoryHarness as harness,
  driveHistoryImport,
  historyEvent,
  rangeReport,
  registerSyntheticStream,
  revisionFacts,
  sha256,
} from '../../test-support/conversation-history-fixture.js';
import {
  ConversationHistoryPreviewInvalid,
  ConversationHistoryDiscoveryGap,
  ConversationHistoryRangeNotImportable,
  ConversationHistoryReaderCancelled,
  ConversationHistoryReaderDeadline,
  ConversationHistoryReaderDrift,
  ConversationHistoryReaderReportInvalid,
  ConversationHistoryReadUnauthorized,
  HISTORY_EVENT_PAGE_MAX_BYTES,
  HISTORY_IMPORT_MAX_PLANNED_EVENTS,
  HISTORY_RANGE_PAGE_MAX_RANGES,
  historyRangeSetDigest,
  type HistoryImportPreviewDisplay,
} from './source-conversation-history-contract.js';
import { historyRangeCutFacts } from './source-conversation-history-values.js';
import { SourceEvidenceStateCorrupt } from './source-evidence-values.js';

describe('conversation history discovery', () => {
  it('reads no native history and mutates no discovery state without the exact Agent grant', async () => {
    const { history, dataLifecycle, historyGrant } = harness();
    const reader = new SyntheticHistoryReader();
    const stream = registerSyntheticStream(history, reader);
    dataLifecycle.revokeGrant(historyGrant.permissionId);
    reader.pushPage({
      ranges: [rangeReport('range-a', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: null,
      complete: true,
    });

    await expect(
      history.discoverHistoryRanges({
        historyStreamId: stream.historyStreamId,
        restart: true,
      }),
    ).rejects.toBeInstanceOf(ConversationHistoryReadUnauthorized);
    expect(reader.describeCalls).toEqual([]);
    expect(history.historyStream(stream.historyStreamId)).toMatchObject({
      state: 'ACTIVE',
      discoveryGeneration: 1,
      cursorJson: null,
    });
    expect(history.listHistoryRanges(stream.historyStreamId)).toEqual([]);
  });

  it('commits no discovery facts when the exact grant generation changes in flight', async () => {
    const { database, history, readers, historyGrant } = harness();
    const reader = new SyntheticHistoryReader();
    readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = registerSyntheticStream(history, reader);
    reader.describeOverride = async () => {
      database.run(
        `UPDATE dl_data_use_grants SET generation = generation + 1
         WHERE permission_id = ?`,
        historyGrant.permissionId,
      );
      return {
        ranges: [rangeReport('range-a', 'ORIGINAL_COMPLETE', 1)],
        nextCursor: null,
        complete: true,
      };
    };

    await expect(
      history.discoverHistoryRanges({
        historyStreamId: stream.historyStreamId,
        restart: false,
      }),
    ).rejects.toThrow(ConversationHistoryReadUnauthorized);
    expect(history.listHistoryRanges(stream.historyStreamId)).toEqual([]);
    expect(history.historyStream(stream.historyStreamId)).toMatchObject({
      state: 'ACTIVE',
      cursorJson: null,
    });
  });

  it('registers a stream idempotently and rejects a different reader identity', () => {
    const { history } = harness();
    const reader = new SyntheticHistoryReader();
    const stream = registerSyntheticStream(history, reader);
    const again = registerSyntheticStream(history, reader);
    expect(again.historyStreamId).toBe(stream.historyStreamId);
    expect(again.state).toBe('ACTIVE');
    expect(() =>
      history.registerHistoryStream({
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        surfaceId: 'tui',
        nativeSessionId: 'session-1',
        readerId: 'another-reader',
        readerVersion: 1,
      }),
    ).toThrowError(ConversationHistoryReaderDrift);
  });

  it('persists out-of-order pages and resumes on the opaque cursor', async () => {
    const { history } = harness();
    const reader = new SyntheticHistoryReader();
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({
      ranges: [rangeReport('range-b', 'ORIGINAL_COMPLETE', 2), rangeReport('range-a', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: 'cursor-1',
      complete: false,
    });
    const first = await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    expect(first.complete).toBe(false);
    expect(history.historyStream(stream.historyStreamId)?.cursorJson).toBe('cursor-1');
    reader.pushPage({
      ranges: [rangeReport('range-c', 'UNAVAILABLE', 0)],
      nextCursor: null,
      complete: true,
    });
    const second = await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    expect(second.complete).toBe(true);
    expect(reader.describeCalls.map((call) => call.cursor)).toEqual([null, 'cursor-1']);
    const ranges = history.listHistoryRanges(stream.historyStreamId);
    expect(ranges.map((range) => range.nativeRangeKey)).toEqual(['range-b', 'range-a', 'range-c']);
    expect(ranges.map((range) => range.rangeSeq)).toEqual([0, 1, 2]);
    expect(ranges.map((range) => range.importState)).toEqual(['PENDING', 'PENDING', 'SKIPPED_UNAVAILABLE']);
    expect(history.historyStream(stream.historyStreamId)?.state).toBe('COMPLETED');
    // A COMPLETED stream does not re-page the reader.
    const third = await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    expect(third.upserted).toBe(0);
    expect(reader.describeCalls).toHaveLength(2);
  });

  it('rejects a range key repeated by a later page without changing accepted facts or cursor', async () => {
    const { history } = harness();
    const reader = new SyntheticHistoryReader();
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({
      ranges: [rangeReport('range-a', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: 'cursor-1',
      complete: false,
    });
    await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    reader.pushPage({
      ranges: [rangeReport('range-a', 'ORIGINAL_PARTIAL', 1)],
      nextCursor: null,
      complete: true,
    });
    await expect(history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false })).rejects.toBeInstanceOf(
      ConversationHistoryReaderReportInvalid,
    );
    expect(history.historyStream(stream.historyStreamId)).toMatchObject({
      cursorJson: 'cursor-1',
      state: 'ACTIVE',
    });
    expect(history.listHistoryRanges(stream.historyStreamId)).toEqual([
      expect.objectContaining({
        nativeRangeKey: 'range-a',
        fidelity: 'ORIGINAL_COMPLETE',
        missingReason: null,
      }),
    ]);
  });

  it('degrades exactly the range a native compaction marker covers, never the whole session', async () => {
    const { history } = harness();
    const reader = new SyntheticHistoryReader();
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({
      ranges: [
        rangeReport('before-compaction', 'ORIGINAL_COMPLETE', 2),
        rangeReport('compacted', 'COMPRESSED', 1),
        rangeReport('after-compaction', 'ORIGINAL_PARTIAL', 3),
      ],
      nextCursor: null,
      complete: true,
    });
    await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    const states = new Map(history.listHistoryRanges(stream.historyStreamId).map((range) => [range.nativeRangeKey, range] as const));
    expect(states.get('before-compaction')?.importState).toBe('PENDING');
    expect(states.get('after-compaction')?.importState).toBe('PENDING');
    expect(states.get('compacted')?.importState).toBe('AWAITING_CONFIRMATION');
    expect(states.get('after-compaction')?.fidelity).toBe('ORIGINAL_PARTIAL');
  });

  it('rescans immutable ranges, appends newly observed ranges and closes one complete generation', async () => {
    const { history } = harness();
    const reader = new SyntheticHistoryReader();
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({
      ranges: [rangeReport('range-a', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: null,
      complete: true,
    });
    await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    reader.pushPage({
      ranges: [rangeReport('range-a', 'ORIGINAL_COMPLETE', 1), rangeReport('range-b', 'ORIGINAL_COMPLETE', 2)],
      nextCursor: null,
      complete: true,
    });

    const rescanned = await history.discoverHistoryRanges({
      historyStreamId: stream.historyStreamId,
      restart: true,
    });
    expect(rescanned.stream).toMatchObject({ state: 'COMPLETED', discoveryGeneration: 2 });
    expect(history.listHistoryRanges(stream.historyStreamId)).toEqual([
      expect.objectContaining({ nativeRangeKey: 'range-a', lastObservedGeneration: 2 }),
      expect.objectContaining({ nativeRangeKey: 'range-b', lastObservedGeneration: 2 }),
    ]);
  });

  it('keeps prior facts and the stream open when a rescan omits an earlier native range', async () => {
    const { history } = harness();
    const reader = new SyntheticHistoryReader();
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({
      ranges: [rangeReport('range-a', 'ORIGINAL_COMPLETE', 1), rangeReport('range-b', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: null,
      complete: true,
    });
    await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    reader.pushPage({
      ranges: [rangeReport('range-b', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: null,
      complete: true,
    });

    await expect(
      history.discoverHistoryRanges({
        historyStreamId: stream.historyStreamId,
        restart: true,
      }),
    ).rejects.toBeInstanceOf(ConversationHistoryDiscoveryGap);
    expect(history.historyStream(stream.historyStreamId)).toMatchObject({
      state: 'ACTIVE',
      discoveryGeneration: 2,
      cursorJson: null,
    });
    expect(
      history.listHistoryRanges(stream.historyStreamId).map((range) => ({
        key: range.nativeRangeKey,
        generation: range.lastObservedGeneration,
      })),
    ).toEqual([
      { key: 'range-a', generation: 1 },
      { key: 'range-b', generation: 1 },
    ]);
  });

  it('rejects changed immutable range facts during a rescan', async () => {
    const { history } = harness();
    const reader = new SyntheticHistoryReader();
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({
      ranges: [rangeReport('range-a', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: null,
      complete: true,
    });
    await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    reader.pushPage({
      ranges: [rangeReport('range-a', 'ORIGINAL_PARTIAL', 1)],
      nextCursor: null,
      complete: true,
    });
    await expect(
      history.discoverHistoryRanges({
        historyStreamId: stream.historyStreamId,
        restart: true,
      }),
    ).rejects.toBeInstanceOf(ConversationHistoryReaderReportInvalid);
    expect(history.listHistoryRanges(stream.historyStreamId)[0]).toMatchObject({
      fidelity: 'ORIGINAL_COMPLETE',
      lastObservedGeneration: 1,
    });
  });
});

describe('conversation history import', () => {
  it('revokes before reading when the operation grant generation no longer matches', async () => {
    const { database, history, readers, historyGrant } = harness();
    const reader = new SyntheticHistoryReader();
    readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = registerSyntheticStream(history, reader);
    reader.setEvents('range-a', [historyEvent('turn-a', 'USER_PROMPT_SUBMITTED', 'original')]);
    reader.pushPage({
      ranges: [rangeReport('range-a', 'ORIGINAL_COMPLETE', 1)],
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
    database.run(`UPDATE dl_data_use_grants SET generation = generation + 1 WHERE permission_id = ?`, historyGrant.permissionId);

    await driveHistoryImport(history);
    expect(history.historyImportOperation(operation.operationId)).toMatchObject({
      state: 'REVOKED',
      importedEventCount: 0,
      lastErrorCode: 'HISTORY_IMPORT_GRANT_REVOKED',
    });
    expect(reader.readCalls).toEqual([]);
  });

  it('imports nothing when any selected range drifts from the admitted content cut', async () => {
    const { history, readers, database } = harness();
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
    const ranges = history.listHistoryRanges(stream.historyStreamId);
    const operation = history.requestHistoryImport({
      userId: 'user-1',
      historyStreamId: stream.historyStreamId,
      historyRangeIds: ranges.map(({ historyRangeId }) => historyRangeId),
    });
    reader.setEvents('range-b', [historyEvent('turn-b', 'USER_PROMPT_SUBMITTED', 'zeta')]);

    await driveHistoryImport(history);
    expect(history.historyImportOperation(operation.operationId)).toMatchObject({
      state: 'FAILED',
      importedEventCount: 0,
      lastErrorCode: 'CONVERSATION_HISTORY_READER_REPORT_INVALID',
    });
    expect(revisionFacts(database)).toEqual([]);
  });
  it('imports an ORIGINAL range through the same turn identity and inbox as live capture', async () => {
    const { database, history, sourceEvidence, drainer, readers } = harness();
    const live = acceptLiveTurn(sourceEvidence, drainer, {
      nativeTurnId: 'turn-1',
      eventKind: 'USER_PROMPT_SUBMITTED',
      payload: 'live prompt',
    });
    expect(live.drained).toBe('committed');
    const liveSourceId = sourceEvidence.connectorCapture.findConversationSourceId({
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
    });
    expect(liveSourceId).not.toBeNull();

    const reader = new SyntheticHistoryReader();
    readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = registerSyntheticStream(history, reader);
    // The range replays the live turn and adds two history-only events.
    reader.setEvents('rollout-0', [
      historyEvent('turn-1', 'USER_PROMPT_SUBMITTED', 'live prompt'),
      historyEvent('turn-1', 'ASSISTANT_STOP_OBSERVED', 'live answer'),
      historyEvent('turn-0', 'USER_PROMPT_SUBMITTED', 'older prompt'),
    ]);
    reader.pushPage({
      ranges: [rangeReport('rollout-0', 'ORIGINAL_COMPLETE', 3)],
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
    expect(operation.state).toBe('PENDING');
    await driveHistoryImport(history);

    const settled = history.historyImportOperation(operation.operationId);
    expect(settled?.state).toBe('COMPLETED');
    expect(settled?.importedEventCount).toBe(3);
    const settledRange = history.listHistoryRanges(stream.historyStreamId)[0]!;
    expect(settledRange.importState).toBe('IMPORTED');
    expect(settledRange.importedEventCount).toBe(3);

    // The replayed live turn produced no second turn row and no second Evidence:
    // the whole range shares the one conversation Source the live event created.
    const revisions = revisionFacts(database);
    expect(revisions).toHaveLength(3);
    expect(revisions.filter((revision) => revision.origin === 'LIVE')).toHaveLength(1);
    expect(revisions.filter((revision) => revision.origin === 'HISTORY_BACKFILL')).toHaveLength(2);
    const sourceIds = database.all<{ source_id: string }>(`SELECT DISTINCT source_id FROM se_source_revisions`);
    expect(sourceIds).toEqual([{ source_id: liveSourceId }]);
    const evidenceCount = database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM se_evidence`);
    expect(evidenceCount?.count).toBe(3);

    // A redundant re-acceptance of an imported event is the same NO_CHANGE replay.
    const replay = sourceEvidence.connectorCapture.accept(
      {
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        nativeSessionId: 'session-1',
        nativeTurnId: 'turn-0',
        eventKind: 'USER_PROMPT_SUBMITTED',
        origin: 'HISTORY_BACKFILL',
        bridgeRequestId: 'history-import:redundant',
        agentSessionGeneration: 1,
        permissionGeneration: 1,
        deletionGenerationObserved: 0,
        stopCycle: null,
        stopHookActive: null,
        payloadSha256: sha256('older prompt'),
        payload: 'older prompt',
        cwdHint: null,
        occurredAtMs: 1,
        capturedAtMs: 3,
      },
      { maxPendingEvents: 100, maxPendingPayloadBytes: 1_000_000 },
    );
    expect(replay.outcome).toBe('NO_CHANGE_IDEMPOTENT');
    // Settled ranges refuse a second import request.
    expect(() =>
      history.requestHistoryImport({
        userId: 'user-1',
        historyStreamId: stream.historyStreamId,
        historyRangeIds: [range!.historyRangeId],
      }),
    ).toThrowError(ConversationHistoryRangeNotImportable);
  });

  it('ends REVOKED when the operation grant moves mid-import and resumes under a new grant', async () => {
    const { database, history, dataLifecycle, readers, historyGrant } = harness();
    const reader = new SyntheticHistoryReader();
    readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = registerSyntheticStream(history, reader);
    reader.setEvents('rollout-0', [
      historyEvent('turn-1', 'USER_PROMPT_SUBMITTED', 'one'),
      historyEvent('turn-2', 'USER_PROMPT_SUBMITTED', 'two'),
      historyEvent('turn-3', 'USER_PROMPT_SUBMITTED', 'three'),
    ]);
    reader.pushPage({
      ranges: [rangeReport('rollout-0', 'ORIGINAL_COMPLETE', 3)],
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
    // Revoke the Agent-scoped history-read grant while the second event is in flight.
    reader.onReadEvent = (_rangeKey, index) => {
      if (index === 1) dataLifecycle.revokeGrant(historyGrant.permissionId);
    };
    await driveHistoryImport(history);

    const revoked = history.historyImportOperation(operation.operationId);
    expect(revoked?.state).toBe('REVOKED');
    expect(revoked?.lastErrorCode).toBe('HISTORY_IMPORT_GRANT_REVOKED');
    // The reader report is validated before SourceEvidence writes, so a
    // revocation observed while paging commits none of that report.
    expect(revisionFacts(database)).toEqual([]);
    const released = history.listHistoryRanges(stream.historyStreamId)[0]!;
    expect(released.importState).toBe('PENDING');
    expect(released.importOperationId).toBeNull();

    // A fresh explicit history-read grant authorizes a later request.
    dataLifecycle.grantUse({
      useKind: 'CONVERSATION_HISTORY_READ',
      userId: 'user-1',
      scope: exactDataUseScope({ agent: 'agent-1' }),
    });
    reader.onReadEvent = null;
    const resumed = history.requestHistoryImport({
      userId: 'user-1',
      historyStreamId: stream.historyStreamId,
      historyRangeIds: [range!.historyRangeId],
    });
    await driveHistoryImport(history);
    expect(history.historyImportOperation(resumed.operationId)?.state).toBe('COMPLETED');
    expect(revisionFacts(database)).toHaveLength(3);
    expect(history.listHistoryRanges(stream.historyStreamId)[0]).toMatchObject({
      importState: 'IMPORTED',
      importedEventCount: 3,
    });
  });

  it('discards backfilled events behind a deletion barrier like any late event', async () => {
    const { database, history, sourceEvidence, drainer, readers, barriers } = harness();
    const live = acceptLiveTurn(sourceEvidence, drainer, {
      nativeTurnId: 'turn-1',
      eventKind: 'USER_PROMPT_SUBMITTED',
      payload: 'live prompt',
    });
    expect(live.drained).toBe('committed');
    const sourceId = sourceEvidence.connectorCapture.findConversationSourceId({
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
    })!;
    barriers.set(sourceId, { generation: 1, sourceGeneration: 1 });

    const reader = new SyntheticHistoryReader();
    readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = registerSyntheticStream(history, reader);
    reader.setEvents('rollout-0', [historyEvent('turn-0', 'USER_PROMPT_SUBMITTED', 'deleted history')]);
    reader.pushPage({
      ranges: [rangeReport('rollout-0', 'ORIGINAL_COMPLETE', 1)],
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

    expect(history.historyImportOperation(operation.operationId)?.state).toBe('COMPLETED');
    // The barrier discarded the event at drain time: no revision, no Evidence.
    expect(revisionFacts(database)).toHaveLength(1);
    expect(history.listHistoryRanges(stream.historyStreamId)[0]).toMatchObject({
      importState: 'IMPORTED',
      importedEventCount: 0,
    });
    const discarded = database.get<{ status: string; last_error_code: string }>(
      `SELECT inbox.status, inbox.last_error_code
       FROM se_connector_inbox AS inbox
       JOIN se_connector_turns AS turn USING (connector_turn_id)
       WHERE turn.origin = 'HISTORY_BACKFILL'`,
    );
    expect(discarded).toEqual({ status: 'discarded', last_error_code: 'DELETED_GENERATION' });
  });
});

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
