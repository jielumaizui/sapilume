import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../composition/database-platform-policy.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { createSourceEvidencePersistenceComposition } from '../../composition/source-evidence-persistence-composition.js';
import { distillationSubjectKey } from '../../modules/cognition/cognition-contract.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import type { SourceConnectorAcceptanceInput } from '../../modules/source-evidence/source-evidence-contract.js';
import { stableOriginKey } from '../../modules/source-evidence/source-evidence-values.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { runAllCleanups } from '../../support/resource-cleanup.js';
import { SqliteCognitionRepository } from './cognition-repository.js';
import type { SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';

const directories: string[] = [];
const databases = new Set<SqliteDatabase>();
const currentMigrationsAfterConversationOrder = [
  33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71,
  72, 73, 74, 75,
];
afterEach(() =>
  runAllCleanups('conversation order fixture cleanup failed', [
    ...[...databases].map((database) => () => {
      database.close();
      databases.delete(database);
    }),
    ...directories.splice(0).map((directory) => () => rmSync(directory, { recursive: true, force: true })),
  ]),
);

function directory(): string {
  const value = mkdtempSync(join(tmpdir(), 'sapilume-conversation-order-'));
  directories.push(value);
  return value;
}

function open(path: string): SqliteDatabase {
  const database = openDatabase(path, 1_000);
  databases.add(database);
  return database;
}

function legacyDatabase(): SqliteDatabase {
  const legacyMigrations = directory();
  for (const name of readdirSync(defaultMigrationsDir).filter((name) => name.endsWith('.sql') && name.slice(0, 4) <= '0032')) {
    copyFileSync(join(defaultMigrationsDir, name), join(legacyMigrations, name));
  }
  const database = open(join(directory(), 'sapilume.db'));
  expect(runMigrations(database, legacyMigrations)).toHaveLength(32);
  seedIdentity(database);
  return database;
}

function seedIdentity(database: SqliteDatabase): void {
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
}

function owner(database: SqliteDatabase) {
  const { repository } = createSourceEvidencePersistenceComposition(database, new ReadModelStore(database), process.platform);
  return { repository, evidence: new SourceEvidence(repository, { deletionBarrierFor: () => null }) };
}

function event(kind: SourceConnectorAcceptanceInput['eventKind'], nativeTurnId = 'turn-1'): SourceConnectorAcceptanceInput {
  const payload = `${nativeTurnId}:${kind}`;
  return {
    userId: 'user-1',
    agentRegistrationId: 'agent-1',
    connectorInstallationId: 'installation-1',
    nativeSessionId: 'session-1',
    nativeTurnId,
    eventKind: kind,
    origin: 'LIVE',
    bridgeRequestId: `${nativeTurnId}-${kind}`,
    agentSessionGeneration: 1,
    permissionGeneration: 1,
    deletionGenerationObserved: 0,
    stopCycle: kind === 'ASSISTANT_STOP_OBSERVED' ? 1 : null,
    stopHookActive: kind === 'ASSISTANT_STOP_OBSERVED' ? false : null,
    payloadSha256: `sha256:${createHash('sha256').update(payload).digest('hex')}`,
    payload,
    cwdHint: null,
    occurredAtMs: 1,
    capturedAtMs: 1,
  };
}

describe('durable conversation acceptance order migration', () => {
  it.each([false, true])('preserves sparse known numbers and the purged highwater (all inbox purged: %s)', (purgeAll) => {
    const database = legacyDatabase();
    // Historical schema fixtures must use their original columns, not today's Source insert contract.
    const source = { sourceId: 'historical-source' };
    database.run(
      `INSERT INTO se_sources (source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
      connector_installation_id, native_session_id, source_generation, lifecycle_state, created_at_ms)
      VALUES (?, 'user-1', 'AGENT_CONVERSATION', ?, 'agent-1', 'installation-1', 'session-1', 1, 'ACTIVE', 1)`,
      source.sourceId,
      stableOriginKey('AGENT_CONVERSATION', ['agent-1', 'installation-1', 'session-1']),
    );
    database.run(`INSERT INTO se_source_organizations VALUES (?, NULL, NULL, NULL, 1, 1)`, source.sourceId);
    const retained: Array<{ seq: number; revisionId: string; spanId: string; payload: string }> = [];
    database.transaction(() => {
      for (const seq of [7, 99, 1000]) {
        const payload = `legacy content ${seq}`;
        const bytes = Buffer.from(payload, 'utf8');
        const digest = createHash('sha256').update(bytes).digest('hex');
        const revision = { sourceRevisionId: `legacy-revision-${seq}` };
        const evidenceId = `legacy-evidence-${seq}`;
        const contentId = `legacy-content-${seq}`;
        const span = { evidenceSpanId: `legacy-span-${seq}` };
        database.run(
          `INSERT INTO se_content_objects (content_id, sha256, byte_length, payload, created_at_ms, removed_at_ms)
          VALUES (?, ?, ?, ?, 1, NULL)`,
          contentId,
          digest,
          bytes.length,
          bytes,
        );
        database.run(
          `INSERT INTO se_source_revisions (source_revision_id, source_id, parent_source_revision_id, revision_seq, revision_kind, completeness,
          content_id, native_turn_id, permission_generation_observed, deletion_generation_observed, occurred_at_ms, captured_at_ms, committed_at_ms, origin)
          VALUES (?, ?, ?, ?, 'USER_PROMPT_SUBMITTED', 'COMPLETE', ?, ?, 1, 0, 1, 1, 1, 'LIVE')`,
          revision.sourceRevisionId,
          source.sourceId,
          retained.at(-1)?.revisionId ?? null,
          retained.length + 1,
          contentId,
          `native-${seq}`,
        );
        database.run(
          `INSERT INTO se_evidence (evidence_id, source_revision_id, role, fragment_ordinal, agent_registration_id, created_at_ms)
          VALUES (?, ?, 'USER', 0, 'agent-1', 1)`,
          evidenceId,
          revision.sourceRevisionId,
        );
        database.run(
          `INSERT INTO se_evidence_spans (evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte, quote_sha256, line_start, line_end, created_at_ms)
          VALUES (?, ?, 0, ?, ?, 1, 1, 1)`,
          span.evidenceSpanId,
          evidenceId,
          bytes.length,
          digest,
        );
        retained.push({ seq, revisionId: revision.sourceRevisionId, spanId: span.evidenceSpanId, payload });
        database.run(
          `INSERT INTO se_connector_turns (
          connector_turn_id, agent_registration_id, connector_installation_id, native_session_id, native_turn_id, event_kind,
          agent_session_generation_observed, permission_generation_observed, deletion_generation_observed,
          payload_sha256, captured_at_ms, accepted_at_ms
        ) VALUES (?, 'agent-1', 'installation-1', 'session-1', ?, 'USER_PROMPT_SUBMITTED', 1, 1, 0, ?, 1, 1)`,
          `legacy-${seq}`,
          `native-${seq}`,
          digest,
        );
        database.run(
          'UPDATE se_connector_turns SET source_revision_id = ?, committed_at_ms = 1 WHERE connector_turn_id = ?',
          revision.sourceRevisionId,
          `legacy-${seq}`,
        );
        database.run(
          `INSERT INTO se_connector_inbox (
          acceptance_seq, inbox_id, connector_turn_id, bridge_request_id, payload_sha256,
          status, due_at_ms, received_at_ms, processed_at_ms
        ) VALUES (?, ?, ?, ?, ?, 'committed', 1, 1, 1)`,
          seq,
          `inbox-${seq}`,
          `legacy-${seq}`,
          `request-${seq}`,
          digest,
        );
      }
      database.run('DELETE FROM se_connector_inbox WHERE acceptance_seq > 7');
      if (purgeAll) database.run('DELETE FROM se_connector_inbox');
    });
    expect(database.get<{ seq: number }>(`SELECT seq FROM sqlite_sequence WHERE name = 'se_connector_inbox'`)?.seq).toBe(1000);
    const cognition = new SqliteCognitionRepository(database, new ReadModelStore(database));
    const subjectKey = distillationSubjectKey({
      kind: 'CONVERSATION_STREAM',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
    });
    cognition.ensureDistillationState({
      subjectKey,
      subjectKind: 'CONVERSATION_STREAM',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      sourceRevisionId: null,
      processorVersion: 'legacy-fixture',
      nowMs: 1,
    });
    cognition.updateDistillationState(
      subjectKey,
      {
        contiguousCoveredThroughSeq: 7,
        partialCoveredThroughOrdinal: 2,
        openTailRevisionId: retained[1]!.revisionId,
        lastCoveredTurnSourceId: source.sourceId,
      },
      2,
    );
    cognition.createConversationEpisode({ episodeId: 'legacy-episode', subjectKey, startSeq: 7, processorVersion: 'legacy-fixture', createdAtMs: 2 });
    const legacyState = database.all('SELECT * FROM cg_distillation_states');
    const legacyEpisodes = database.all('SELECT * FROM cg_conversation_episodes');
    expect(runMigrations(database, defaultMigrationsDir)).toEqual(currentMigrationsAfterConversationOrder);
    expect(database.all('SELECT * FROM cg_distillation_states')).toEqual(legacyState);
    expect(database.all('SELECT * FROM cg_conversation_episodes')).toEqual(legacyEpisodes);
    expect(cognition.coverageScanProgress(subjectKey)).toEqual({ scanThroughSeq: 7, partialThroughOrdinal: 2 });
    const { repository, evidence } = owner(database);
    expect(repository.findConnectorTurn('legacy-7')?.acceptanceSeq).toBe(purgeAll ? null : 7);
    expect(repository.findConnectorTurn('legacy-99')?.acceptanceSeq).toBeNull();
    expect(repository.findConnectorTurn('legacy-1000')?.acceptanceSeq).toBeNull();
    for (const item of retained) {
      expect(repository.findConnectorTurn(`legacy-${item.seq}`)?.sourceRevisionId).toBe(item.revisionId);
      expect(evidence.read({ mode: 'EXACT_SPANS', purpose: 'EXPLICIT_COMMAND', evidenceSpanIds: [item.spanId] }).spans).toMatchObject([
        { evidenceSpanId: item.spanId, sourceRevisionId: item.revisionId, quote: item.payload },
      ]);
      expect(evidence.distillationSubjectForRevision(item.revisionId)?.acceptanceSeq ?? null).toBe(!purgeAll && item.seq === 7 ? 7 : null);
    }
    expect(
      evidence.readConversationStreamWindow({
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        nativeSessionId: 'session-1',
        afterAcceptanceSeq: 100_000,
        limit: 10,
      }),
    ).toMatchObject({ orderGap: { code: 'ACCEPTANCE_ORDER_UNKNOWN', sourceId: source.sourceId }, turns: [], pageComplete: false, latestRevision: null });
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM se_connector_turns')?.count).toBe(3);
    const accepted = evidence.connectorCapture.accept(event('USER_PROMPT_SUBMITTED', 'new-turn'), { maxPendingEvents: 10, maxPendingPayloadBytes: 10_000 });
    expect(repository.findConnectorTurn(accepted.connectorTurnId)?.acceptanceSeq).toBe(1001);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(database.get(`SELECT seq FROM sqlite_sequence WHERE name = 'se_connector_inbox'`)).toBeUndefined();
  });

  it.each([0, Number.MAX_SAFE_INTEGER])('retains an empty legacy allocator boundary without partial acceptance (%s)', (highwater) => {
    const database = legacyDatabase();
    if (highwater > 0) database.run(`INSERT INTO sqlite_sequence (name, seq) VALUES ('se_connector_inbox', ?)`, BigInt(highwater));
    expect(runMigrations(database, defaultMigrationsDir)).toEqual(currentMigrationsAfterConversationOrder);
    const { repository, evidence } = owner(database);
    const accept = () => evidence.connectorCapture.accept(event('USER_PROMPT_SUBMITTED'), { maxPendingEvents: 10, maxPendingPayloadBytes: 10_000 });
    if (highwater === 0) {
      expect(database.get(`SELECT seq FROM sqlite_sequence WHERE name = 'se_connector_turns'`)).toBeUndefined();
      expect(repository.findConnectorTurn(accept().connectorTurnId)?.acceptanceSeq).toBe(1);
    } else {
      expect(accept).toThrow(/CHECK constraint failed/);
      expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM se_connector_turns')?.count).toBe(0);
      expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM se_connector_inbox')?.count).toBe(0);
      expect(database.get<{ seq: number }>(`SELECT seq FROM sqlite_sequence WHERE name = 'se_connector_turns'`)?.seq).toBe(highwater);
    }
    expect(database.pragmaValue<number>('foreign_keys')).toBe(1);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('rolls back the rebuilt tables and allocator when publishing schema 33 fails', () => {
    const database = legacyDatabase();
    database.run(`INSERT INTO sqlite_sequence (name, seq) VALUES ('se_connector_inbox', 1000)`);
    const schema = database.all('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name');
    const ledger = database.all('SELECT * FROM sl_schema_migrations ORDER BY version');
    const allocator = database.all('SELECT name, seq FROM sqlite_sequence ORDER BY name');
    database.exec(`CREATE TEMP TRIGGER reject_schema_33 BEFORE UPDATE OF schema_version ON sl_schema_metadata
      WHEN NEW.schema_version = 33 BEGIN SELECT RAISE(ABORT, 'synthetic schema publication failure'); END`);
    expect(() => runMigrations(database, defaultMigrationsDir)).toThrow('synthetic schema publication failure');
    expect(database.all('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name')).toEqual(schema);
    expect(database.all('SELECT * FROM sl_schema_migrations ORDER BY version')).toEqual(ledger);
    expect(database.all('SELECT name, seq FROM sqlite_sequence ORDER BY name')).toEqual(allocator);
    expect(database.get<{ schema_version: number }>('SELECT schema_version FROM sl_schema_metadata')?.schema_version).toBe(32);
    expect(database.pragmaValue<number>('foreign_keys')).toBe(1);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('retains prompt and stop order after real terminal purge and database reopen', () => {
    const path = join(directory(), 'sapilume.db');
    let database = open(path);
    runMigrations(database, defaultMigrationsDir);
    seedIdentity(database);
    let { repository, evidence } = owner(database);
    const identities: Array<{ turnId: string; revisionId: string; seq: number }> = [];
    for (const [nativeTurnId, kind] of [
      ['turn-1', 'USER_PROMPT_SUBMITTED'],
      ['turn-1', 'ASSISTANT_STOP_OBSERVED'],
      ['turn-2', 'USER_PROMPT_SUBMITTED'],
      ['turn-2', 'ASSISTANT_STOP_OBSERVED'],
    ] as const) {
      const input = event(kind, nativeTurnId);
      const accepted = evidence.connectorCapture.accept(input, { maxPendingEvents: 10, maxPendingPayloadBytes: 10_000 });
      const claim = evidence.connectorCapture.claim(accepted.inboxId!, 30_000)!;
      const committed = evidence.connectorCapture.capture({
        connectorTurnId: accepted.connectorTurnId,
        userId: 'user-1',
        receivedAtMs: 1,
        agentRegistrationId: input.agentRegistrationId,
        connectorInstallationId: input.connectorInstallationId,
        nativeSessionId: input.nativeSessionId,
        nativeTurnId: input.nativeTurnId,
        eventKind: input.eventKind,
        payload: input.payload,
        payloadSha256: input.payloadSha256,
        cwdHint: input.cwdHint,
        permissionGeneration: input.permissionGeneration,
        deletionGenerationObserved: input.deletionGenerationObserved,
        occurredAtMs: input.occurredAtMs,
        capturedAtMs: input.capturedAtMs,
      });
      evidence.connectorCapture.complete(accepted.inboxId!, claim.claimToken, committed.sourceRevisionId);
      identities.push({ turnId: accepted.connectorTurnId, revisionId: committed.sourceRevisionId, seq: claim.record.acceptanceSeq });
    }
    const query = {
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      afterAcceptanceSeq: 0,
      limit: 10,
    };
    const before = evidence.readConversationStreamWindow(query);
    expect(before.orderGap).toBeNull();
    expect(before.turns[0]?.integrity).toBe('COMPLETE');
    expect(evidence.connectorCapture.purgeTerminal(Date.now() + 1, 10)).toBe(4);
    database.close();
    databases.delete(database);
    database = open(path);
    ({ repository, evidence } = owner(database));
    const after = evidence.readConversationStreamWindow(query);
    expect(after).toEqual(before);
    for (const identity of identities) {
      expect(repository.findConnectorTurn(identity.turnId)).toMatchObject({ acceptanceSeq: identity.seq, sourceRevisionId: identity.revisionId });
      expect(evidence.distillationSubjectForRevision(identity.revisionId)?.acceptanceSeq).toBe(identity.seq);
    }
    expect(repository.connectorLiveWindow(before.turns[0]!.sourceId, Number.MAX_SAFE_INTEGER)[0]?.sourceRevisionId).toBe(identities[3]!.revisionId);
    expect(evidence.connectorCapture.accept(event('USER_PROMPT_SUBMITTED'), { maxPendingEvents: 10, maxPendingPayloadBytes: 10_000 })).toMatchObject({
      outcome: 'NO_CHANGE_IDEMPOTENT',
      inboxId: null,
    });
    expect(database.get<{ seq: number }>(`SELECT seq FROM sqlite_sequence WHERE name = 'se_connector_turns'`)?.seq).toBe(identities[3]!.seq);
    // Legacy unknown-order rows predate accepted Hook cuts; do not forge a current cut on that fixture.
    database.run(`UPDATE se_connector_turns SET hook_target_cut_json = NULL`);
    database.run(`UPDATE se_connector_turns SET acceptance_seq = -1, acceptance_order_known = 0 WHERE connector_turn_id = ?`, identities[0]!.turnId);
    expect(evidence.readConversationStreamWindow({ ...query, afterAcceptanceSeq: 100_000 })).toEqual({
      orderGap: { code: 'ACCEPTANCE_ORDER_UNKNOWN', sourceRevisionId: identities[0]!.revisionId, sourceId: before.turns[0]!.sourceId },
      turns: [],
      pageComplete: false,
      latestRevision: null,
    });
    expect(repository.findRevisionById(identities[0]!.revisionId)).not.toBeNull();
    expect(evidence.distillationSubjectForRevision(identities[0]!.revisionId)).toBeNull();
    expect(evidence.readConversationStreamWindow({ ...query, nativeSessionId: 'unaffected-session' }).orderGap).toBeNull();
    const latestReply = evidence.connectorCapture.nativeTurnEvidence(event('ASSISTANT_STOP_OBSERVED', 'turn-2'))[0];
    expect(latestReply?.sourceRevisionId).toBe(identities[3]!.revisionId);
    database.run(`UPDATE se_connector_turns SET acceptance_seq = -2, acceptance_order_known = 0 WHERE connector_turn_id = ?`, identities[3]!.turnId);
    expect(repository.findConnectorTurn(identities[1]!.turnId)?.acceptanceSeq).toBe(identities[1]!.seq);
    expect(repository.hasUnknownConnectorLiveOrderSince(before.turns[0]!.sourceId, identities[2]!.seq)).toBe(true);
    const command = evidence.connectorCapture.accept(event('USER_PROMPT_SUBMITTED', 'command-after-unknown'), {
      maxPendingEvents: 10,
      maxPendingPayloadBytes: 10_000,
    });
    expect(evidence.connectorCapture.acceptedHookConversationCut(evidence.connectorCapture.inbox(command.inboxId!)!)?.target).toBeNull();
    expect(
      evidence.read({
        mode: 'EXACT_SPANS',
        purpose: 'EXPLICIT_COMMAND',
        evidenceSpanIds: [latestReply!.evidenceSpanId],
      }).spans,
    ).toContainEqual(latestReply);
  });
});
