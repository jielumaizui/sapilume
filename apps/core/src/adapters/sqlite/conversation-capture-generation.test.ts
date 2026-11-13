import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../composition/database-platform-policy.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { ConnectorInboxDrainer } from '../../gateway/local-agent-gateway/connector-inbox-drainer.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { SyntheticHistoryReader } from '../../test-support/conversation-history-fixture.js';
import { openMigratedFixtureDatabase } from '../../test-support/migrated-database-fixture.js';
import { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import type { SourceConnectorAcceptanceInput } from '../../modules/source-evidence/source-evidence-contract.js';
import {
  SourceEvidenceEventConflict,
  SourceEvidenceSequenceInvalid,
  SourceEvidenceStateCorrupt,
  SourceEvidenceTurnDeleted,
} from '../../modules/source-evidence/source-evidence-values.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { runAllCleanups } from '../../support/resource-cleanup.js';
import { SourceLibraryReadModel } from '../../support/read-models/source-library-read-model.js';
import { SqliteSourceEvidencePortableExportRepository } from './source-evidence-portable-export-repository.js';
import { freezePortableExportOrigins } from '../../composition/portable-export-origins.js';
import { SqlitePortableArchiveOperationRepository } from './portable-archive-operation-repository.js';
import { PortableArchiveExportCoordinator } from '../../composition/portable-archive-export.js';
import { restorePortableArchiveToStaging } from '../../composition/portable-staging-restore.js';
import { baselineReadModelPublication } from '../../composition/read-model-publication.js';
import { MemoryPortableInventoryJournal, MemoryPortableRelationshipIndex } from '../../test-support/portable-archive-test-support.js';
import { ApplicationAdmissionGate } from '../../support/request-quiescence.js';
import { DurableWorkRunner } from '../../support/durable-work/durable-work-runner.js';
import { OwnerWorkRegistry } from '../../support/durable-work/owner-work-registry.js';
import { SqliteDataLifecycleRepository } from './data-lifecycle-repository.js';
import type { SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { SqliteSourceEvidenceRepository } from './source-evidence-repository.js';

const directories: string[] = [];
const databases = new Set<SqliteDatabase>();
afterEach(() =>
  runAllCleanups('conversation capture generation fixture cleanup failed', [
    ...[...databases].map((db) => () => {
      db.close();
      databases.delete(db);
    }),
    ...directories.splice(0).map((path) => () => rmSync(path, { recursive: true, force: true })),
  ]),
);
const identity = { userId: 'user-1', agentRegistrationId: 'agent-1', connectorInstallationId: 'installation-1', nativeSessionId: 'session-A' };
const limits = { maxPendingEvents: 100, maxPendingPayloadBytes: 100_000 };
function event(nativeTurnId: string, kind: SourceConnectorAcceptanceInput['eventKind'] = 'USER_PROMPT_SUBMITTED'): SourceConnectorAcceptanceInput {
  const payload = `synthetic ${nativeTurnId}:${kind}`;
  return {
    ...identity,
    nativeTurnId,
    eventKind: kind,
    origin: 'LIVE',
    bridgeRequestId: nativeTurnId,
    agentSessionGeneration: 1,
    permissionGeneration: 1,
    deletionGenerationObserved: 0,
    stopCycle: kind === 'ASSISTANT_STOP_OBSERVED' ? 1 : null,
    stopHookActive: kind === 'ASSISTANT_STOP_OBSERVED' ? false : null,
    payload,
    payloadSha256: `sha256:${createHash('sha256').update(payload).digest('hex')}`,
    cwdHint: '/synthetic/hint',
    occurredAtMs: 1,
    capturedAtMs: 2,
  };
}
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'sapilume-ds01-generation-'));
  directories.push(dir);
  const path = join(dir, 'synthetic.db');
  const open = () => {
    const db = openDatabase(path, 1_000);
    databases.add(db);
    runMigrations(db, defaultMigrationsDir);
    return db;
  };
  let db = open();
  db.run("INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)");
  db.run("INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)");
  const owners = () => {
    const reads = new ReadModelStore(db);
    const lifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db, reads));
    const source = new SourceEvidence(new SqliteSourceEvidenceRepository(db, reads), lifecycle);
    lifecycle.attachSourceDeletion({ participants: [source], retryPolicy: { maxAttempts: 3, delayMs: () => 1 }, claimLeaseMs: 1_000 });
    const drainer = new ConnectorInboxDrainer({
      sourceEvidence: source,
      dataLifecycle: lifecycle,
      userId: () => identity.userId,
      claimLeaseMs: 30_000,
      agentRuntime: { linkSourceFact: () => false },
      conversationCommitHook: undefined,
    });
    return { source, lifecycle, drainer };
  };
  let current = owners();
  return {
    dir,
    publishSources() {
      const reads = new ReadModelStore(db);
      const library = new SourceLibraryReadModel(db);
      for (let batch = 0; batch < 32; batch++) {
        const claim = reads.claimDue(Date.now(), { sources: 128, workshop: 128, hive: 128, garden: 128 }, 1_000);
        if (claim === null) return;
        expect(claim.receipts.every((receipt) => receipt.space === 'sources')).toBe(true);
        reads.completeBatch(claim, Date.now(), (receipts) => library.applySources(receipts.map((receipt) => receipt.ownerObjectId)));
      }
      throw new Error('synthetic Source projection failed to converge');
    },
    get db() {
      return db;
    },
    get lifecycle() {
      return current.lifecycle;
    },
    get se() {
      return current.source;
    },
    accept: (input: SourceConnectorAcceptanceInput) => current.source.connectorCapture.accept(input, limits),
    drain: (inboxId: string) => current.drainer.drainInboxEvent(inboxId),
    drainClaimed: (input: Parameters<ConnectorInboxDrainer['drainClaimedInboxEvent']>[0]) => current.drainer.drainClaimedInboxEvent(input),
    delete(sourceId: string) {
      const target = current.source.findSourceDeletionTarget(sourceId)!;
      const operation = db.transaction(() => {
        const pending = current.source.markSourceDeletePending(sourceId, target.sourceGeneration);
        return current.lifecycle.beginSourceDeletion(sourceId, pending.sourceGeneration);
      });
      current.lifecycle.driveSourceDeletion(operation.operationId);
      expect(current.source.readSourceRecord(sourceId)?.lifecycleState).toBe('CONTENT_REMOVED');
      return operation;
    },
    restart() {
      db.close();
      databases.delete(db);
      db = open();
      current = owners();
    },
  };
}

