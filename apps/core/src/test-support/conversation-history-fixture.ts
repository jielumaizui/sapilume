import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { SqliteDataLifecycleRepository } from '../adapters/sqlite/data-lifecycle-repository.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { SqliteSourceEvidenceRepository } from '../adapters/sqlite/source-evidence-repository.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { ConnectorInboxDrainer } from '../gateway/local-agent-gateway/connector-inbox-drainer.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import {
  historyEventContentCut,
  type ConversationHistoryEvent,
  type ConversationHistoryRangeReport,
  type ConversationHistoryReader,
} from '../modules/source-evidence/source-conversation-history-contract.js';
import type { SourceConversationHistory } from '../modules/source-evidence/source-conversation-history.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { ReadModelStore } from '../support/read-models/read-model-store.js';
import { runAllCleanups } from '../support/resource-cleanup.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];
const readerRegistries = new WeakMap<SourceConversationHistory, Map<string, ConversationHistoryReader>>();

export function sha256(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

interface SyntheticPage {
  readonly ranges: readonly ConversationHistoryRangeReport[];
  readonly nextCursor: string | null;
  readonly complete: boolean;
}

/** Synthetic transcript fixture: queued discovery pages and per-range lazy events. */
export class SyntheticHistoryReader implements ConversationHistoryReader {
  readonly readerId = 'synthetic-history-reader';
  readonly readerVersion = 1;
  readonly describeCalls: Array<{ nativeSessionId: string; cursor: string | null }> = [];
  readonly readCalls: Array<{ nativeSessionId: string; nativeRangeKey: string }> = [];
  private pages: SyntheticPage[] = [];
  private readonly events = new Map<string, readonly ConversationHistoryEvent[]>();
  onReadEvent: ((rangeKey: string, index: number) => void) | null = null;
  describeOverride: ConversationHistoryReader['describeRanges'] | null = null;
  readOverride: ConversationHistoryReader['readRangeEvents'] | null = null;

  pushPage(page: SyntheticPage): void {
    this.pages.push(page);
  }

  setEvents(nativeRangeKey: string, events: readonly ConversationHistoryEvent[]): void {
    this.events.set(nativeRangeKey, events);
  }

  async describeRanges(input: Parameters<ConversationHistoryReader['describeRanges']>[0]) {
    if (this.describeOverride !== null) return this.describeOverride(input);
    this.describeCalls.push({ nativeSessionId: input.nativeSessionId, cursor: input.cursor });
    const page = this.pages.shift();
    if (page === undefined) return { ranges: [], nextCursor: input.cursor, complete: true };
    return {
      ranges: page.ranges.map((range) => {
        const rangeEvents = this.events.get(range.nativeRangeKey);
        return rangeEvents === undefined || range.fidelity === 'UNAVAILABLE' ? range : { ...range, ...historyEventContentCut(rangeEvents) };
      }),
      nextCursor: page.nextCursor,
      complete: page.complete,
    };
  }

  async readRangeEvents(input: Parameters<ConversationHistoryReader['readRangeEvents']>[0]) {
    if (this.readOverride !== null) return this.readOverride(input);
    this.readCalls.push({
      nativeSessionId: input.nativeSessionId,
      nativeRangeKey: input.nativeRangeKey,
    });
    const events = this.events.get(input.nativeRangeKey) ?? [];
    const index = input.cursor === null ? 0 : Number(input.cursor);
    const event = events[index];
    if (event === undefined) return { events: [], nextCursor: null, complete: true };
    this.onReadEvent?.(input.nativeRangeKey, index);
    const complete = index + 1 >= events.length;
    return { events: [event], nextCursor: complete ? null : String(index + 1), complete };
  }
}

export function rangeReport(
  nativeRangeKey: string,
  fidelity: ConversationHistoryRangeReport['fidelity'],
  plannedEventCount: number,
  extra: Partial<ConversationHistoryRangeReport> = {},
): ConversationHistoryRangeReport {
  const contentCut = fidelity === 'UNAVAILABLE' ? { contentSha256: null, contentByteLength: 0 } : historyEventContentCut([]);
  return {
    nativeRangeKey,
    fidelity,
    missingReason: fidelity === 'UNAVAILABLE' || fidelity === 'ORIGINAL_PARTIAL' ? 'native log segment rotated away' : null,
    compressionSource: fidelity === 'COMPRESSED' ? 'native compaction marker' : null,
    estimatedLossNote: fidelity === 'COMPRESSED' ? 'tool outputs folded into the summary' : null,
    plannedEventCount,
    ...contentCut,
    ...extra,
  };
}

export function historyEvent(nativeTurnId: string, eventKind: ConversationHistoryEvent['eventKind'], payload: string): ConversationHistoryEvent {
  return {
    nativeTurnId,
    eventKind,
    payload,
    occurredAtMs: 1,
    stopCycle: eventKind === 'ASSISTANT_STOP_OBSERVED' ? 1 : null,
  };
}

export function conversationHistoryHarness(options: { importDeadlineMs?: number; readerCancellationSettlementMs?: number } = {}) {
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
  const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(database, readModelStore));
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
    agentRuntime: { linkSourceFact: () => false },
    conversationCommitHook: undefined,
  });
  const readers = new Map<string, ConversationHistoryReader>();
  readerRegistries.set(sourceEvidence.conversationHistory, readers);
  const historyGrant = dataLifecycle.grantUse({
    useKind: 'CONVERSATION_HISTORY_READ',
    userId: 'user-1',
    scope: exactDataUseScope({ agent: 'agent-1' }),
  });
  sourceEvidence.conversationHistory.attach({
    readerCancellationSettlementMs: options.readerCancellationSettlementMs,
    readerFor: (readerId, readerVersion) => readers.get(`${readerId}@${readerVersion}`) ?? null,
    historyReadGrant: ({ userId, agentRegistrationId }) => {
      const eligibility = dataLifecycle.checkEligibility({
        useKind: 'CONVERSATION_HISTORY_READ',
        userId,
        scope: exactDataUseScope({ agent: agentRegistrationId }),
      });
      if (eligibility.matchedGrants.length !== 1) return null;
      const grant = eligibility.matchedGrants[0]!;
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
    importDeadlineMs: options.importDeadlineMs ?? 60_000,
    inboxLimits: { maxPendingEvents: 100, maxPendingPayloadBytes: 1_000_000 },
  });
  return {
    database,
    repository,
    sourceEvidence,
    dataLifecycle,
    barriers,
    readers,
    historyGrant,
    drainer,
    history: sourceEvidence.conversationHistory,
  };
}

