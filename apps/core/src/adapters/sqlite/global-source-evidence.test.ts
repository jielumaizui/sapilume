import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { SourceFileImportDeleted } from '../../modules/source-evidence/source-evidence-values.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { SqliteSourceEvidenceRepository } from './source-evidence-repository.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];

function sha256(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

function harness() {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-source-'));
  directories.push(directory);
  const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
  databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  database.run(
    `INSERT INTO uc_users VALUES (?, 'en', 'done', 1, 1)`,
    'user-1',
  );
  database.run(
    `INSERT INTO uc_agent_registrations VALUES (?, 'codex', 'primary', 1, 1)`,
    'agent-1',
  );
  const repository = new SqliteSourceEvidenceRepository(database, new ReadModelStore(database));
  return {
    database,
    repository,
    sourceEvidence: new SourceEvidence(repository, { deletionBarrierFor: () => null }),
  };
}

afterEach(() => {
  while (databases.length > 0) databases.pop()?.close();
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('global SourceEvidence owner', () => {
  it('commits and replays a Project-free connector turn through one Source lineage', () => {
    const { database, sourceEvidence } = harness();
    const payload = 'hello global cognition';
    const payloadHash = sha256(payload);
    const accepted = sourceEvidence.acceptConnectorEvent({
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-1',
      eventKind: 'USER_PROMPT_SUBMITTED',
      bridgeRequestId: 'request-1',
      agentSessionGeneration: 1,
      permissionGeneration: 1,
      deletionGenerationObserved: 0,
      stopCycle: null,
      stopHookActive: null,
      payloadSha256: payloadHash,
      payload,
      cwdHint: '/synthetic/hint',
      occurredAtMs: 1,
      capturedAtMs: 2,
    }, { maxPendingEvents: 10, maxPendingPayloadBytes: 10_000 });
    const replayAcceptance = sourceEvidence.acceptConnectorEvent({
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-1',
      eventKind: 'USER_PROMPT_SUBMITTED',
      bridgeRequestId: 'request-2',
      agentSessionGeneration: 2,
      permissionGeneration: 2,
      deletionGenerationObserved: 0,
      stopCycle: null,
      stopHookActive: null,
      payloadSha256: payloadHash,
      payload,
      cwdHint: '/changed/relevance/hint',
      occurredAtMs: 1,
      capturedAtMs: 3,
    }, { maxPendingEvents: 10, maxPendingPayloadBytes: 10_000 });
    expect(replayAcceptance).toEqual({ ...accepted, outcome: 'NO_CHANGE_IDEMPOTENT' });

    const command = {
      connectorTurnId: accepted.connectorTurnId,
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-1',
      eventKind: 'USER_PROMPT_SUBMITTED' as const,
      payload,
      payloadSha256: payloadHash,
      cwdHint: '/synthetic/hint',
      permissionGeneration: 1,
      deletionGenerationObserved: 0,
      occurredAtMs: 1,
      capturedAtMs: 2,
      receivedAtMs: 3,
    };
    const committed = sourceEvidence.captureConversation(command);
    const replayed = sourceEvidence.captureConversation(command);

    const claim = sourceEvidence.claimConnectorInbox(accepted.inboxId!, 30_000)!;
    sourceEvidence.completeConnectorInboxClaim(
      accepted.inboxId!,
      claim.claimToken,
      committed.sourceRevisionId,
    );
    expect(sourceEvidence.connectorInbox(accepted.inboxId!)).toMatchObject({
      status: 'committed',
      payload: null,
    });
    expect(sourceEvidence.purgeTerminalConnectorInbox(Date.now() + 1, 10)).toBe(1);
    const replayAfterReceiptPurge = sourceEvidence.acceptConnectorEvent({
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-1',
      eventKind: 'USER_PROMPT_SUBMITTED',
      bridgeRequestId: 'request-after-purge',
      agentSessionGeneration: 3,
      permissionGeneration: 3,
      deletionGenerationObserved: 0,
      stopCycle: null,
      stopHookActive: null,
      payloadSha256: payloadHash,
      payload,
      cwdHint: null,
      occurredAtMs: 1,
      capturedAtMs: 4,
    }, { maxPendingEvents: 10, maxPendingPayloadBytes: 10_000 });

    expect(committed.outcome).toBe('COMMITTED');
    expect(replayed).toEqual({ ...committed, outcome: 'REPLAYED' });
    expect(replayAfterReceiptPurge).toEqual({
      outcome: 'NO_CHANGE_IDEMPOTENT',
      inboxId: null,
      connectorTurnId: accepted.connectorTurnId,
      stopCycle: null,
    });
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM se_connector_turns')?.count).toBe(1);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM se_connector_inbox')?.count).toBe(0);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM se_sources')?.count).toBe(1);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM se_source_revisions')?.count).toBe(1);
    expect(sourceEvidence.read({
      mode: 'EXACT_SPANS',
      purpose: 'USER_INSPECTION',
      evidenceSpanIds: [committed.evidenceSpanId],
    }).spans[0]).toMatchObject({ quote: payload, eligibleForCognition: true });
  });

  it('orders one native turn before its Stop and recovers an expired owner claim', () => {
    const { sourceEvidence } = harness();
    const common = {
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-1',
      agentSessionGeneration: 1,
      permissionGeneration: 1,
      deletionGenerationObserved: 0,
      cwdHint: null,
      occurredAtMs: null,
      capturedAtMs: 1,
    } as const;
    const prompt = sourceEvidence.acceptConnectorEvent({
      ...common,
      eventKind: 'USER_PROMPT_SUBMITTED',
      bridgeRequestId: 'request-user',
      stopCycle: null,
      stopHookActive: null,
      payloadSha256: sha256('prompt'),
      payload: 'prompt',
    }, { maxPendingEvents: 10, maxPendingPayloadBytes: 10_000 });
    const stop = sourceEvidence.acceptConnectorEvent({
      ...common,
      eventKind: 'ASSISTANT_STOP_OBSERVED',
      bridgeRequestId: 'request-stop',
      stopCycle: 1,
      stopHookActive: true,
      payloadSha256: sha256('answer'),
      payload: 'answer',
    }, { maxPendingEvents: 10, maxPendingPayloadBytes: 10_000 });

    expect(sourceEvidence.hasEarlierConnectorInboxEvent(stop.inboxId!)).toBe(true);
    expect(sourceEvidence.claimConnectorInbox(stop.inboxId!, 30_000)).toBeNull();
    const promptClaim = sourceEvidence.claimConnectorInbox(prompt.inboxId!, 1)!;
    expect(promptClaim.record.status).toBe('running');
    expect(sourceEvidence.recoverExpiredConnectorInboxClaims(promptClaim.leaseUntilMs + 1)).toBe(1);
    expect(sourceEvidence.connectorInbox(prompt.inboxId!)).toMatchObject({
      status: 'retry_wait',
      lastErrorCode: 'CLAIM_EXPIRED',
    });
  });

  it('permanently binds file replay and removes content without erasing identity', () => {
    const { database, sourceEvidence } = harness();
    const canonicalText = 'alpha\n\nbeta';
    const command = {
      importRequestId: 'import-1',
      fileOriginId: 'file-origin-1',
      userId: 'user-1',
      mode: 'IMPORT_AND_DISTILL' as const,
      displayName: 'notes.md',
      permissionGeneration: 1,
      originalSha256: sha256(canonicalText),
      canonicalSha256: sha256(canonicalText),
      canonicalText,
      receivedAtMs: 1,
    };
    const committed = sourceEvidence.ingestFile(command);
    database.run(
      `INSERT INTO cg_triggers (
         trigger_id, kind, source_id, source_revision_id,
         target_span_refs_json, context_span_refs_json, observed_deletion_generation,
         processor_version, priority, subject_key, created_at_ms
       ) VALUES ('trigger-1', 'AUTOMATIC_WINDOW', ?, ?, '[]', '[]', 0, 'test', 1, 'subject-1', 1)`,
      committed.sourceId,
      committed.sourceRevisionId,
    );
    database.run(
      `INSERT INTO cg_operations (
         operation_id, trigger_id, state, input_digest,
         permission_snapshot_json, due_at_ms, created_at_ms, updated_at_ms
       ) VALUES ('operation-1', 'trigger-1', 'received', 'digest', '{}', 1, 1, 1)`,
    );
    sourceEvidence.bindImportDistillationOperation('import-1', 'operation-1');
    const replayed = sourceEvidence.ingestFile(command);
    expect(replayed).toMatchObject({
      outcome: 'REPLAYED',
      sourceId: committed.sourceId,
      distillationOperationId: 'operation-1',
    });

    const target = sourceEvidence.findSourceDeletionTarget(committed.sourceId)!;
    const pending = sourceEvidence.markSourceDeletePending(target.sourceId, target.sourceGeneration);
    sourceEvidence.removeSourceContent(target.sourceId, pending.sourceGeneration);

    const detail = sourceEvidence.inspectSource(committed.sourceId)!;
    expect(detail.source.lifecycleState).toBe('CONTENT_REMOVED');
    expect(detail.revisions).toHaveLength(1);
    expect(detail.spans).toHaveLength(2);
    expect(detail.spans.every((span) => span.quote === '' && !span.eligibleForCognition)).toBe(true);
    expect(() => sourceEvidence.ingestFile(command)).toThrow(SourceFileImportDeleted);
    expect(sourceEvidence.findImportByRequestId('import-1')).toMatchObject({
      originalSha256: null,
      canonicalSha256: null,
      sourceDeletedAtMs: expect.any(Number),
    });
    expect(database.get(
      'SELECT display_name, observed_path_hint FROM se_source_organizations WHERE source_id = ?',
      committed.sourceId,
    )).toEqual({ display_name: 'notes.md', observed_path_hint: null });
  });
});
