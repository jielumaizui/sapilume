import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AGENT_BINDING_CREDENTIAL_SERVICE } from '@sapilume/contracts/connector-contract';
import type { ConnectorEventEnvelope } from '@sapilume/contracts/connector-contract';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { SqliteAgentRuntimeRepository } from '../../adapters/sqlite/agent-runtime-repository.js';
import { SqliteAgentSessionRepository } from '../../adapters/sqlite/agent-session-repository.js';
import { SqliteConnectorInboxRepository } from '../../adapters/sqlite/connector-inbox-repository.js';
import { SqliteConnectorTurnRepository } from '../../adapters/sqlite/connector-turn-repository.js';
import { SqliteDataLifecycleRepository } from '../../adapters/sqlite/data-lifecycle-repository.js';
import { SqliteSourceEvidenceRepository } from '../../adapters/sqlite/source-evidence-repository.js';
import { SqliteUserControlRepository } from '../../adapters/sqlite/user-control-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import { sourceTargetKey } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import type { DataUseKind } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import { DeterministicContextPort } from '../../test-support/deterministic-context.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { SourceIngestion } from '../../application/source-ingestion.js';
import { ConnectorTurns } from '../../modules/connector-turn/connector-turn.js';
import { UserControl } from '../../modules/user-control/user-control.js';
import {
  InMemorySecureCredentialStore,
  type SecureCredentialStore,
} from '../../platform/platform-adapter.js';
import {
  LocalAgentGateway,
  type CodexProbeResult,
  type CodexPluginStatus,
} from './local-agent-gateway.js';
import { ConnectorCaptureLifecycle } from './connector-capture-lifecycle.js';

function revokeEveryGrantOfKind(lifecycle: DataLifecycle, useKind: DataUseKind): void {
  for (const grant of lifecycle
    .listUseOverviews()
    .find((overview) => overview.useKind === useKind)?.grants ?? []) {
    if (grant.state === 'active') {
      lifecycle.revokeGrant(grant.permissionId);
    }
  }
}


const DETECTED: CodexProbeResult = {
  cli: { version: '0.142.0', error: null },
  desktop: { version: null, error: null },
  ideExtensionDetected: false,
  ideExtensionError: null,
  codexInstallationId: 'codex-installation-1',
  codexInstallationIdError: null,
};

const PLUGIN_INSTALLED: CodexPluginStatus = {
  marketplaceRegistered: true,
  marketplaceSource: '/marketplace',
  pluginRegistered: true,
  cachePresent: true,
  pluginInstalled: true,
  pluginEnabled: true,
  installedVersion: '0.1.0',
  mcpServerConfigured: true,
  definitionDigest: 'sha256:test-plugin-definition',
  error: null,
};

const TEST_DELETION_RETRY_POLICY = { maxAttempts: 5, delayMs: () => 1 } as const;