afterEach(() => {
  runAllCleanups('conversation history fixture cleanup failed', [
    ...databases
      .splice(0)
      .reverse()
      .map((database) => () => database.close()),
    ...directories
      .splice(0)
      .reverse()
      .map((directory) => () => rmSync(directory, { recursive: true, force: true })),
  ]);
});

export async function driveHistoryImport(history: SourceConversationHistory): Promise<void> {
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

export function registerSyntheticStream(history: SourceConversationHistory, reader: SyntheticHistoryReader, nativeSessionId = 'session-1') {
  readerRegistries.get(history)?.set(`${reader.readerId}@${reader.readerVersion}`, reader);
  return history.registerHistoryStream({
    userId: 'user-1',
    agentRegistrationId: 'agent-1',
    connectorInstallationId: 'installation-1',
    surfaceId: 'tui',
    nativeSessionId,
    readerId: reader.readerId,
    readerVersion: reader.readerVersion,
  });
}

export function acceptLiveTurn(
  sourceEvidence: SourceEvidence,
  drainer: ConnectorInboxDrainer,
  input: {
    nativeTurnId: string;
    eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
    payload: string;
  },
) {
  const accepted = sourceEvidence.connectorCapture.accept(
    {
      userId: 'user-1',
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
    },
    { maxPendingEvents: 100, maxPendingPayloadBytes: 1_000_000 },
  );
  if (accepted.inboxId === null) throw new Error('live acceptance without inbox');
  return { accepted, drained: drainer.drainInboxEvent(accepted.inboxId) };
}

export function revisionFacts(database: SqliteDatabase) {
  return database.all<{
    revision_kind: string;
    origin: string;
    native_turn_id: string | null;
  }>(`SELECT revision_kind, origin, native_turn_id FROM se_source_revisions ORDER BY revision_seq`);
}
