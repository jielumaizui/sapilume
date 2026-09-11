import { describe, expect, it } from 'vitest';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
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
} from './conversation-history-fixture.js';
import { ConversationHistoryRangeNotImportable } from '../modules/source-evidence/source-conversation-history-contract.js';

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