describe('DS-01 exact accepted turn and conversation generation', () => {
  it('rolls back the first Source, organization and acceptance if publishing its head fails', () => {
    const f = fixture();
    f.db.exec(
      `CREATE TEMP TRIGGER reject_head_publication BEFORE INSERT ON main.se_conversation_heads
      BEGIN SELECT RAISE(ABORT, 'synthetic head publication failure'); END;`,
    );
    expect(() => f.accept(event('first-publication'))).toThrow('synthetic head publication failure');
    for (const table of ['se_sources', 'se_source_organizations', 'se_conversation_heads', 'se_connector_turns', 'se_connector_inbox'])
      expect(f.db.get(`SELECT count(*) AS n FROM ${table}`)).toEqual({ n: 0 });
    f.db.exec('DROP TRIGGER reject_head_publication');
    const accepted = f.accept(event('first-publication'));
    const sourceId = f.se.connectorCapture.inbox(accepted.inboxId!)!.captureSourceId;
    expect(f.db.get('SELECT generation,active_source_id FROM se_conversation_heads')).toEqual({ generation: 0, active_source_id: sourceId });
    expect(f.drain(accepted.inboxId!)).toBe('committed');
    expect(f.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('keeps accepted event replay ahead of backpressure for a complete USER and ASSISTANT family', () => {
    const f = fixture();
    const user = event('family-replay');
    const assistant = event('family-replay', 'ASSISTANT_STOP_OBSERVED');
    const acceptedUser = f.accept(user);
    const acceptedAssistant = f.accept(assistant);
    const fullLimits = { maxPendingEvents: 0, maxPendingPayloadBytes: 0 };
    for (const [input, accepted] of [
      [user, acceptedUser],
      [assistant, acceptedAssistant],
    ] as const)
      expect(f.se.connectorCapture.accept(input, fullLimits)).toEqual({ ...accepted, outcome: 'NO_CHANGE_IDEMPOTENT' });
    const sourceId = f.se.connectorCapture.inbox(acceptedUser.inboxId!)!.captureSourceId;
    f.delete(sourceId);
    for (const [input, accepted] of [
      [user, acceptedUser],
      [assistant, acceptedAssistant],
    ] as const)
      expect(f.se.connectorCapture.accept(input, fullLimits)).toEqual({ ...accepted, outcome: 'NO_CHANGE_IDEMPOTENT' });
    expect(f.db.get('SELECT count(*) AS n FROM se_connector_turns')).toEqual({ n: 2 });
    expect(f.db.get('SELECT generation, active_source_id FROM se_conversation_heads')).toEqual({ generation: 1, active_source_id: null });
  });

  it('does not turn a missing bound or active Source into a new event or an empty head', () => {
    const f = fixture();
    const input = event('missing-source');
    const accepted = f.accept(input);
    const sourceId = f.se.connectorCapture.inbox(accepted.inboxId!)!.captureSourceId;
    f.db.exec('PRAGMA foreign_keys = OFF');
    f.db.run('DELETE FROM se_sources WHERE source_id = ?', sourceId);
    f.db.exec('PRAGMA foreign_keys = ON');
    expect(() => f.accept(input)).toThrow(SourceEvidenceStateCorrupt);
    expect(() => f.accept(event('new-family'))).toThrow(SourceEvidenceStateCorrupt);
    expect(() => f.se.connectorCapture.conversationScope({ ...identity, nativeTurnId: null })).toThrow(SourceEvidenceStateCorrupt);
    expect(() => f.se.connectorCapture.conversationScope({ ...identity, nativeTurnId: input.nativeTurnId })).toThrow(SourceEvidenceStateCorrupt);
    expect(f.db.get('SELECT count(*) AS n FROM se_connector_turns')).toEqual({ n: 1 });
    expect(f.db.get('SELECT count(*) AS n FROM se_sources')).toEqual({ n: 0 });
    expect(f.db.get('SELECT generation, active_source_id FROM se_conversation_heads')).toEqual({ generation: 0, active_source_id: sourceId });
  });

  it.each(['native_session_id', 'connector_installation_id'] as const)('rejects replay when the fixed Source has a different %s', (column) => {
    const f = fixture();
    const input = event('mismatched-source');
    const accepted = f.accept(input);
    const sourceId = f.se.connectorCapture.inbox(accepted.inboxId!)!.captureSourceId;
    f.db.run(`UPDATE se_sources SET ${column} = ? WHERE source_id = ?`, 'synthetic-other-identity', sourceId);
    expect(() => f.accept(input)).toThrow(SourceEvidenceStateCorrupt);
    expect(f.db.get('SELECT count(*) AS n FROM se_connector_turns')).toEqual({ n: 1 });
    expect(f.db.get('SELECT count(*) AS n FROM se_connector_inbox')).toEqual({ n: 1 });
    expect(f.se.connectorCapture.findEvent(input)?.connectorTurnId).toBe(accepted.connectorTurnId);
  });

  it('retains strict native identity checks when SQLite would coerce a non-string lookup value', () => {
    const f = fixture();
    const session = f.db.get<{ value: string }>('SELECT CAST(? AS TEXT) AS value', 1)!.value;
    const input = { ...event('coerced-session'), nativeSessionId: session };
    const accepted = f.accept(input);
    expect(() => f.accept({ ...input, nativeSessionId: 1 as unknown as string })).toThrow(SourceEvidenceStateCorrupt);
    const freshInput = { ...event('new-family-coerced-session'), nativeSessionId: 1 as unknown as string };
    expect(() => f.accept(freshInput)).toThrow(SourceEvidenceStateCorrupt);
    expect(f.accept(input)).toMatchObject({ outcome: 'NO_CHANGE_IDEMPOTENT', connectorTurnId: accepted.connectorTurnId });
    expect(f.db.get('SELECT count(*) AS n FROM se_connector_turns')).toEqual({ n: 1 });
    expect(f.db.get('SELECT count(*) AS n FROM se_connector_inbox')).toEqual({ n: 1 });
  });

  it('rejects a new family whose active head Source no longer belongs to the trusted user', () => {
    const f = fixture();
    const accepted = f.accept(event('original-user'));
    const sourceId = f.se.connectorCapture.inbox(accepted.inboxId!)!.captureSourceId;
    // Corrupt only the consumed binding; the normal single-user constraint remains in force.
    f.db.exec('PRAGMA foreign_keys = OFF');
    f.db.run("UPDATE se_sources SET user_id='synthetic-other-user' WHERE source_id=?", sourceId);
    f.db.exec('PRAGMA foreign_keys = ON');
    expect(() => f.accept(event('new-family-other-user'))).toThrow(SourceEvidenceStateCorrupt);
    expect(f.db.get('SELECT count(*) AS n FROM se_connector_turns')).toEqual({ n: 1 });
    expect(f.db.get('SELECT count(*) AS n FROM se_connector_inbox')).toEqual({ n: 1 });
    expect(f.db.get('SELECT generation,active_source_id FROM se_conversation_heads')).toEqual({ generation: 0, active_source_id: sourceId });
  });

  it('repairs the original same-session counterexample and preserves the old deleted event after restart', () => {
    const f = fixture();
    const original = f.accept(event('turn-1'));
    expect(f.drain(original.inboxId!)).toBe('committed');
    const oldSourceId = f.se.connectorCapture.inbox(original.inboxId!)!.captureSourceId;
    const oldSource = f.se.readSourceRecord(oldSourceId)!;
    f.delete(oldSourceId);
    f.restart();
    const fresh = f.accept(event('turn-2'));
    expect(f.drain(fresh.inboxId!)).toBe('committed');
    const newSourceId = f.se.connectorCapture.inbox(fresh.inboxId!)!.captureSourceId;
    expect(newSourceId).not.toBe(oldSourceId);
    expect(f.se.readSourceRecord(newSourceId)).toMatchObject({
      conversationCaptureGeneration: 1,
      lifecycleState: 'ACTIVE',
      stableOriginKey: oldSource.stableOriginKey,
    });
    expect(f.se.connectorCapture.conversationScope({ ...identity, nativeTurnId: 'turn-1' })).toEqual({
      sourceId: oldSourceId,
      conversationCaptureGeneration: 0,
      available: false,
    });
    expect(f.accept(event('turn-1'))).toMatchObject({ outcome: 'NO_CHANGE_IDEMPOTENT', connectorTurnId: original.connectorTurnId, inboxId: original.inboxId });
    const {
      userId,
      agentRegistrationId,
      connectorInstallationId,
      nativeSessionId,
      nativeTurnId,
      eventKind,
      payload,
      payloadSha256,
      cwdHint,
      occurredAtMs,
      capturedAtMs,
    } = event('turn-1');
    expect(() =>
      f.se.connectorCapture.capture({
        userId,
        agentRegistrationId,
        connectorInstallationId,
        nativeSessionId,
        nativeTurnId,
        eventKind,
        payload,
        payloadSha256,
        cwdHint,
        occurredAtMs,
        capturedAtMs,
        connectorTurnId: original.connectorTurnId,
        permissionGeneration: 1,
        deletionGenerationObserved: 0,
        receivedAtMs: 3,
      }),
    ).toThrow(SourceEvidenceTurnDeleted);
    const other = f.accept({ ...event('turn-3'), nativeSessionId: 'session-B' });
    expect(f.drain(other.inboxId!)).toBe('committed');
    expect(f.db.get('SELECT count(*) AS n FROM se_sources')).toEqual({ n: 3 });
    expect(f.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('deletes an accepted empty Source without subtracting a visible Source and discards only its old inbox', () => {
    const f = fixture();
    const old = f.accept(event('old-pending'));
    const sourceId = f.se.connectorCapture.inbox(old.inboxId!)!.captureSourceId;
    expect(f.db.get('SELECT count(*) AS n FROM se_source_revisions')).toEqual({ n: 0 });
    f.delete(sourceId);
    f.publishSources();
    expect(f.db.get("SELECT garden_source_count AS n FROM app_projection_watermarks WHERE projection_kind='SOURCES'")).toEqual({ n: 0 });
    const next = f.accept(event('fresh-pending'));
    expect(f.drain(old.inboxId!)).toBe('discarded');
    expect(f.drain(next.inboxId!)).toBe('committed');
    f.publishSources();
    expect(f.se.connectorCapture.inbox(old.inboxId!)).toMatchObject({ captureSourceId: sourceId, status: 'discarded', payload: null });
    expect(f.db.get("SELECT garden_source_count AS n FROM app_projection_watermarks WHERE projection_kind='SOURCES'")).toEqual({ n: 1 });
    expect(() => f.accept(event('old-pending', 'ASSISTANT_STOP_OBSERVED'))).toThrow(SourceEvidenceTurnDeleted);
    expect(f.db.get('SELECT count(*) AS n FROM se_connector_turns')).toEqual({ n: 2 });
  });

  it('keeps purged identities immutable and does not recreate their payload or receipt', () => {
    const f = fixture();
    const input = event('purged');
    const accepted = f.accept(input);
    expect(f.drain(accepted.inboxId!)).toBe('committed');
    const sourceId = f.se.connectorCapture.inbox(accepted.inboxId!)!.captureSourceId;
    expect(f.se.connectorCapture.purgeTerminal(Date.now() + 1, 10)).toBe(1);
    f.delete(sourceId);
    f.restart();
    expect(f.accept(input)).toMatchObject({ outcome: 'NO_CHANGE_IDEMPOTENT', inboxId: null, connectorTurnId: accepted.connectorTurnId });
    expect(f.db.get('SELECT count(*) AS n FROM se_connector_inbox')).toEqual({ n: 0 });
    const payload = 'different accepted content';
    expect(() => f.accept({ ...input, payload, payloadSha256: `sha256:${createHash('sha256').update(payload).digest('hex')}` })).toThrow(
      SourceEvidenceEventConflict,
    );
  });

  it('allows no-Source generation-zero Context lookup and advances the nullable head after deletion', () => {
    const f = fixture();
    expect(f.se.connectorCapture.conversationScope({ ...identity, nativeTurnId: 'context-only' })).toEqual({
      sourceId: null,
      conversationCaptureGeneration: 0,
      available: true,
    });
    expect(f.db.get('SELECT count(*) AS n FROM se_conversation_heads')).toEqual({ n: 0 });
    const accepted = f.accept(event('first-capture'));
    const sourceId = f.se.connectorCapture.inbox(accepted.inboxId!)!.captureSourceId;
    expect(f.se.connectorCapture.conversationScope({ ...identity, nativeTurnId: 'context-only' })).toEqual({
      sourceId,
      conversationCaptureGeneration: 0,
      available: true,
    });
    f.delete(sourceId);
    expect(f.se.connectorCapture.conversationScope({ ...identity, nativeTurnId: 'context-only' })).toEqual({
      sourceId: null,
      conversationCaptureGeneration: 1,
      available: true,
    });
  });

  it('rolls back a failed first acceptance and rejects a live assistant with no USER family', () => {
    const f = fixture();
    expect(() => f.accept({ ...event('bad-history'), origin: 'HISTORY_BACKFILL', historyRangeId: 'missing-real-range' })).toThrow(SourceEvidenceStateCorrupt);
    expect(() => f.accept(event('orphan', 'ASSISTANT_STOP_OBSERVED'))).toThrow(SourceEvidenceSequenceInvalid);
    for (const table of ['se_sources', 'se_source_organizations', 'se_conversation_heads', 'se_connector_turns', 'se_connector_inbox'])
      expect(f.db.get(`SELECT count(*) AS n FROM ${table}`)).toEqual({ n: 0 });
  });

  it('rejects user and native identity substitution before first capture and replay', () => {
    const f = fixture();
    const input = event('identity');
    const accepted = f.accept(input);
    expect(() => f.accept({ ...input, userId: 'another-user' })).toThrow(SourceEvidenceStateCorrupt);
    const capture = () =>
      f.se.connectorCapture.capture({
        connectorTurnId: accepted.connectorTurnId,
        userId: input.userId,
        agentRegistrationId: input.agentRegistrationId,
        connectorInstallationId: input.connectorInstallationId,
        nativeSessionId: 'substituted-session',
        nativeTurnId: input.nativeTurnId,
        eventKind: input.eventKind,
        payload: input.payload,
        payloadSha256: input.payloadSha256,
        cwdHint: null,
        occurredAtMs: null,
        capturedAtMs: 1,
        receivedAtMs: 2,
        permissionGeneration: 1,
        deletionGenerationObserved: 0,
      });
    expect(capture).toThrow(SourceEvidenceEventConflict);
    expect(f.drain(accepted.inboxId!)).toBe('committed');
    expect(capture).toThrow(SourceEvidenceEventConflict);
  });

  it('rejects exhausted generation before modifying head, Source or deletion work', () => {
    const f = fixture();
    f.db.run(
      `INSERT INTO se_conversation_heads VALUES (?, ?, ?, ?, ?, NULL)`,
      identity.userId,
      identity.agentRegistrationId,
      identity.connectorInstallationId,
      identity.nativeSessionId,
      Number.MAX_SAFE_INTEGER,
    );
    const accepted = f.accept(event('last-generation'));
    const sourceId = f.se.connectorCapture.inbox(accepted.inboxId!)!.captureSourceId;
    expect(() => f.delete(sourceId)).toThrow(SourceEvidenceStateCorrupt);
    expect(f.se.readSourceRecord(sourceId)).toMatchObject({
      lifecycleState: 'ACTIVE',
      sourceGeneration: 1,
      conversationCaptureGeneration: Number.MAX_SAFE_INTEGER,
    });
    expect(f.db.get('SELECT generation, active_source_id FROM se_conversation_heads')).toEqual({
      generation: Number.MAX_SAFE_INTEGER,
      active_source_id: sourceId,
    });
    expect(f.db.get('SELECT count(*) AS n FROM dl_deletion_tombstones')).toEqual({ n: 0 });
  });
});

const attachedHistory = new WeakSet<SourceEvidence>();
function historyRange(f: ReturnType<typeof fixture>, surfaceId: string, rangeKey: string) {
  if (!attachedHistory.has(f.se)) {
    const reader = new SyntheticHistoryReader();
    const grant = f.lifecycle.grantUse({
      useKind: 'CONVERSATION_HISTORY_READ',
      userId: identity.userId,
      scope: exactDataUseScope({ agent: identity.agentRegistrationId }),
    });
    f.se.conversationHistory.attach({
      readerFor: (id, version) => (id === reader.readerId && version === reader.readerVersion ? reader : null),
      historyReadGrant: () => ({ permissionId: grant.permissionId, generation: grant.generation }),
      eligibility: {
        check: ({ userId, permissionId }) => {
          const current = f.lifecycle.dataUseGrant(permissionId);
          return { granted: current?.userId === userId && current.state === 'granted', generation: current?.generation ?? null };
        },
      },
      drain: (input) => f.drainClaimed(input),
      inboxLimits: limits,
      retryPolicy: { maxAttempts: 3, delayMs: () => 1 },
      claimLeaseMs: 30_000,
      previewTtlMs: 60_000,
      importDeadlineMs: 60_000,
    });
    attachedHistory.add(f.se);
  }
  const stream = f.se.conversationHistory.registerHistoryStream({ ...identity, surfaceId, readerId: 'synthetic-history-reader', readerVersion: 1 });
  const rangeId = randomUUID();
  new SqliteSourceEvidenceRepository(f.db, new ReadModelStore(f.db)).insertHistoryRange({
    historyRangeId: rangeId,
    historyStreamId: stream.historyStreamId,
    nativeRangeKey: rangeKey,
    rangeSeq: rangeKey === 'second' ? 2 : 1,
    fidelity: 'ORIGINAL_COMPLETE',
    missingReason: null,
    compressionSource: null,
    estimatedLossNote: null,
    plannedEventCount: 1,
    contentSha256: 'a'.repeat(64),
    contentByteLength: 1,
    importedEventCount: 0,
    importState: 'PENDING',
    importOperationId: null,
    lastObservedGeneration: 1,
    createdAtMs: 1,
    updatedAtMs: 1,
  });
  f.se.conversationHistory.requestHistoryImport({ userId: identity.userId, historyStreamId: stream.historyStreamId, historyRangeIds: [rangeId] });
  return rangeId;
}
function descriptors(f: ReturnType<typeof fixture>) {
  const sources = [...new SqliteSourceEvidencePortableExportRepository(f.db).originFacts()];
  return [
    ...freezePortableExportOrigins({
      originAliasKey: Buffer.alloc(32, 7),
      facts: [
        { ownerId: 'user-control', kind: 'USER', key: '0-user', userId: 'user-1' },
        { ownerId: 'user-control', kind: 'AGENT_REGISTRATION', key: '1-agent', agentRegistrationId: 'agent-1', agentType: 'codex' },
        ...sources.map((source) => ({ ownerId: 'source-evidence' as const, kind: 'SOURCE' as const, key: source.sourceId, source })),
      ],
    }).descriptors(),
  ];
}

describe('DS-01 accepted metadata portable provenance', () => {
  it.each(['exact-plus-unrelated', 'two-exact', 'two-ranges-one-exact', 'fallback-one', 'fallback-none', 'fallback-many'] as const)(
    'resolves the actual retained history reader: %s',
    (scenario) => {
      const f = fixture();
      const exact = scenario.startsWith('exact') || scenario.startsWith('two-');
      const rangeA = scenario === 'fallback-none' ? undefined : historyRange(f, 'surface-a', 'first');
      const rangeB = ['exact-plus-unrelated', 'two-exact', 'fallback-many'].includes(scenario) ? historyRange(f, 'surface-b', 'first') : undefined;
      f.accept({ ...event('history-a', 'ASSISTANT_STOP_OBSERVED'), origin: 'HISTORY_BACKFILL', ...(exact ? { historyRangeId: rangeA! } : {}) });
      if (scenario === 'two-exact') f.accept({ ...event('history-b'), origin: 'HISTORY_BACKFILL', historyRangeId: rangeB! });
      if (scenario === 'two-ranges-one-exact')
        f.accept({ ...event('history-b'), origin: 'HISTORY_BACKFILL', historyRangeId: historyRange(f, 'surface-a', 'second') });
      if (scenario === 'two-exact') {
        expect(() => descriptors(f)).toThrow(SourceEvidenceStateCorrupt);
        return;
      }
      const hasReader = !['fallback-none', 'fallback-many'].includes(scenario);
      expect(descriptors(f)).toEqual([
        expect.objectContaining({
          fidelity: 'ACCEPTED_METADATA_ONLY',
          captureOrigin: 'HISTORY_BACKFILL',
          surface: hasReader ? 'surface-a' : null,
          readerVersion: hasReader ? 1 : null,
        }),
      ]);
      expect(f.db.get('SELECT count(*) AS n FROM se_source_revisions')).toEqual({ n: 0 });
    },
  );

  it('preserves HISTORY assistant-only and late USER binding across live observation and deletion', () => {
    const f = fixture();
    const history = f.accept({ ...event('assistant-first', 'ASSISTANT_STOP_OBSERVED'), origin: 'HISTORY_BACKFILL' });
    const sourceId = f.se.connectorCapture.inbox(history.inboxId!)!.captureSourceId;
    const user = f.accept(event('assistant-first'));
    expect(f.se.connectorCapture.inbox(user.inboxId!)!.captureSourceId).toBe(sourceId);
    expect(descriptors(f)).toEqual([expect.objectContaining({ fidelity: 'ACCEPTED_METADATA_ONLY', captureOrigin: 'MIXED' })]);
    f.delete(sourceId);
    expect(f.drain(history.inboxId!)).toBe('discarded');
    expect(f.drain(user.inboxId!)).toBe('discarded');
    const fresh = f.accept(event('next-generation'));
    const facts = [...new SqliteSourceEvidencePortableExportRepository(f.db).originFacts()];
    expect(facts.find((fact) => fact.sourceId === sourceId)).toMatchObject({ revisionCount: 0, acceptedLiveTurnCount: 1, acceptedHistoryTurnCount: 1 });
    expect(facts.find((fact) => fact.sourceId === f.se.connectorCapture.inbox(fresh.inboxId!)!.captureSourceId)).toMatchObject({
      revisionCount: 0,
      acceptedLiveTurnCount: 1,
      acceptedHistoryTurnCount: 0,
    });
  });

  it('encrypts, restores and reexports two empty generations with one alias and their exact deletion facts', async () => {
    const f = fixture();
    const original = f.accept(event('old-empty'));
    const oldId = f.se.connectorCapture.inbox(original.inboxId!)!.captureSourceId;
    f.delete(oldId);
    expect(f.drain(original.inboxId!)).toBe('discarded');
    expect(f.se.connectorCapture.purgeTerminal(Date.now() + 1, 10)).toBe(1);
    const next = f.accept(event('new-empty'));
    const newId = f.se.connectorCapture.inbox(next.inboxId!)!.captureSourceId;
    expect(descriptors(f)).toHaveLength(1);
    async function exportArchive(database: SqliteDatabase, dir: string) {
      const gate = new ApplicationAdmissionGate();
      const work = new DurableWorkRunner({
        registry: new OwnerWorkRegistry(),
        admissionGate: gate,
        lanes: { CAPTURE: { claimLimit: 1, concurrency: 1 }, MODEL: { claimLimit: 1, concurrency: 1 }, MAINTENANCE: { claimLimit: 1, concurrency: 1 } },
        onUnexpectedFailure: (error) => {
          throw error;
        },
      });
      const owner = new PortableArchiveExportCoordinator({
        liveDatabase: database,
        operationStore: new SqlitePortableArchiveOperationRepository(database),
        admissionGate: gate,
        durableWorkRunner: work,
        dataDir: dir,
        sqliteBusyTimeoutMs: 1_000,
        nowMs: Date.now,
      });
      try {
        const preview = await owner.createPreview({ operationId: randomUUID(), userId: identity.userId, nowMs: Date.now(), expiresAtMs: Date.now() + 60_000 });
        const destinationDir = mkdtempSync(join(tmpdir(), 'sapilume-ds01-export-'));
        directories.push(destinationDir);
        const destinationPath = join(destinationDir, `${randomUUID()}.sappa`);
        await owner.export({ operationId: preview.operationId, passphrase: 'synthetic DS portable passphrase', destinationPath, nowMs: Date.now() });
        return readFileSync(destinationPath);
      } finally {
        await owner.stop();
      }
    }
    let archive = await exportArchive(f.db, f.dir);
    for (let round = 0; round < 2; round++) {
      const dir = mkdtempSync(join(tmpdir(), 'sapilume-ds01-portable-'));
      directories.push(dir);
      const db = openMigratedFixtureDatabase(join(dir, 'synthetic.db'), 1_000, openDatabase);
      databases.add(db);
      const result = await restorePortableArchiveToStaging({
        database: db,
        readModelPublication: baselineReadModelPublication,
        chunks: [archive],
        passphrase: 'synthetic DS portable passphrase',
        inventory: new MemoryPortableInventoryJournal(),
        relationships: new MemoryPortableRelationshipIndex(),
        restoredAtMs: Date.now(),
        targetRestoreEpoch: 0,
        installation: {
          installationId: 'synthetic-installation',
          controlCenterPort: 43119,
          dataGenerationId: 'synthetic-generation',
          activePairBindingId: 'synthetic-binding',
        },
      });
      expect(result.checks.portableRoundTripCheck).toBe('PASSED');
      const rows = db.all<{ source_id: string; stable_origin_key: Buffer; portable_origin_id: string }>('SELECT * FROM se_sources ORDER BY source_id');
      expect(rows.map((row) => row.source_id).sort()).toEqual([oldId, newId].sort());
      expect(rows[0]!.stable_origin_key.equals(rows[1]!.stable_origin_key)).toBe(false);
      expect(rows[0]!.portable_origin_id).toBe(rows[1]!.portable_origin_id);
      expect(db.all('SELECT origin_agent_id, connector_installation_id, native_session_id, conversation_capture_generation FROM se_sources')).toEqual([
        { origin_agent_id: null, connector_installation_id: null, native_session_id: null, conversation_capture_generation: 0 },
        { origin_agent_id: null, connector_installation_id: null, native_session_id: null, conversation_capture_generation: 0 },
      ]);
      expect(db.get('SELECT source_id FROM dl_deletion_tombstones')).toEqual({ source_id: oldId });
      expect(db.get('SELECT fidelity FROM se_portable_origins')).toEqual({ fidelity: 'ACCEPTED_METADATA_ONLY' });
      expect(db.get('SELECT count(*) AS n FROM se_source_organizations')).toEqual({ n: 2 });
      for (const table of ['se_connector_turns', 'se_conversation_heads', 'se_source_revisions', 'se_content_objects', 'se_evidence'])
        expect(db.get(`SELECT count(*) AS n FROM ${table}`)).toEqual({ n: 0 });
      expect(db.get("SELECT garden_source_count AS n FROM app_projection_watermarks WHERE projection_kind='SOURCES'")).toEqual({ n: 0 });
      if (round === 0) archive = await exportArchive(db, dir);
      else {
        db.run(
          `INSERT INTO se_source_revisions (source_revision_id, source_id, parent_source_revision_id, revision_seq, revision_kind, completeness,
          content_id, cwd_hint, native_turn_id, permission_generation_observed, deletion_generation_observed,
          occurred_at_ms, captured_at_ms, committed_at_ms, origin, portable_origin_id)
          VALUES ('forbidden-revision', ?, NULL, 1, 'USER_PROMPT_SUBMITTED', 'COMPLETE', NULL, NULL, NULL, 0, 0, NULL, NULL, 1, 'PORTABLE_RESTORE',
            (SELECT portable_origin_id FROM se_sources WHERE source_id = ?))`,
          newId,
          newId,
        );
        await expect(exportArchive(db, dir)).rejects.toThrow();
      }
    }
  });
});