describe('connector events: Inbox to SourceEvidence', () => {
  let dir: string;
  let db: SqliteDatabase;
  let userControl: UserControl;
  let dataLifecycle: DataLifecycle;
  let sourceEvidence: SourceEvidence;
  let credentials: SecureCredentialStore;
  let inbox: SqliteConnectorInboxRepository;
  let gateway: LocalAgentGateway;
  let registrationId: string;
  let bindingSecret: string;
  let projectId: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-events-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    userControl = new UserControl(new SqliteUserControlRepository(db));
    dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(db), dataLifecycle);
    credentials = new InMemorySecureCredentialStore();
    inbox = new SqliteConnectorInboxRepository(db);
    const turns = new ConnectorTurns(new SqliteConnectorTurnRepository(db));
    const runtime = new AgentRuntime(
      new SqliteAgentRuntimeRepository(db),
      new DeterministicContextPort(),
      1500,
    );
    gateway = new LocalAgentGateway({
      userControl,
      probes: {
        codex: {
          installation: { probeCodex: () => Promise.resolve(DETECTED) },
          plugin: { probeCodexPlugin: () => Promise.resolve(PLUGIN_INSTALLED) },
        },
      },
      sessions: new SqliteAgentSessionRepository(db),
      credentials,
      bindingCredentialAccount: () => 'binding-test-codex',
      inbox,
      turns,
      sourceEvidence,
      sourceIngestion: new SourceIngestion(sourceEvidence),
      dataLifecycle,
      limits: { inboxMaxPendingEvents: 1000, inboxMaxPendingPayloadBytes: 32 * 1024 * 1024 },
      claimLeaseMs: 30_000,
      agentRuntime: runtime,
      database: db,
    });
    await gateway.syncCatalog({ initialDeploymentSync: true });
    dataLifecycle.attachLifecycle({
      participants: [new ConnectorCaptureLifecycle(inbox, turns), runtime, sourceEvidence],
      sourceResolution: sourceEvidence,
      retryPolicy: TEST_DELETION_RETRY_POLICY,
      claimLeaseMs: 30_000,
    });
    const handshake = await gateway.handleBootstrapHandshake({
      agentType: 'codex',
      codexInstallationId: 'codex-installation-1',
      nativeSessionId: 'native-session-1',
      sessionStartSource: 'startup',
    });
    registrationId = gateway.listAgents()[0]?.agentRegistrationId as string;
    bindingSecret = (await credentials.read(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      handshake.bindingKeychainAccount as string,
    )) as string;
    projectId = userControl.createProject('Alpha').projectId;
    userControl.setAgentDefaultProject(registrationId, projectId);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function envelope(overrides: Partial<ConnectorEventEnvelope> = {}): ConnectorEventEnvelope {
    const eventKind = overrides.eventKind ?? 'USER_PROMPT_SUBMITTED';
    return {
      schemaVersion: 1,
      connectorType: 'codex',
      codexInstallationId: 'codex-installation-1',
      nativeSessionId: 'native-session-1',
      nativeTurnId: 'turn-1',
      eventKind,
      bridgeRequestId: 'bridge-request-1',
      stopHookActive: eventKind === 'ASSISTANT_STOP_OBSERVED' ? false : null,
      projectHint: null,
      payload: 'remember this fact',
      occurredAtMs: null,
      capturedAtMs: Date.now(),
      ...overrides,
    };
  }

  function payloadOf(revisionId: string): string | null {
    const row = db.get<{ payload: string }>(
      `SELECT co.payload FROM se_source_revisions r
       JOIN se_content_objects co ON co.content_id = r.content_id
       WHERE r.source_revision_id = ?`,
      revisionId,
    );
    return row?.payload ?? null;
  }

  it('accepts an eligible user prompt, drains it to SourceEvidence and clears the payload', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });

    const acceptance = await gateway.handleExchangeEvent(envelope(), bindingSecret);
    expect(acceptance).toMatchObject({ outcome: 'ACCEPTED', stopCycle: null });
    expect(acceptance.inboxId).toEqual(expect.any(String));

    expect(gateway.drainInboxEvent(acceptance.inboxId as string)).toBe('committed');

    const stored = inbox.get(acceptance.inboxId as string);
    expect(stored).toMatchObject({ status: 'committed', payload: null });
    expect(stored?.sourceRevisionId).toEqual(expect.any(String));
    expect(payloadOf(stored?.sourceRevisionId as string)).toBe('remember this fact');

    // A drained event forms Project-safe Evidence with an exact canonical
    // span, not just an F0 event revision.
    const payload = 'remember this fact';
    const evidence = db.get<{
      evidence_id: string;
      role: string;
      fragment_ordinal: number;
      project_id: string;
    }>(
      `SELECT evidence_id, role, fragment_ordinal, project_id FROM se_evidence
       WHERE source_revision_id = ?`,
      stored?.sourceRevisionId as string,
    );
    expect(evidence).toMatchObject({
      role: 'USER',
      fragment_ordinal: 1,
      project_id: projectId,
    });
    expect(
      db.get<{ start: number; end: number; quote: string }>(
        `SELECT start_utf8_byte AS start, end_utf8_byte AS end, quote_sha256 AS quote
         FROM se_evidence_spans WHERE evidence_id = ?`,
        evidence?.evidence_id as string,
      ),
    ).toEqual({
      start: 0,
      end: Buffer.byteLength(payload, 'utf8'),
      quote: `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`,
    });
    expect(
      db.get<{ source_kind: string; project_status: string }>(
        `SELECT source.source_kind, source.project_status FROM se_sources AS source
         JOIN se_source_revisions AS revision ON revision.source_id = source.source_id
         WHERE revision.source_revision_id = ?`,
        stored?.sourceRevisionId as string,
      ),
    ).toEqual({ source_kind: 'AGENT_CONVERSATION', project_status: 'RESOLVED' });
  });

  it('rejects everything while capture is revoked (default deny)', async () => {
    const acceptance = await gateway.handleExchangeEvent(envelope(), bindingSecret);
    expect(acceptance.outcome).toBe('DATA_USE_DENIED');
    expect(inbox.pendingVolume().rows).toBe(0);
  });

  it('replays the same user event idempotently and flags conflicts', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });

    const first = await gateway.handleExchangeEvent(envelope(), bindingSecret);
    const replay = await gateway.handleExchangeEvent(envelope(), bindingSecret);
    expect(replay).toMatchObject({ outcome: 'NO_CHANGE_IDEMPOTENT', inboxId: first.inboxId });

    const conflict = await gateway.handleExchangeEvent(
      envelope({ payload: 'different content' }),
      bindingSecret,
    );
    expect(conflict.outcome).toBe('SOURCE_EVENT_CONFLICT');
    expect(inbox.pendingVolume().rows).toBe(1);
  });

  it('retains content-free replay receipts across a core epoch', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    const promptEnvelope = envelope();
    const prompt = await gateway.handleExchangeEvent(promptEnvelope, bindingSecret);
    expect(gateway.drainInboxEvent(prompt.inboxId as string)).toBe('committed');
    const stopEnvelope = envelope({
      eventKind: 'ASSISTANT_STOP_OBSERVED',
      bridgeRequestId: 'bridge-stop-restart',
      payload: 'answer before restart',
    });
    const stop = await gateway.handleExchangeEvent(stopEnvelope, bindingSecret);
    expect(gateway.drainInboxEvent(stop.inboxId as string)).toBe('committed');

    gateway.beginCoreEpoch();
    revokeEveryGrantOfKind(dataLifecycle, 'NEW_CONVERSATION_CAPTURE');

    await expect(gateway.handleExchangeEvent(promptEnvelope, bindingSecret)).resolves.toMatchObject({
      outcome: 'NO_CHANGE_IDEMPOTENT',
      inboxId: prompt.inboxId,
    });
    await expect(
      gateway.handleExchangeEvent(
        { ...promptEnvelope, payload: 'mutated prompt after restart' },
        bindingSecret,
      ),
    ).resolves.toMatchObject({ outcome: 'SOURCE_EVENT_CONFLICT' });
    await expect(gateway.handleExchangeEvent(stopEnvelope, bindingSecret)).resolves.toMatchObject({
      outcome: 'NO_CHANGE_IDEMPOTENT',
      inboxId: stop.inboxId,
      stopCycle: 1,
    });
    await expect(
      gateway.handleExchangeEvent(
        { ...stopEnvelope, payload: 'mutated answer after restart' },
        bindingSecret,
      ),
    ).resolves.toMatchObject({ outcome: 'SOURCE_EVENT_CONFLICT' });

    expect(
      db.all<{ status: string; payload: string | null }>(
        'SELECT status, payload FROM lag_connector_inbox ORDER BY acceptance_seq',
      ),
    ).toEqual([
      { status: 'committed', payload: null },
      { status: 'committed', payload: null },
    ]);
  });

  it('uses SourceEvidence and ConnectorTurn after bounded Inbox receipts expire', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    const promptEnvelope = envelope();
    const prompt = await gateway.handleExchangeEvent(promptEnvelope, bindingSecret);
    gateway.drainInboxEvent(prompt.inboxId as string);
    const stopEnvelope = envelope({
      eventKind: 'ASSISTANT_STOP_OBSERVED',
      bridgeRequestId: 'bridge-stop-expiring-receipt',
      payload: 'first answer',
    });
    const stop = await gateway.handleExchangeEvent(stopEnvelope, bindingSecret);
    expect(stop.stopCycle).toBe(1);
    gateway.drainInboxEvent(stop.inboxId as string);

    db.run(
      "UPDATE lag_connector_inbox SET processed_at_ms = 1 WHERE status = 'committed'",
    );
    expect(inbox.purgeTerminalReceipts(1, 100)).toBe(2);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM lag_connector_inbox')?.n).toBe(0);

    await expect(gateway.handleExchangeEvent(promptEnvelope, bindingSecret)).resolves.toMatchObject({
      outcome: 'NO_CHANGE_IDEMPOTENT',
      inboxId: null,
    });
    await expect(
      gateway.handleExchangeEvent(
        { ...promptEnvelope, payload: 'changed after receipt expiry' },
        bindingSecret,
      ),
    ).resolves.toMatchObject({ outcome: 'SOURCE_EVENT_CONFLICT' });
    await expect(gateway.handleExchangeEvent(stopEnvelope, bindingSecret)).resolves.toMatchObject({
      outcome: 'NO_CHANGE_IDEMPOTENT',
      inboxId: null,
      stopCycle: 1,
    });
    await expect(
      gateway.handleExchangeEvent(
        { ...stopEnvelope, payload: 'changed Stop after receipt expiry' },
        bindingSecret,
      ),
    ).resolves.toMatchObject({ outcome: 'SOURCE_EVENT_CONFLICT' });
    await expect(
      gateway.handleExchangeEvent(
        { ...stopEnvelope, stopHookActive: true },
        bindingSecret,
      ),
    ).resolves.toMatchObject({ outcome: 'SOURCE_EVENT_CONFLICT' });

    const nextStop = await gateway.handleExchangeEvent(
      envelope({
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        bridgeRequestId: 'bridge-stop-after-expiry',
        payload: 'second answer',
      }),
      bindingSecret,
    );
    expect(nextStop).toMatchObject({ outcome: 'ACCEPTED', stopCycle: 2 });
  });

  it('assigns incrementing stop cycles; same bridge request replays idempotently', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    const userFragment = await gateway.handleExchangeEvent(envelope(), bindingSecret);
    gateway.drainInboxEvent(userFragment.inboxId as string);

    const stop1 = await gateway.handleExchangeEvent(
      envelope({
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        payload: 'first answer',
        bridgeRequestId: 'bridge-stop-1',
      }),
      bindingSecret,
    );
    expect(stop1).toMatchObject({ outcome: 'ACCEPTED', stopCycle: 1 });

    const replay = await gateway.handleExchangeEvent(
      envelope({
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        payload: 'first answer',
        bridgeRequestId: 'bridge-stop-1',
      }),
      bindingSecret,
    );
    expect(replay).toMatchObject({
      outcome: 'NO_CHANGE_IDEMPOTENT',
      inboxId: stop1.inboxId,
      stopCycle: 1,
    });

    // A new invocation with different content is a new observation, never an
    // overwrite of the first.
    const stop2 = await gateway.handleExchangeEvent(
      envelope({
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        payload: 'revised answer',
        bridgeRequestId: 'bridge-stop-2',
      }),
      bindingSecret,
    );
    expect(stop2).toMatchObject({ outcome: 'ACCEPTED', stopCycle: 2 });

    gateway.drainInboxEvent(stop1.inboxId as string);
    gateway.drainInboxEvent(stop2.inboxId as string);
    const revisions = db.all<{ stop_cycle: number }>(
      'SELECT stop_cycle FROM se_source_revisions ORDER BY revision_seq',
    );
    expect(revisions.map((row) => row.stop_cycle)).toEqual([null, 1, 2]);
    expect(payloadOf(stop1DrainRevision(stop1.inboxId as string))).toBe('first answer');
    expect(payloadOf(stop1DrainRevision(stop2.inboxId as string))).toBe('revised answer');
  });

  function stop1DrainRevision(inboxId: string): string {
    return inbox.get(inboxId)?.sourceRevisionId as string;
  }

  function conversationIdentity(nativeTurnId = 'turn-1') {
    const turn = db.get<{ turn_id: string }>(
      `SELECT turn_id FROM lag_connector_turns
       WHERE agent_registration_id = ? AND connector_installation_id = ?
         AND native_session_id = ? AND native_turn_id = ?`,
      registrationId,
      'codex-installation-1',
      'native-session-1',
      nativeTurnId,
    );
    if (turn === undefined) {
      throw new Error('test connector turn is missing');
    }
    return {
      turnId: turn.turn_id,
      agentRegistrationId: registrationId,
      connectorInstallationId: 'codex-installation-1',
      nativeSessionId: 'native-session-1',
      nativeTurnId,
      projectId,
    };
  }

  /** Deletes the turn's committed source through the fixed SOURCE_ID algebra. */
  function deleteConversationSource(): void {
    const source = new SqliteSourceEvidenceRepository(db).findConversationSource(
      sourceTargetKey(conversationIdentity()),
    );
    if (source === null) {
      throw new Error('committed conversation source is missing');
    }
    dataLifecycle.requestDeleteSource(source.sourceId);
  }

  it('drains pre-revocation acceptances and rejects new events after revoke', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    const accepted = await gateway.handleExchangeEvent(envelope(), bindingSecret);
    expect(accepted.outcome).toBe('ACCEPTED');

    revokeEveryGrantOfKind(dataLifecycle, 'NEW_CONVERSATION_CAPTURE');

    // The in-flight accepted event drains; the revocation is prospective.
    expect(gateway.drainInboxEvent(accepted.inboxId as string)).toBe('committed');

    const after = await gateway.handleExchangeEvent(
      envelope({ nativeTurnId: 'turn-2', bridgeRequestId: 'bridge-request-2' }),
      bindingSecret,
    );
    expect(after.outcome).toBe('DATA_USE_DENIED');
  });

  it('tombstone blocks late content across a restart: nothing resurrects', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    const accepted = await gateway.handleExchangeEvent(envelope(), bindingSecret);
    expect(accepted.outcome).toBe('ACCEPTED');
    gateway.drainInboxEvent(accepted.inboxId as string);

    // Delete the source: generation + tombstone + participant propagation.
    deleteConversationSource();
    expect(payloadOf(stop1DrainRevision(accepted.inboxId as string))).toBeNull();

    // A late Stop for the deleted turn is discarded at acceptance.
    const lateStop = await gateway.handleExchangeEvent(
      envelope({
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        payload: 'late content',
        bridgeRequestId: 'bridge-stop-late',
      }),
      bindingSecret,
    );
    expect(lateStop.outcome).toBe('DISCARDED_DELETED_GENERATION');

    // The deleted ConnectorTurn is authoritative even if a compact receipt
    // still exists; a replay can never recreate the source.
    const replay = await gateway.handleExchangeEvent(envelope(), bindingSecret);
    expect(replay.outcome).toBe('DISCARDED_DELETED_GENERATION');

    // Simulate a core restart with fresh module instances on the same DB.
    const reloadedEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(db),
      dataLifecycle,
    );
    const reloadedGateway = new LocalAgentGateway({
      userControl: new UserControl(new SqliteUserControlRepository(db)),
      probes: {
        codex: {
          installation: { probeCodex: () => Promise.resolve(DETECTED) },
          plugin: { probeCodexPlugin: () => Promise.resolve(PLUGIN_INSTALLED) },
        },
      },
      sessions: new SqliteAgentSessionRepository(db),
      credentials,
      bindingCredentialAccount: () => 'binding-test-codex',
      inbox: new SqliteConnectorInboxRepository(db),
      turns: new ConnectorTurns(new SqliteConnectorTurnRepository(db)),
      sourceEvidence: reloadedEvidence,
      sourceIngestion: new SourceIngestion(reloadedEvidence),
      dataLifecycle,
      limits: { inboxMaxPendingEvents: 1000, inboxMaxPendingPayloadBytes: 32 * 1024 * 1024 },
      claimLeaseMs: 30_000,
      agentRuntime: new AgentRuntime(new SqliteAgentRuntimeRepository(db), new DeterministicContextPort(), 1500),
      database: db,
    });
    await reloadedGateway.syncCatalog({ initialDeploymentSync: false });

    const afterRestart = await reloadedGateway.handleExchangeEvent(
      envelope({
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        payload: 'resurrected content',
        bridgeRequestId: 'bridge-stop-after-restart',
      }),
      bindingSecret,
    );
    expect(afterRestart.outcome).toBe('DISCARDED_DELETED_GENERATION');
    expect(
      db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_source_revisions')?.n,
    ).toBe(0);
    expect(
      db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_content_objects')?.n,
    ).toBe(0);
    expect(
      db.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM lag_connector_inbox WHERE payload IS NOT NULL',
      )?.n,
    ).toBe(0);
  });

  it('accepts a genuinely new event after deletion as a new source generation', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    const first = await gateway.handleExchangeEvent(envelope(), bindingSecret);
    gateway.drainInboxEvent(first.inboxId as string);
    deleteConversationSource();

    const fresh = await gateway.handleExchangeEvent(
      envelope({ nativeTurnId: 'turn-2', bridgeRequestId: 'bridge-request-2' }),
      bindingSecret,
    );
    expect(fresh.outcome).toBe('ACCEPTED');
    expect(reloadedDrain(fresh.inboxId as string)).toBe('committed');
    const stored = inbox.get(fresh.inboxId as string);
    expect(stored?.sourceGeneration).toBe(1);
    expect(payloadOf(stored?.sourceRevisionId as string)).toBe('remember this fact');
  });

  function reloadedDrain(inboxId: string): string {
    return gateway.drainInboxEvent(inboxId);
  }

  it('applies backpressure instead of growing without bounds', async () => {
    const tightGateway = new LocalAgentGateway({
      userControl,
      probes: {
        codex: {
          installation: { probeCodex: () => Promise.resolve(DETECTED) },
          plugin: { probeCodexPlugin: () => Promise.resolve(PLUGIN_INSTALLED) },
        },
      },
      sessions: new SqliteAgentSessionRepository(db),
      credentials,
      bindingCredentialAccount: () => 'binding-test-codex',
      inbox,
      turns: new ConnectorTurns(new SqliteConnectorTurnRepository(db)),
      sourceEvidence,
      sourceIngestion: new SourceIngestion(sourceEvidence),
      dataLifecycle,
      limits: { inboxMaxPendingEvents: 1, inboxMaxPendingPayloadBytes: 32 * 1024 * 1024 },
      claimLeaseMs: 30_000,
      agentRuntime: new AgentRuntime(new SqliteAgentRuntimeRepository(db), new DeterministicContextPort(), 1500),
      database: db,
    });
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });

    const first = await tightGateway.handleExchangeEvent(envelope(), bindingSecret);
    expect(first.outcome).toBe('ACCEPTED');
    const second = await tightGateway.handleExchangeEvent(
      envelope({ nativeTurnId: 'turn-2', bridgeRequestId: 'bridge-request-2' }),
      bindingSecret,
    );
    expect(second.outcome).toBe('CAPTURE_BACKPRESSURE');
    expect(inbox.pendingVolume().rows).toBe(1);
  });

  it('clears the payload and marks the job failed when drain keeps failing', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    const accepted = await gateway.handleExchangeEvent(envelope(), bindingSecret);
    const inboxId = accepted.inboxId as string;

    // Exercise a persistent SourceEvidence write failure without destroying
    // the schema that still owns the Inbox terminal-state contract.
    db.exec(`CREATE TRIGGER test_source_revision_insert_failure
      BEFORE INSERT ON se_source_revisions
      BEGIN
        SELECT RAISE(ABORT, 'simulated SourceEvidence write failure');
      END`);
    expect(() => gateway.drainInboxEvent(inboxId)).toThrow();
    expect(() => gateway.drainInboxEvent(inboxId)).toThrow();

    // The public drain seam released each failed claim back to its pre-claim
    // state: the row stays claimable with the payload intact, and the lane's
    // bounded retry counter lives in connector-capture-work.
    const stored = inbox.get(inboxId);
    expect(stored?.status).toBe('accepted');
    expect(stored?.payload).not.toBeNull();

    // Terminal failure handling (what the lane does after max attempts).
    const claim = inbox.claimSpecific(inboxId, 30_000);
    if (claim === null) {
      throw new Error('failed inbox row is not claimable');
    }
    inbox.failClaimTerminal(inboxId, claim.claimToken, 'CONNECTOR_INBOX_DRAIN_FAILED');
    expect(inbox.get(inboxId)?.payload).toBeNull();
    expect(inbox.get(inboxId)?.status).toBe('failed');
  });

  it('accepts events resolved through a cwd-only mapping (no default project)', async () => {
    userControl.upsertAgentProjectMapping({
      agentRegistrationId: registrationId,
      connectorInstallationId: null,
      kind: 'cwd',
      key: '/Users/alice/work',
      projectId,
    });
    // Remove the default so cwd is the only resolution source.
    userControl.setAgentDefaultProject(registrationId, null);
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });

    const acceptance = await gateway.handleExchangeEvent(
      envelope({ projectHint: { cwd: '/Users/alice/work' } }),
      bindingSecret,
    );
    expect(acceptance.outcome).toBe('ACCEPTED');
    expect(gateway.drainInboxEvent(acceptance.inboxId as string)).toBe('committed');
  });

  it('discards a pending accepted event when its source is deleted', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    const prompt = await gateway.handleExchangeEvent(envelope(), bindingSecret);
    expect(prompt.outcome).toBe('ACCEPTED');
    expect(gateway.drainInboxEvent(prompt.inboxId as string)).toBe('committed');
    const pendingStop = await gateway.handleExchangeEvent(
      envelope({
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        payload: 'late answer body',
        bridgeRequestId: 'bridge-stop-pending',
      }),
      bindingSecret,
    );
    expect(pendingStop.outcome).toBe('ACCEPTED');
    // NOT drained yet.

    deleteConversationSource();

    // The pre-delete acceptance is discarded by the tombstone propagation
    // itself (and the drain double-check would catch it in a crash window).
    const stored = inbox.get(pendingStop.inboxId as string);
    expect(stored?.status).toBe('discarded');
    expect(stored?.payload).toBeNull();
    expect(gateway.drainInboxEvent(pendingStop.inboxId as string)).toBe('already-terminal');
    expect(
      db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_source_revisions')?.n,
    ).toBe(0);
    expect(
      db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_content_objects')?.n,
    ).toBe(0);
  });

  it('rejects invalid owner-state writes and terminally fails out-of-band corruption', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    const accepted = await gateway.handleExchangeEvent(envelope(), bindingSecret);
    const inboxId = accepted.inboxId as string;
    expect(() =>
      db.run('UPDATE lag_connector_inbox SET payload = NULL WHERE inbox_id = ?', inboxId),
    ).toThrow(/invalid ConnectorInbox event state/);
    expect(inbox.get(inboxId)?.status).toBe('accepted');

    // Model storage damage outside the application boundary. Ordinary code
    // cannot produce this row because migration 0017's trigger rejects it.
    db.exec('DROP TRIGGER lag_connector_inbox_state_contract_update');
    db.run('UPDATE lag_connector_inbox SET payload = NULL WHERE inbox_id = ?', inboxId);

    expect(gateway.drainInboxEvent(inboxId)).toBe('failed-corrupt');
    expect(inbox.get(inboxId)).toMatchObject({
      status: 'failed',
      payload: null,
      lastErrorCode: 'CONNECTOR_INBOX_STATE_CORRUPT',
    });
  });

  it('accepts an in-flight Stop after capture is revoked, but rejects new prompts', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    const prompt = await gateway.handleExchangeEvent(envelope(), bindingSecret);
    expect(prompt.outcome).toBe('ACCEPTED');

    revokeEveryGrantOfKind(dataLifecycle, 'NEW_CONVERSATION_CAPTURE');

    const stop = await gateway.handleExchangeEvent(
      envelope({
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        payload: 'in-flight answer',
        bridgeRequestId: 'bridge-stop-inflight',
      }),
      bindingSecret,
    );
    expect(stop.outcome).toBe('ACCEPTED');

    const newPrompt = await gateway.handleExchangeEvent(
      envelope({ nativeTurnId: 'turn-2', bridgeRequestId: 'bridge-request-2' }),
      bindingSecret,
    );
    expect(newPrompt.outcome).toBe('DATA_USE_DENIED');
  });

  it('flags a same-request Stop replay with different content as a conflict', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    await gateway.handleExchangeEvent(envelope(), bindingSecret);
    const stop = await gateway.handleExchangeEvent(
      envelope({
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        payload: 'first answer',
        bridgeRequestId: 'bridge-stop-1',
      }),
      bindingSecret,
    );
    expect(stop.outcome).toBe('ACCEPTED');

    const conflict = await gateway.handleExchangeEvent(
      envelope({
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        payload: 'mutated answer',
        bridgeRequestId: 'bridge-stop-1',
      }),
      bindingSecret,
    );
    expect(conflict.outcome).toBe('SOURCE_EVENT_CONFLICT');

    const metadataConflict = await gateway.handleExchangeEvent(
      envelope({
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        payload: 'first answer',
        bridgeRequestId: 'bridge-stop-1',
        stopHookActive: true,
      }),
      bindingSecret,
    );
    expect(metadataConflict.outcome).toBe('SOURCE_EVENT_CONFLICT');
  });

  it('assigns a fresh cycle after a terminal failure instead of colliding', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    const prompt = await gateway.handleExchangeEvent(envelope(), bindingSecret);
    const stop1 = await gateway.handleExchangeEvent(
      envelope({
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        payload: 'first answer',
        bridgeRequestId: 'bridge-stop-1',
      }),
      bindingSecret,
    );
    expect(stop1.stopCycle).toBe(1);

    // Terminal failure of the first observation (never committed). The
    // earlier prompt drains first so the stop is the turn's due head.
    expect(gateway.drainInboxEvent(prompt.inboxId as string)).toBe('committed');
    const failedClaim = inbox.claimSpecific(stop1.inboxId as string, 30_000);
    if (failedClaim === null) {
      throw new Error('first stop observation is not claimable');
    }
    inbox.failClaimTerminal(
      stop1.inboxId as string,
      failedClaim.claimToken,
      'CONNECTOR_INBOX_DRAIN_FAILED',
    );
    db.run(
      'UPDATE lag_connector_inbox SET processed_at_ms = 1 WHERE inbox_id = ?',
      stop1.inboxId as string,
    );
    expect(inbox.purgeTerminalReceipts(1, 100)).toBe(1);

    const stop2 = await gateway.handleExchangeEvent(
      envelope({
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        payload: 'second answer',
        bridgeRequestId: 'bridge-stop-2',
      }),
      bindingSecret,
    );
    expect(stop2.outcome).toBe('ACCEPTED');
    expect(stop2.stopCycle).toBe(2);
  });
});
