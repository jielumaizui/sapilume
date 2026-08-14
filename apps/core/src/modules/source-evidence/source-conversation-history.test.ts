import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { ConnectorInboxDrainer } from '../../gateway/local-agent-gateway/connector-inbox-drainer.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { SqliteDataLifecycleRepository } from '../../adapters/sqlite/data-lifecycle-repository.js';
import { SqliteSourceEvidenceRepository } from '../../adapters/sqlite/source-evidence-repository.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import {
  ConversationHistoryPreviewInvalid,
  ConversationHistoryRangeNotImportable,
  ConversationHistoryReaderDrift,
  ConversationHistoryReaderReportInvalid,
  historyRangeSetDigest,
  type ConversationHistoryEvent,
  type ConversationHistoryRangeReport,
  type ConversationHistoryReader,
  type HistoryImportPreviewDisplay,
} from './source-conversation-history-contract.js';
import { SourceConversationHistory } from './source-conversation-history.js';
import { SourceEvidence } from './source-evidence.js';
import { SourceEvidenceStateCorrupt } from './source-evidence-values.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];

function sha256(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

interface SyntheticPage {
  readonly ranges: readonly ConversationHistoryRangeReport[];
  readonly nextCursor: string | null;
  readonly complete: boolean;
}

/** Synthetic transcript fixture: queued discovery pages and per-range lazy events. */
class SyntheticHistoryReader implements ConversationHistoryReader {
  readonly readerId = 'synthetic-history-reader';
  readonly readerVersion = 1;
  readonly describeCalls: Array<{ nativeSessionId: string; cursor: string | null }> = [];
  readonly readCalls: Array<{ nativeSessionId: string; nativeRangeKey: string }> = [];
  private pages: SyntheticPage[] = [];
  private readonly events = new Map<string, readonly ConversationHistoryEvent[]>();
  onReadEvent: ((rangeKey: string, index: number) => void) | null = null;

  pushPage(page: SyntheticPage): void {
    this.pages.push(page);
  }

  setEvents(nativeRangeKey: string, events: readonly ConversationHistoryEvent[]): void {
    this.events.set(nativeRangeKey, events);
  }

  describeRanges(input: { nativeSessionId: string; cursor: string | null }) {
    this.describeCalls.push(input);
    const page = this.pages.shift();
    if (page === undefined) return { ranges: [], nextCursor: input.cursor, complete: true };
    return { ranges: page.ranges, nextCursor: page.nextCursor, complete: page.complete };
  }

  readRangeEvents(input: {
    nativeSessionId: string;
    nativeRangeKey: string;
  }): Iterable<ConversationHistoryEvent> {
    this.readCalls.push(input);
    const events = this.events.get(input.nativeRangeKey) ?? [];
    const hook = this.onReadEvent;
    const rangeKey = input.nativeRangeKey;
    return (function* () {
      for (let index = 0; index < events.length; index += 1) {
        hook?.(rangeKey, index);
        yield events[index]!;
      }
    })();
  }
}

function rangeReport(
  nativeRangeKey: string,
  fidelity: ConversationHistoryRangeReport['fidelity'],
  plannedEventCount: number,
  extra: Partial<ConversationHistoryRangeReport> = {},
): ConversationHistoryRangeReport {
  return {
    nativeRangeKey,
    fidelity,
    missingReason: fidelity === 'UNAVAILABLE' ? 'native log segment rotated away' : null,
    compressionSource: fidelity === 'COMPRESSED' ? 'native compaction marker' : null,
    estimatedLossNote: fidelity === 'COMPRESSED' ? 'tool outputs folded into the summary' : null,
    plannedEventCount,
    ...extra,
  };
}

function historyEvent(
  nativeTurnId: string,
  eventKind: ConversationHistoryEvent['eventKind'],
  payload: string,
): ConversationHistoryEvent {
  return {
    nativeTurnId,
    eventKind,
    payload,
    occurredAtMs: 1,
    stopCycle: eventKind === 'ASSISTANT_STOP_OBSERVED' ? 1 : null,
  };
}

function harness() {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-history-'));
  directories.push(directory);
  const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
  databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users VALUES (?, 'en', 'done', 1, 1)`, 'user-1');
  database.run(`INSERT INTO uc_agent_registrations VALUES (?, 'codex', 'primary', 1, 1)`, 'agent-1');
  const readModelStore = new ReadModelStore(database);
  const repository = new SqliteSourceEvidenceRepository(database, readModelStore);
  const barriers = new Map<string, { generation: number; sourceGeneration: number }>();
  const dataLifecycle = new DataLifecycle(
    new SqliteDataLifecycleRepository(database, readModelStore),
  );
  const sourceEvidence = new SourceEvidence(repository, {
    deletionBarrierFor: (_targetType, targetKey) => barriers.get(targetKey) ?? null,
  });
  const drainer = new ConnectorInboxDrainer({
    sourceEvidence,
    userId: () => 'user-1',
    claimLeaseMs: 30_000,
    dataLifecycle: {
      checkEligibility: (request) => dataLifecycle.checkEligibility(request),
      deletionBarrierFor: (_targetType, targetKey) => barriers.get(targetKey) ?? null,
    },
    conversationCommitHook: undefined,
  });
  const readers = new Map<string, ConversationHistoryReader>();
  const grants: Array<{ operationId: string; permissionId: string }> = [];
  sourceEvidence.conversationHistory.attach({
    readerFor: (readerId, readerVersion) => readers.get(`${readerId}@${readerVersion}`) ?? null,
    grantHistoryImportUse: ({ userId, operationId, agentRegistrationId }) => {
      const grant = dataLifecycle.grantUse({
        useKind: 'NEW_CONVERSATION_CAPTURE',
        userId,
        scope: exactDataUseScope({ operation: operationId, agent: agentRegistrationId }),
      });
      grants.push({ operationId, permissionId: grant.permissionId });
      return { permissionId: grant.permissionId, generation: grant.generation };
    },
    eligibility: {
      check: ({ userId, permissionId }) => {
        const grant = dataLifecycle.dataUseGrant(permissionId);
        return {
          granted: grant !== null && grant.userId === userId && grant.state === 'granted',
          generation: grant?.generation ?? null,
        };
      },
    },
    drain: (input) => drainer.drainClaimedInboxEvent(input),
    retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
    claimLeaseMs: 30_000,
    previewTtlMs: 60_000,
    importDeadlineMs: 60_000,
    inboxLimits: { maxPendingEvents: 100, maxPendingPayloadBytes: 1_000_000 },
  });
  return {
    database,
    repository,
    sourceEvidence,
    dataLifecycle,
    barriers,
    readers,
    grants,
    drainer,
    history: sourceEvidence.conversationHistory,
  };
}

afterEach(() => {
  while (databases.length > 0) databases.pop()?.close();
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

async function driveHistoryImport(history: SourceConversationHistory): Promise<void> {
  for (;;) {
    const claims = history.claimDue(Date.now() + 60_000, 10);
    if (claims.length === 0) return;
    for (const claim of claims) {
      try {
        await history.executeClaim(claim, new AbortController().signal);
      } catch (error) {
        const code = (error as { code?: string }).code ?? 'HISTORY_IMPORT_EXECUTION_FAILED';
        history.failClaim(claim, { errorCode: code });
      }
    }
  }
}

function registerSyntheticStream(
  history: SourceConversationHistory,
  reader: SyntheticHistoryReader,
  nativeSessionId = 'session-1',
) {
  return history.registerHistoryStream({
    userId: 'user-1',
    agentRegistrationId: 'agent-1',
    connectorInstallationId: 'installation-1',
    surfaceId: 'native-tui',
    nativeSessionId,
    readerId: reader.readerId,
    readerVersion: reader.readerVersion,
  });
}

function acceptLiveTurn(
  sourceEvidence: SourceEvidence,
  drainer: ConnectorInboxDrainer,
  input: { nativeTurnId: string; eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED'; payload: string },
) {
  const accepted = sourceEvidence.connectorCapture.accept({
    agentRegistrationId: 'agent-1',
    connectorInstallationId: 'installation-1',
    nativeSessionId: 'session-1',
    nativeTurnId: input.nativeTurnId,
    eventKind: input.eventKind,
    origin: 'LIVE',
    bridgeRequestId: `live-${input.nativeTurnId}-${input.eventKind}`,
    agentSessionGeneration: 1,
    permissionGeneration: 1,
    deletionGenerationObserved: 0,
    stopCycle: input.eventKind === 'ASSISTANT_STOP_OBSERVED' ? 1 : null,
    stopHookActive: input.eventKind === 'ASSISTANT_STOP_OBSERVED' ? true : null,
    payloadSha256: sha256(input.payload),
    payload: input.payload,
    cwdHint: null,
    occurredAtMs: 1,
    capturedAtMs: 2,
  }, { maxPendingEvents: 100, maxPendingPayloadBytes: 1_000_000 });
  if (accepted.inboxId === null) throw new Error('live acceptance without inbox');
  return { accepted, drained: drainer.drainInboxEvent(accepted.inboxId) };
}

function revisionFacts(database: SqliteDatabase) {
  return database.all<{
    revision_kind: string;
    origin: string;
    native_turn_id: string | null;
  }>(
    `SELECT revision_kind, origin, native_turn_id FROM se_source_revisions ORDER BY revision_seq`,
  );
}

describe('conversation history discovery', () => {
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
        surfaceId: 'native-tui',
        nativeSessionId: 'session-1',
        readerId: 'another-reader',
        readerVersion: 1,
      })).toThrowError(ConversationHistoryReaderDrift);
  });

  it('persists out-of-order and duplicated pages once, resumes on the opaque cursor', () => {
    const { history } = harness();
    const reader = new SyntheticHistoryReader();
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({
      ranges: [rangeReport('range-b', 'ORIGINAL_COMPLETE', 2), rangeReport('range-a', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: 'cursor-1',
      complete: false,
    });
    const first = history.syncHistoryRanges({ historyStreamId: stream.historyStreamId, reader });
    expect(first.complete).toBe(false);
    expect(history.historyStream(stream.historyStreamId)?.cursorJson).toBe('cursor-1');
    // A duplicate page re-reporting range-a is an idempotent refresh, not a second range.
    reader.pushPage({
      ranges: [
        rangeReport('range-a', 'ORIGINAL_COMPLETE', 1),
        rangeReport('range-c', 'UNAVAILABLE', 0),
      ],
      nextCursor: null,
      complete: true,
    });
    const second = history.syncHistoryRanges({ historyStreamId: stream.historyStreamId, reader });
    expect(second.complete).toBe(true);
    expect(reader.describeCalls.map((call) => call.cursor)).toEqual([null, 'cursor-1']);
    const ranges = history.listHistoryRanges(stream.historyStreamId);
    expect(ranges.map((range) => range.nativeRangeKey)).toEqual(['range-b', 'range-a', 'range-c']);
    expect(ranges.map((range) => range.rangeSeq)).toEqual([0, 1, 2]);
    expect(ranges.map((range) => range.importState)).toEqual([
      'PENDING',
      'PENDING',
      'SKIPPED_UNAVAILABLE',
    ]);
    expect(history.historyStream(stream.historyStreamId)?.state).toBe('COMPLETED');
    // A COMPLETED stream does not re-page the reader.
    const third = history.syncHistoryRanges({ historyStreamId: stream.historyStreamId, reader });
    expect(third.upserted).toBe(0);
    expect(reader.describeCalls).toHaveLength(2);
  });

  it('degrades exactly the range a native compaction marker covers, never the whole session', () => {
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
    history.syncHistoryRanges({ historyStreamId: stream.historyStreamId, reader });
    const states = new Map(
      history.listHistoryRanges(stream.historyStreamId)
        .map((range) => [range.nativeRangeKey, range] as const),
    );
    expect(states.get('before-compaction')?.importState).toBe('PENDING');
    expect(states.get('after-compaction')?.importState).toBe('PENDING');
    expect(states.get('compacted')?.importState).toBe('AWAITING_CONFIRMATION');
    expect(states.get('after-compaction')?.fidelity).toBe('ORIGINAL_PARTIAL');
  });
});

describe('conversation history import', () => {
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
    reader.pushPage({
      ranges: [rangeReport('rollout-0', 'ORIGINAL_COMPLETE', 3)],
      nextCursor: null,
      complete: true,
    });
    history.syncHistoryRanges({ historyStreamId: stream.historyStreamId, reader });
    // The range replays the live turn and adds two history-only events.
    reader.setEvents('rollout-0', [
      historyEvent('turn-1', 'USER_PROMPT_SUBMITTED', 'live prompt'),
      historyEvent('turn-1', 'ASSISTANT_STOP_OBSERVED', 'live answer'),
      historyEvent('turn-0', 'USER_PROMPT_SUBMITTED', 'older prompt'),
    ]);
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
    const sourceIds = database.all<{ source_id: string }>(
      `SELECT DISTINCT source_id FROM se_source_revisions`,
    );
    expect(sourceIds).toEqual([{ source_id: liveSourceId }]);
    const evidenceCount = database.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM se_evidence`,
    );
    expect(evidenceCount?.count).toBe(3);

    // A redundant re-acceptance of an imported event is the same NO_CHANGE replay.
    const replay = sourceEvidence.connectorCapture.accept({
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
    }, { maxPendingEvents: 100, maxPendingPayloadBytes: 1_000_000 });
    expect(replay.outcome).toBe('NO_CHANGE_IDEMPOTENT');
    // Settled ranges refuse a second import request.
    expect(() =>
      history.requestHistoryImport({
        userId: 'user-1',
        historyStreamId: stream.historyStreamId,
        historyRangeIds: [range!.historyRangeId],
      })).toThrowError(ConversationHistoryRangeNotImportable);
  });

  it('ends REVOKED when the operation grant moves mid-import and resumes under a new grant', async () => {
    const { database, history, dataLifecycle, readers, grants } = harness();
    const reader = new SyntheticHistoryReader();
    readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({
      ranges: [rangeReport('rollout-0', 'ORIGINAL_COMPLETE', 3)],
      nextCursor: null,
      complete: true,
    });
    history.syncHistoryRanges({ historyStreamId: stream.historyStreamId, reader });
    reader.setEvents('rollout-0', [
      historyEvent('turn-1', 'USER_PROMPT_SUBMITTED', 'one'),
      historyEvent('turn-2', 'USER_PROMPT_SUBMITTED', 'two'),
      historyEvent('turn-3', 'USER_PROMPT_SUBMITTED', 'three'),
    ]);
    const [range] = history.listHistoryRanges(stream.historyStreamId);
    const operation = history.requestHistoryImport({
      userId: 'user-1',
      historyStreamId: stream.historyStreamId,
      historyRangeIds: [range!.historyRangeId],
    });
    // Revoke the operation-scoped grant while the second event is in flight.
    reader.onReadEvent = (_rangeKey, index) => {
      if (index === 1) dataLifecycle.revokeGrant(grants[0]!.permissionId);
    };
    await driveHistoryImport(history);

    const revoked = history.historyImportOperation(operation.operationId);
    expect(revoked?.state).toBe('REVOKED');
    expect(revoked?.lastErrorCode).toBe('HISTORY_IMPORT_GRANT_REVOKED');
    // Only the first event committed; the range fell back to an unbound PENDING.
    expect(revisionFacts(database)).toHaveLength(1);
    const released = history.listHistoryRanges(stream.historyStreamId)[0]!;
    expect(released.importState).toBe('PENDING');
    expect(released.importOperationId).toBeNull();

    // A fresh request creates a fresh grant and resumes on event identity:
    // the already-imported first event is a replay skip, not a duplicate.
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
    reader.pushPage({
      ranges: [rangeReport('rollout-0', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: null,
      complete: true,
    });
    history.syncHistoryRanges({ historyStreamId: stream.historyStreamId, reader });
    reader.setEvents('rollout-0', [historyEvent('turn-0', 'USER_PROMPT_SUBMITTED', 'deleted history')]);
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
  function compressedHarness() {
    const stack = harness();
    const reader = new SyntheticHistoryReader();
    stack.readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = registerSyntheticStream(stack.history, reader);
    reader.pushPage({
      ranges: [rangeReport('compacted', 'COMPRESSED', 1)],
      nextCursor: null,
      complete: true,
    });
    stack.history.syncHistoryRanges({ historyStreamId: stream.historyStreamId, reader });
    reader.setEvents('compacted', [
      historyEvent('turn-summary', 'ASSISTANT_STOP_OBSERVED', 'native summary of the compacted span'),
    ]);
    return { ...stack, reader, stream };
  }

  it('reads nothing and imports nothing before a confirmed preview exists', async () => {
    const { history, reader, stream } = compressedHarness();
    const [range] = history.listHistoryRanges(stream.historyStreamId);
    expect(range).toMatchObject({ importState: 'AWAITING_CONFIRMATION', importedEventCount: 0 });
    expect(() =>
      history.requestHistoryImport({
        userId: 'user-1',
        historyStreamId: stream.historyStreamId,
        historyRangeIds: [range!.historyRangeId],
      })).toThrowError(ConversationHistoryRangeNotImportable);
    expect(reader.readCalls).toEqual([]);
    expect(history.listHistoryRanges(stream.historyStreamId)[0]?.importState)
      .toBe('AWAITING_CONFIRMATION');
  });

  it('shows the full display facts, then imports honestly after confirmation', async () => {
    const { database, history, dataLifecycle, reader, stream } = compressedHarness();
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
      surfaceId: 'native-tui',
      nativeSessionId: 'session-1',
      ranges: [{
        nativeRangeKey: 'compacted',
        fidelity: 'COMPRESSED',
        missingReason: null,
        compressionSource: 'native compaction marker',
        estimatedLossNote: 'tool outputs folded into the summary',
        plannedEventCount: 1,
      }],
    });
    expect(preview.rangeSetDigest).toBe(historyRangeSetDigest(
      {
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        surfaceId: 'native-tui',
        nativeSessionId: 'session-1',
      },
      display.ranges,
    ));

    const operation = history.confirmHistoryImportPreview({
      previewId: preview.previewId,
      userId: 'user-1',
    });
    expect(
      history.historyImportPreview(preview.previewId),
    ).toMatchObject({ status: 'CONFIRMED', importOperationId: operation.operationId });
    // The confirmation itself created the operation+agent double-EXACT grant.
    const grant = dataLifecycle.listUseOverviews()
      .find((overview) => overview.useKind === 'NEW_CONVERSATION_CAPTURE')!
      .grants.find((candidate) => candidate.scope.operation.mode === 'EXACT' &&
        candidate.scope.operation.value === operation.operationId);
    expect(grant?.scope.agent).toEqual({ mode: 'EXACT', value: 'agent-1' });
    expect(operation.authorizationPermissionId).toBe(grant?.permissionId);

    await driveHistoryImport(history);
    expect(history.historyImportOperation(operation.operationId)?.state).toBe('COMPLETED');
    // The range imported as COMPRESSED and stays COMPRESSED — never laundered.
    expect(history.listHistoryRanges(stream.historyStreamId)[0]).toMatchObject({
      importState: 'IMPORTED',
      fidelity: 'COMPRESSED',
      importedEventCount: 1,
    });
    expect(revisionFacts(database)).toEqual([{
      revision_kind: 'ASSISTANT_STOP_OBSERVED',
      origin: 'HISTORY_BACKFILL',
      native_turn_id: 'turn-summary',
    }]);
    // A consumed preview cannot confirm twice.
    expect(() =>
      history.confirmHistoryImportPreview({ previewId: preview.previewId, userId: 'user-1' }))
      .toThrowError(new ConversationHistoryPreviewInvalid('CONSUMED'));
  });

  it('rejects a drifted confirm with the 409-class DRIFTED semantics', () => {
    const { history, reader, stream } = (() => {
      const stack = harness();
      const driftingReader = new SyntheticHistoryReader();
      stack.readers.set(
        `${driftingReader.readerId}@${driftingReader.readerVersion}`,
        driftingReader,
      );
      const driftingStream = registerSyntheticStream(stack.history, driftingReader);
      driftingReader.pushPage({
        ranges: [rangeReport('compacted', 'COMPRESSED', 1)],
        nextCursor: 'cursor-1',
        complete: false,
      });
      stack.history.syncHistoryRanges({
        historyStreamId: driftingStream.historyStreamId,
        reader: driftingReader,
      });
      return { ...stack, reader: driftingReader, stream: driftingStream };
    })();
    const preview = history.createHistoryImportPreview({
      requestId: 'preview-drift',
      userId: 'user-1',
      historyStreamId: stream.historyStreamId,
    });
    // The reader re-reports the same range with a different loss estimate
    // before the user confirms: the frozen digest no longer matches.
    reader.pushPage({
      ranges: [rangeReport('compacted', 'COMPRESSED', 1, {
        estimatedLossNote: 'everything except the final summary was dropped',
      })],
      nextCursor: null,
      complete: true,
    });
    history.syncHistoryRanges({ historyStreamId: stream.historyStreamId, reader });
    expect(() =>
      history.confirmHistoryImportPreview({ previewId: preview.previewId, userId: 'user-1' }))
      .toThrowError(new ConversationHistoryPreviewInvalid('DRIFTED'));
    expect(history.historyImportPreview(preview.previewId)?.status).toBe('ACTIVE');
    expect(history.listHistoryRanges(stream.historyStreamId)[0]?.importState)
      .toBe('AWAITING_CONFIRMATION');
  });

  it('expires an unconfirmed preview and never confirms it afterwards', () => {
    const { history, stream } = compressedHarness();
    const preview = history.createHistoryImportPreview({
      requestId: 'preview-expiry',
      userId: 'user-1',
      historyStreamId: stream.historyStreamId,
    });
    // The participant's own maintenance sweep (claimDue) expires it.
    history.claimDue(preview.expiresAtMs, 10);
    expect(history.historyImportPreview(preview.previewId)?.status).toBe('EXPIRED');
    expect(() =>
      history.confirmHistoryImportPreview({ previewId: preview.previewId, userId: 'user-1' }))
      .toThrowError(new ConversationHistoryPreviewInvalid('EXPIRED'));
    expect(history.listHistoryRanges(stream.historyStreamId)[0]?.importOperationId).toBeNull();
  });

  it('skips an UNAVAILABLE range with zero content reads', () => {
    const { history, reader, stream } = (() => {
      const stack = harness();
      const unavailableReader = new SyntheticHistoryReader();
      stack.readers.set(
        `${unavailableReader.readerId}@${unavailableReader.readerVersion}`,
        unavailableReader,
      );
      const unavailableStream = registerSyntheticStream(stack.history, unavailableReader);
      unavailableReader.pushPage({
        ranges: [rangeReport('lost', 'UNAVAILABLE', 0)],
        nextCursor: null,
        complete: true,
      });
      stack.history.syncHistoryRanges({
        historyStreamId: unavailableStream.historyStreamId,
        reader: unavailableReader,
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
      })).toThrowError(ConversationHistoryRangeNotImportable);
    expect(() =>
      history.createHistoryImportPreview({
        requestId: 'preview-unavailable',
        userId: 'user-1',
        historyStreamId: stream.historyStreamId,
      })).toThrowError(new ConversationHistoryPreviewInvalid('NOTHING_TO_CONFIRM'));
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
                 'native-tui', 'session-corrupt', 'reader-corrupt', 1, NULL,
                 'PAUSED', 1, 1)`,
    );
    database.exec('PRAGMA ignore_check_constraints = OFF');

    expect(() => repository.findHistoryStream('stream-corrupt')).toThrow(
      SourceEvidenceStateCorrupt,
    );
  });

  it('completes two interleaved import operations without false revocation', async () => {
    const { database, history, readers } = harness();
    const reader = new SyntheticHistoryReader();
    readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({
      ranges: [
        rangeReport('range-a', 'ORIGINAL_COMPLETE', 1),
        rangeReport('range-b', 'ORIGINAL_COMPLETE', 1),
      ],
      nextCursor: null,
      complete: true,
    });
    history.syncHistoryRanges({ historyStreamId: stream.historyStreamId, reader });
    reader.setEvents('range-a', [historyEvent('turn-a', 'USER_PROMPT_SUBMITTED', 'alpha')]);
    reader.setEvents('range-b', [historyEvent('turn-b', 'USER_PROMPT_SUBMITTED', 'beta')]);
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

  it('fails terminally on a same-identity payload conflict without rewriting the turn', async () => {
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
    reader.pushPage({
      ranges: [rangeReport('rollout-0', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: null,
      complete: true,
    });
    history.syncHistoryRanges({ historyStreamId: stream.historyStreamId, reader });
    // Same turn identity, different payload: a conflict, never a silent skip.
    reader.setEvents('rollout-0', [
      historyEvent('turn-1', 'USER_PROMPT_SUBMITTED', 'tampered prompt'),
    ]);
    const [range] = history.listHistoryRanges(stream.historyStreamId);
    const operation = history.requestHistoryImport({
      userId: 'user-1',
      historyStreamId: stream.historyStreamId,
      historyRangeIds: [range!.historyRangeId],
    });
    await driveHistoryImport(history);

    const failed = history.historyImportOperation(operation.operationId);
    // Exactly maxAttempts executions, then a content-free terminal failure.
    expect(reader.readCalls).toHaveLength(3);
    expect(failed).toMatchObject({
      state: 'FAILED',
      attemptCount: 3,
      lastErrorCode: 'SOURCE_EVENT_CONFLICT',
      importedEventCount: 0,
    });
    // The committed turn and its revision are untouched.
    expect(revisionFacts(database)).toHaveLength(1);
    expect(revisionFacts(database)[0]).toMatchObject({ origin: 'LIVE' });
    expect(sourceEvidence.connectorCapture.findEvent({
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'turn-1',
      eventKind: 'USER_PROMPT_SUBMITTED',
    })?.sourceRevisionId).toBe(committedTurn!.sourceRevisionId!);
    // The terminal failure released the range; it is requestable again.
    const released = history.listHistoryRanges(stream.historyStreamId)[0]!;
    expect(released).toMatchObject({ importState: 'PENDING', importOperationId: null });
    const reRequested = history.requestHistoryImport({
      userId: 'user-1',
      historyStreamId: stream.historyStreamId,
      historyRangeIds: [range!.historyRangeId],
    });
    expect(reRequested.state).toBe('PENDING');
  });

  it('notes a plan/count drift on the completed receipt', async () => {
    const { history, readers } = harness();
    const reader = new SyntheticHistoryReader();
    readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({
      ranges: [rangeReport('rollout-0', 'ORIGINAL_COMPLETE', 5)],
      nextCursor: null,
      complete: true,
    });
    history.syncHistoryRanges({ historyStreamId: stream.historyStreamId, reader });
    // The reader planned five events but only two exist.
    reader.setEvents('rollout-0', [
      historyEvent('turn-1', 'USER_PROMPT_SUBMITTED', 'one'),
      historyEvent('turn-2', 'USER_PROMPT_SUBMITTED', 'two'),
    ]);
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

  it('rejects an oversize opaque cursor as a domain error before any write', () => {
    const { history, readers } = harness();
    const reader = new SyntheticHistoryReader();
    readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({
      ranges: [rangeReport('rollout-0', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: 'x'.repeat(4_097),
      complete: false,
    });
    expect(() =>
      history.syncHistoryRanges({ historyStreamId: stream.historyStreamId, reader }))
      .toThrowError(ConversationHistoryReaderReportInvalid);
    const after = history.historyStream(stream.historyStreamId)!;
    expect(after.cursorJson).toBeNull();
    expect(after.state).toBe('ACTIVE');
    expect(history.listHistoryRanges(stream.historyStreamId)).toEqual([]);
  });
});
