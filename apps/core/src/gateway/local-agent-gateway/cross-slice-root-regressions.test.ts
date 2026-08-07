import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AGENT_BINDING_CREDENTIAL_SERVICE,
  type ConnectorEventEnvelope,
} from '@sapilume/contracts/connector-contract';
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
import {
  type ContextRequest,
  type PreparedContextPack,
} from '../../modules/context/context-contract.js';
import { DeterministicContextPort } from '../../test-support/deterministic-context.js';
import { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import { sourceTargetKey } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import type { DataUseKind } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import type { CaptureConversationCommand } from '../../modules/source-evidence/source-evidence-contract.js';
import { SourceIngestion } from '../../application/source-ingestion.js';
import { ConnectorTurns } from '../../modules/connector-turn/connector-turn.js';
import { UserControl } from '../../modules/user-control/user-control.js';
import {
  InMemorySecureCredentialStore,
  type SecureCredentialStore,
} from '../../platform/platform-adapter.js';
import {
  LocalAgentGateway,
  type CodexPluginStatus,
  type CodexProbeResult,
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

class FrozenContextPort extends DeterministicContextPort {
  builds = 0;
  requests: ContextRequest[] = [];

  override prepare(request: ContextRequest): PreparedContextPack {
    this.builds += 1;
    this.requests.push(request);
    return frozenPack(super.prepare(request) as PreparedContextPack, 'pack-1', 'frozen-context');
  }
}

class DeferredContextPort extends DeterministicContextPort {
  readonly started: Promise<void>;
  private resolveStarted!: () => void;
  private readonly pending: Promise<PreparedContextPack>;
  private resolvePending!: (result: PreparedContextPack) => void;
  private request: ContextRequest | null = null;

  constructor() {
    super();
    this.started = new Promise((resolve) => {
      this.resolveStarted = resolve;
    });
    this.pending = new Promise((resolve) => {
      this.resolvePending = resolve;
    });
  }

  override prepare(request: ContextRequest): Promise<PreparedContextPack> {
    this.request = request;
    this.resolveStarted();
    return this.pending;
  }

  finish(): void {
    if (this.request === null) throw new Error('Context did not start');
    this.resolvePending(frozenPack(super.prepare(this.request) as PreparedContextPack, 'deferred-pack', 'deferred-context'));
  }
}

function frozenPack(base: PreparedContextPack, packIdentity: string, content: string): PreparedContextPack {
  const item = {
    cognitionId: 'test-cognition',
    revisionId: 'test-revision',
    type: 'UserDirective' as const,
    effectiveScope: 'PROJECT',
    statement: 'test statement',
    allowedInfluence: ['RETRIEVAL'] as const,
    sourceIds: [] as const,
    inclusionCodes: ['INCLUDED_SCOPE_MATCH'] as const,
  };
  return {
    ...base,
    packIdentity,
    items: [item],
    decisions: [{ cognitionId: item.cognitionId, revisionId: item.revisionId, outcome: 'INCLUDED', reasonCodes: item.inclusionCodes }],
    renderedContent: content,
  };
}

describe('cross-slice root regressions', () => {
  let dir: string;
  let db: SqliteDatabase;
  let userControl: UserControl;
  let dataLifecycle: DataLifecycle;
  let sourceEvidence: SourceEvidence;
  let credentials: SecureCredentialStore;
  let inbox: SqliteConnectorInboxRepository;
  let gateway: LocalAgentGateway;
  let runtime: AgentRuntime;
  let turns: ConnectorTurns;
  let registrationId: string;
  let bindingSecret: string;
  let projectA: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-cross-slice-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    userControl = new UserControl(new SqliteUserControlRepository(db));
    dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(db), dataLifecycle);
    credentials = new InMemorySecureCredentialStore();
    inbox = new SqliteConnectorInboxRepository(db);
    turns = new ConnectorTurns(new SqliteConnectorTurnRepository(db));
    runtime = new AgentRuntime(
      new SqliteAgentRuntimeRepository(db),
      new FrozenContextPort(),
      1500,
    );
    gateway = buildGateway(runtime);
    await gateway.syncCatalog({ initialDeploymentSync: true });
    const handshake = await gateway.handleBootstrapHandshake({
      agentType: 'codex',
      codexInstallationId: 'codex-installation-1',
      nativeSessionId: 'session-1',
      sessionStartSource: 'startup',
    });
    registrationId = gateway.listAgents()[0]?.agentRegistrationId as string;
    bindingSecret = (await credentials.read(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      handshake.bindingKeychainAccount as string,
    )) as string;
    projectA = userControl.createProject('Project A').projectId;
    userControl.setAgentDefaultProject(registrationId, projectA);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function buildGateway(agentRuntime: AgentRuntime): LocalAgentGateway {
    return new LocalAgentGateway({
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
      agentRuntime,
      database: db,
    });
  }

  function event(overrides: Partial<ConnectorEventEnvelope> = {}): ConnectorEventEnvelope {
    return {
      schemaVersion: 1,
      connectorType: 'codex',
      codexInstallationId: 'codex-installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'turn-1',
      eventKind: 'USER_PROMPT_SUBMITTED',
      bridgeRequestId: 'prompt-1',
      projectHint: null,
      stopHookActive: null,
      payload: 'prompt',
      occurredAtMs: 10,
      capturedAtMs: 20,
      ...overrides,
    };
  }

  function digest(payload: string): string {
    return `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`;
  }

  function beginDirectTurn(nativeTurnId: string) {
    return turns.begin({
      agentRegistrationId: registrationId,
      connectorInstallationId: 'codex-installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId,
      agentSessionGeneration: 1,
      projectId: projectA,
      projectResolution: 'AUTHORIZED_DEFAULT',
      capturePermissionGeneration: 1,
      contextPermissionGeneration: null,
      deletionGenerationObserved: 0,
    });
  }

  function directCommit(
    turn: ReturnType<typeof beginDirectTurn>,
    overrides: Partial<CaptureConversationCommand> = {},
  ) {
    const payload = overrides.payload ?? 'direct prompt';
    return sourceEvidence.captureConversation({
      turnId: turn.turnId,
      agentRegistrationId: turn.agentRegistrationId,
      connectorInstallationId: turn.connectorInstallationId,
      nativeSessionId: turn.nativeSessionId,
      nativeTurnId: turn.nativeTurnId,
      projectId: turn.projectId,
      eventIdentityKey: `direct:${turn.turnId}:user`,
      acceptanceSeq: 1,
      agentSessionGeneration: turn.agentSessionGeneration,
      eventKind: 'USER_PROMPT_SUBMITTED',
      payload,
      payloadSha256: digest(payload),
      stopCycle: null,
      stopHookActive: null,
      permissionGeneration: 1,
      deletionGenerationObserved: turn.deletionGenerationObserved,
      occurredAtMs: null,
      capturedAtMs: 10,
      receivedAtMs: 20,
      ...overrides,
    });
  }

  /** Deletes the turn's committed source through the fixed SOURCE_ID algebra. */
  function deleteDirectSource(identity: {
    turnId: string;
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
    nativeTurnId: string;
    projectId: string;
  }): void {
    const source = new SqliteSourceEvidenceRepository(db).findConversationSource(
      sourceTargetKey(identity),
    );
    if (source === null) {
      throw new Error('committed conversation source is missing');
    }
    dataLifecycle.requestDeleteSource(source.sourceId);
  }

  it('rejects an exchange whose installation identity does not match the authenticated binding', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });

    await expect(
      gateway.handleExchangeEvent(
        event({ codexInstallationId: 'spoofed-installation' }),
        bindingSecret,
      ),
    ).rejects.toMatchObject({ code: 'AGENT_BINDING_INVALID' });
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM lag_connector_inbox')?.n).toBe(0);
  });

  it('does not deduplicate Stop observations across native sessions', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    const prompt1 = await gateway.handleExchangeEvent(event(), bindingSecret);
    const prompt2 = await gateway.handleExchangeEvent(
      event({ nativeSessionId: 'session-2', bridgeRequestId: 'prompt-2' }),
      bindingSecret,
    );
    gateway.drainInboxEvent(prompt1.inboxId as string);
    gateway.drainInboxEvent(prompt2.inboxId as string);

    const stop1 = await gateway.handleExchangeEvent(
      event({
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        bridgeRequestId: 'same-bridge-request',
        stopHookActive: false,
        payload: 'answer one',
      }),
      bindingSecret,
    );
    const stop2 = await gateway.handleExchangeEvent(
      event({
        nativeSessionId: 'session-2',
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        bridgeRequestId: 'same-bridge-request',
        stopHookActive: false,
        payload: 'answer two',
      }),
      bindingSecret,
    );

    expect(stop1).toMatchObject({ outcome: 'ACCEPTED', stopCycle: 1 });
    expect(stop2).toMatchObject({ outcome: 'ACCEPTED', stopCycle: 1 });
    expect(stop2.inboxId).not.toBe(stop1.inboxId);
  });

  it('does not let an old turn cross a core epoch and regain Stop eligibility', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    const prompt = await gateway.handleExchangeEvent(event(), bindingSecret);
    gateway.drainInboxEvent(prompt.inboxId as string);
    revokeEveryGrantOfKind(dataLifecycle, 'NEW_CONVERSATION_CAPTURE');

    gateway.beginCoreEpoch();
    await gateway.handleBootstrapHandshake({
      agentType: 'codex',
      codexInstallationId: 'codex-installation-1',
      nativeSessionId: 'session-2',
      sessionStartSource: 'startup',
    });
    const late = await gateway.handleExchangeEvent(
      event({
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        bridgeRequestId: 'late-stop',
        stopHookActive: false,
        payload: 'late answer',
      }),
      bindingSecret,
    );

    expect(late.outcome).toBe('STALE_AGENT_SESSION');
  });

  it('freezes Project at turn start instead of resolving it again for Stop', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    const prompt = await gateway.handleExchangeEvent(event(), bindingSecret);
    gateway.drainInboxEvent(prompt.inboxId as string);

    const projectB = userControl.createProject('Project B').projectId;
    userControl.setAgentDefaultProject(registrationId, projectB);
    const stop = await gateway.handleExchangeEvent(
      event({
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        bridgeRequestId: 'stop-1',
        stopHookActive: false,
        payload: 'answer',
      }),
      bindingSecret,
    );

    expect(inbox.get(stop.inboxId as string)?.projectId).toBe(projectA);
    gateway.drainInboxEvent(stop.inboxId as string);
    expect(
      db.get<{
        project_id: string;
        connector_installation_id: string;
      }>(
        `SELECT source.project_id, conversation.connector_installation_id
         FROM se_sources AS source
         JOIN se_conversation_sources AS conversation
           ON conversation.source_id = source.source_id
         WHERE conversation.native_session_id = 'session-1'`,
      ),
    ).toEqual({
      project_id: projectA,
      connector_installation_id: 'codex-installation-1',
    });
  });

  it('does not turn Context-only state into capture eligibility and keeps one frozen Project', async () => {
    const context = new FrozenContextPort();
    gateway = buildGateway(new AgentRuntime(new SqliteAgentRuntimeRepository(db), context, 1500));
    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId });
    const delivered = await gateway.handleContextDelivery(
      {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'session-1',
        nativeTurnId: 'turn-context-first',
        taskText: 'context-first prompt',
        projectHint: null,
      },
      bindingSecret,
    );
    expect(delivered.outcome).toBe('DELIVERED');

    const projectB = userControl.createProject('Project B').projectId;
    userControl.setAgentDefaultProject(registrationId, projectB);
    const prematureStop = await gateway.handleExchangeEvent(
      event({
        nativeTurnId: 'turn-context-first',
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        bridgeRequestId: 'stop-before-user-fragment',
        stopHookActive: false,
        payload: 'must not be accepted',
      }),
      bindingSecret,
    );
    expect(prematureStop.outcome).toBe('STALE_AGENT_SESSION');

    const granted = dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    const prompt = await gateway.handleExchangeEvent(
      event({
        nativeTurnId: 'turn-context-first',
        bridgeRequestId: 'context-first-user-fragment',
      }),
      bindingSecret,
    );
    expect(prompt.outcome).toBe('ACCEPTED');
    expect(inbox.get(prompt.inboxId as string)).toMatchObject({
      projectId: projectA,
      permissionGeneration: granted.generation,
    });

    revokeEveryGrantOfKind(dataLifecycle, 'NEW_CONVERSATION_CAPTURE');
    const inFlightStop = await gateway.handleExchangeEvent(
      event({
        nativeTurnId: 'turn-context-first',
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        bridgeRequestId: 'stop-after-user-fragment',
        stopHookActive: false,
        payload: 'accepted answer',
      }),
      bindingSecret,
    );
    expect(inFlightStop.outcome).toBe('ACCEPTED');
    expect(inbox.get(inFlightStop.inboxId as string)).toMatchObject({
      projectId: projectA,
      permissionGeneration: granted.generation,
    });
    expect(context.requests).toEqual([
      expect.objectContaining({ projectId: projectA }),
    ]);
  });

  it('refuses to drain a later event before the earlier event in the same turn', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    const prompt = await gateway.handleExchangeEvent(event(), bindingSecret);
    const stop = await gateway.handleExchangeEvent(
      event({
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        bridgeRequestId: 'stop-1',
        stopHookActive: false,
        payload: 'answer',
      }),
      bindingSecret,
    );

    expect(gateway.drainInboxEvent(stop.inboxId as string)).toBe('deferred-order');
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_sources')?.n).toBe(0);
    expect(gateway.drainInboxEvent(prompt.inboxId as string)).toBe('committed');
    expect(gateway.drainInboxEvent(stop.inboxId as string)).toBe('committed');

    const kinds = db
      .all<{ revision_kind: string }>(
        'SELECT revision_kind FROM se_source_revisions ORDER BY revision_seq',
      )
      .map((row) => row.revision_kind);
    expect(kinds).toEqual(['USER_PROMPT_SUBMITTED', 'ASSISTANT_STOP_OBSERVED']);
  });

  it('replays the exact frozen Context content without rebuilding it', async () => {
    const context = new FrozenContextPort();
    gateway = buildGateway(new AgentRuntime(new SqliteAgentRuntimeRepository(db), context, 1500));
    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId });
    const request = {
      agentType: 'codex' as const,
      codexInstallationId: 'codex-installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'turn-1',
      taskText: 'prompt',
      projectHint: { cwd: '/work/a' },
    };

    const first = await gateway.handleContextDelivery(request, bindingSecret);
    const replay = await gateway.handleContextDelivery(request, bindingSecret);

    expect(first.contextText).toBe('frozen-context');
    expect(replay).toMatchObject({ runId: first.runId, contextText: 'frozen-context' });
    expect(context.builds).toBe(1);
    expect(context.requests).toEqual([
      expect.objectContaining({
        userId: expect.any(String),
        projectId: projectA,
        connectorInstallationId: 'codex-installation-1',
        agentSessionGeneration: 1,
        taskText: 'prompt',
        currentCwd: '/work/a',
        deletionGenerationObserved: 0,
      }),
    ]);
  });

  it('blocks duplicate Context exchange after the Agent switch is disabled', async () => {
    const context = new FrozenContextPort();
    gateway = buildGateway(new AgentRuntime(new SqliteAgentRuntimeRepository(db), context, 1500));
    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId });
    const request = {
      agentType: 'codex' as const,
      codexInstallationId: 'codex-installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'turn-disabled-replay',
      taskText: 'prompt',
      projectHint: null,
    };
    expect((await gateway.handleContextDelivery(request, bindingSecret)).outcome).toBe(
      'DELIVERED',
    );

    userControl.setAgentConnectionPreference(registrationId, 'disabled');
    gateway.handlePreferenceDisabled(registrationId);
    const blocked = await gateway.handleContextDelivery(request, bindingSecret);

    expect(blocked).toMatchObject({ outcome: 'AGENT_DISABLED', contextText: null, runId: null });
    expect(context.builds).toBe(1);
  });

  it('does not commit a Context build that finishes after its turn is deleted', async () => {
    const context = new DeferredContextPort();
    runtime = new AgentRuntime(new SqliteAgentRuntimeRepository(db), context, 1500);
    gateway = buildGateway(runtime);
    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId });
    dataLifecycle.attachLifecycle({
      participants: [new ConnectorCaptureLifecycle(inbox, turns), runtime, sourceEvidence],
      sourceResolution: sourceEvidence,
      retryPolicy: TEST_DELETION_RETRY_POLICY,
      claimLeaseMs: 30_000,
    });
    const request = {
      agentType: 'codex' as const,
      codexInstallationId: 'codex-installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'turn-delete-during-context-build',
      taskText: 'prompt',
      projectHint: null,
    };

    const pending = gateway.handleContextDelivery(request, bindingSecret);
    await context.started;
    const turn = turns.find({
      agentRegistrationId: registrationId,
      connectorInstallationId: 'codex-installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: request.nativeTurnId,
    });
    expect(turn).not.toBeNull();
    directCommit(turn as ReturnType<typeof beginDirectTurn>);
    deleteDirectSource({
      turnId: turn?.turnId as string,
      agentRegistrationId: registrationId,
      connectorInstallationId: 'codex-installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: request.nativeTurnId,
      projectId: projectA,
    });
    context.finish();

    await expect(pending).resolves.toMatchObject({
      outcome: 'DISCARDED_DELETED_GENERATION',
      contextText: null,
      runId: null,
    });
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ar_run_coordination_records')?.n).toBe(0);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ar_context_delivery_results')?.n).toBe(0);
  });

  it('does not commit a Context build that finishes after the Agent switch closes the turn', async () => {
    const context = new DeferredContextPort();
    gateway = buildGateway(
      new AgentRuntime(new SqliteAgentRuntimeRepository(db), context, 1500),
    );
    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId });
    const request = {
      agentType: 'codex' as const,
      codexInstallationId: 'codex-installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'turn-disable-during-context-build',
      taskText: 'prompt',
      projectHint: null,
    };

    const pending = gateway.handleContextDelivery(request, bindingSecret);
    await context.started;
    userControl.setAgentConnectionPreference(registrationId, 'disabled');
    gateway.handlePreferenceDisabled(registrationId);
    context.finish();

    await expect(pending).resolves.toMatchObject({
      outcome: 'AGENT_DISABLED',
      contextText: null,
      runId: null,
    });
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ar_run_coordination_records')?.n).toBe(0);
  });

  it('lets an already-started Context build finish after prospective permission revocation', async () => {
    const context = new DeferredContextPort();
    gateway = buildGateway(
      new AgentRuntime(new SqliteAgentRuntimeRepository(db), context, 1500),
    );
    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId });
    const pending = gateway.handleContextDelivery(
      {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'session-1',
        nativeTurnId: 'turn-revoke-during-context-build',
        taskText: 'prompt',
        projectHint: null,
      },
      bindingSecret,
    );
    await context.started;
    revokeEveryGrantOfKind(dataLifecycle, 'CONTEXT_DELIVERY');
    context.finish();

    await expect(pending).resolves.toMatchObject({
      outcome: 'DELIVERED',
      contextText: 'deferred-context',
      runId: expect.any(String),
    });
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ar_run_coordination_records')?.n).toBe(1);
  });

  it('does not rebuild a deleted turn under the same native identity', async () => {
    const context = new FrozenContextPort();
    runtime = new AgentRuntime(new SqliteAgentRuntimeRepository(db), context, 1500);
    gateway = buildGateway(runtime);
    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId });
    dataLifecycle.attachLifecycle({
      participants: [new ConnectorCaptureLifecycle(inbox, turns), runtime, sourceEvidence],
      sourceResolution: sourceEvidence,
      retryPolicy: TEST_DELETION_RETRY_POLICY,
      claimLeaseMs: 30_000,
    });
    const request = {
      agentType: 'codex' as const,
      codexInstallationId: 'codex-installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'turn-1',
      taskText: 'prompt',
      projectHint: { cwd: '/work/a' },
    };

    await gateway.handleContextDelivery(request, bindingSecret);
    const turn = turns.find({
      agentRegistrationId: registrationId,
      connectorInstallationId: 'codex-installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'turn-1',
    });
    expect(turn).not.toBeNull();
    directCommit(turn as ReturnType<typeof beginDirectTurn>);
    deleteDirectSource({
      turnId: turn?.turnId as string,
      agentRegistrationId: registrationId,
      connectorInstallationId: 'codex-installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'turn-1',
      projectId: projectA,
    });
    const replay = await gateway.handleContextDelivery(request, bindingSecret);

    expect(replay.outcome).toBe('DISCARDED_DELETED_GENERATION');
    expect(replay.runId).toBeNull();
    expect(context.builds).toBe(1);
  });

  it('has SourceEvidence recompute the payload digest instead of trusting Inbox metadata', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    const accepted = await gateway.handleExchangeEvent(event(), bindingSecret);
    db.run(
      "UPDATE lag_connector_inbox SET payload_sha256 = 'sha256:wrong' WHERE inbox_id = ?",
      accepted.inboxId as string,
    );

    expect(() => gateway.drainInboxEvent(accepted.inboxId as string)).toThrowError(
      expect.objectContaining({ code: 'SOURCE_EVIDENCE_STATE_CORRUPT' }),
    );
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_content_objects')?.n).toBe(0);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_sources')?.n).toBe(0);
  });

  it('makes SourceEvidence atomic even when called without the gateway transaction', () => {
    const turn = beginDirectTurn('direct-bad-digest');
    expect(() =>
      directCommit(turn, { payloadSha256: 'sha256:wrong' }),
    ).toThrowError(expect.objectContaining({ code: 'SOURCE_EVIDENCE_STATE_CORRUPT' }));

    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_sources')?.n).toBe(0);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_content_objects')?.n).toBe(0);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_source_revisions')?.n).toBe(0);
  });

  it('makes SourceEvidence itself idempotent for an exact event replay', () => {
    const turn = beginDirectTurn('direct-source-idempotency');
    const first = directCommit(turn);
    const replay = directCommit(turn);

    expect(first.outcome).toBe('COMMITTED');
    expect(replay).toEqual({
      outcome: 'REPLAYED',
      sourceRevisionId: first.sourceRevisionId,
      evidenceId: first.evidenceId,
      evidenceSpanId: first.evidenceSpanId,
      sourceGeneration: first.sourceGeneration,
    });
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_sources')?.n).toBe(1);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_content_objects')?.n).toBe(1);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_source_revisions')?.n).toBe(1);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_evidence')?.n).toBe(1);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_evidence_spans')?.n).toBe(1);
  });

  it('rejects a SourceEvidence identity replay whose content changed', () => {
    const turn = beginDirectTurn('direct-source-conflict');
    directCommit(turn);

    expect(() =>
      directCommit(turn, {
        payload: 'different prompt',
        payloadSha256: digest('different prompt'),
      }),
    ).toThrowError(expect.objectContaining({ code: 'SOURCE_EVENT_CONFLICT' }));
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_source_revisions')?.n).toBe(1);
  });

  it('refuses to reuse a content object whose stored payload no longer matches its digest', () => {
    const firstTurn = beginDirectTurn('direct-content-owner-1');
    directCommit(firstTurn);
    db.run(
      "UPDATE se_content_objects SET payload = 'corrupt stored payload' WHERE sha256 = ?",
      digest('direct prompt'),
    );
    const secondTurn = beginDirectTurn('direct-content-owner-2');

    expect(() => directCommit(secondTurn)).toThrowError(
      expect.objectContaining({ code: 'SOURCE_EVIDENCE_STATE_CORRUPT' }),
    );
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_sources')?.n).toBe(1);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_source_revisions')?.n).toBe(1);
  });

  it('does not create an assistant-only Source when Stop has no user fragment', () => {
    const turn = beginDirectTurn('direct-stop-without-user');
    expect(() =>
      directCommit(turn, {
        eventIdentityKey: 'direct:stop-without-user',
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        payload: 'assistant only',
        payloadSha256: digest('assistant only'),
        stopCycle: 1,
        stopHookActive: false,
      }),
    ).toThrowError(expect.objectContaining({ code: 'SOURCE_EVIDENCE_SEQUENCE_INVALID' }));

    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_sources')?.n).toBe(0);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_content_objects')?.n).toBe(0);
  });

  it('round-trips the observed Stop hook activity through SourceEvidence', () => {
    const turn = beginDirectTurn('direct-stop-activity');
    directCommit(turn);
    directCommit(turn, {
      eventIdentityKey: 'direct:stop:activity',
      acceptanceSeq: 2,
      eventKind: 'ASSISTANT_STOP_OBSERVED',
      payload: 'answer',
      payloadSha256: digest('answer'),
      stopCycle: 1,
      stopHookActive: false,
    });

    expect(sourceEvidence.findCommittedEvent('direct:stop:activity')?.stopHookActive).toBe(false);
  });

  it('does not let two SourceEvidence events claim the same Stop cycle', () => {
    const turn = beginDirectTurn('direct-stop-cycle-owner');
    directCommit(turn);
    directCommit(turn, {
      eventIdentityKey: 'direct:stop:cycle:one',
      acceptanceSeq: 2,
      eventKind: 'ASSISTANT_STOP_OBSERVED',
      payload: 'first answer',
      payloadSha256: digest('first answer'),
      stopCycle: 1,
      stopHookActive: false,
    });

    expect(() =>
      directCommit(turn, {
        eventIdentityKey: 'direct:stop:cycle:duplicate',
        acceptanceSeq: 3,
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        payload: 'second answer',
        payloadSha256: digest('second answer'),
        stopCycle: 1,
        stopHookActive: false,
      }),
    ).toThrowError(expect.objectContaining({ code: 'SOURCE_EVENT_CONFLICT' }));
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_source_revisions')?.n).toBe(2);
  });

  it('never resurrects the exact canonical turn after its tombstone', () => {
    const turn = beginDirectTurn('direct-deleted-turn');
    directCommit(turn);
    dataLifecycle.attachLifecycle({
      participants: [new ConnectorCaptureLifecycle(inbox, turns), runtime, sourceEvidence],
      sourceResolution: sourceEvidence,
      retryPolicy: TEST_DELETION_RETRY_POLICY,
      claimLeaseMs: 30_000,
    });
    expect(
      (() => {
        const source = new SqliteSourceEvidenceRepository(db).findConversationSource(
          sourceTargetKey(turn),
        );
        if (source === null) {
          throw new Error('committed conversation source is missing');
        }
        return dataLifecycle.requestDeleteSource(source.sourceId).completed;
      })(),
    ).toBe(true);

    expect(() =>
      directCommit(turn, {
        eventIdentityKey: 'direct:deleted:replay',
        acceptanceSeq: 2,
        payload: 'must not return',
        payloadSha256: digest('must not return'),
      }),
    ).toThrowError(expect.objectContaining({ code: 'SOURCE_EVIDENCE_TURN_DELETED' }));
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_sources')?.n).toBe(0);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_content_objects')?.n).toBe(0);
  });

  it('rolls back a newly inserted content object when revision commit fails', () => {
    const turn = beginDirectTurn('direct-revision-rollback');
    directCommit(turn);
    directCommit(turn, {
      eventIdentityKey: 'direct:stop:one',
      acceptanceSeq: 2,
      eventKind: 'ASSISTANT_STOP_OBSERVED',
      payload: 'first answer',
      payloadSha256: digest('first answer'),
      stopCycle: 1,
      stopHookActive: false,
    });
    const before = db.get<{ sources: number; contents: number; revisions: number }>(
      `SELECT
         (SELECT COUNT(*) FROM se_sources) AS sources,
         (SELECT COUNT(*) FROM se_content_objects) AS contents,
         (SELECT COUNT(*) FROM se_source_revisions) AS revisions`,
    );

    expect(() =>
      directCommit(turn, {
        eventIdentityKey: 'direct:stop:duplicate-sequence',
        acceptanceSeq: 2,
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        payload: 'must roll back',
        payloadSha256: digest('must roll back'),
        stopCycle: 2,
        stopHookActive: false,
      }),
    ).toThrow();
    expect(
      db.get<{ sources: number; contents: number; revisions: number }>(
        `SELECT
           (SELECT COUNT(*) FROM se_sources) AS sources,
           (SELECT COUNT(*) FROM se_content_objects) AS contents,
           (SELECT COUNT(*) FROM se_source_revisions) AS revisions`,
      ),
    ).toEqual(before);
    expect(
      db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM se_content_objects WHERE payload = 'must roll back'",
      )?.n,
    ).toBe(0);
  });

  it('closes the native turn on SessionEnd so a later Stop is stale', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    const prompt = await gateway.handleExchangeEvent(event(), bindingSecret);
    gateway.drainInboxEvent(prompt.inboxId as string);

    expect(
      gateway.handleSessionEnded({
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'session-1',
        reason: 'other',
      }).outcome,
    ).toBe('ENDED');
    const stop = await gateway.handleExchangeEvent(
      event({
        eventKind: 'ASSISTANT_STOP_OBSERVED',
        bridgeRequestId: 'after-end',
        stopHookActive: false,
        payload: 'late answer',
      }),
      bindingSecret,
    );
    expect(stop.outcome).toBe('STALE_AGENT_SESSION');
  });

  it('replays the current frozen pack for compact without a second build', async () => {
    const context = new FrozenContextPort();
    gateway = buildGateway(new AgentRuntime(new SqliteAgentRuntimeRepository(db), context, 1500));
    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId });
    await gateway.handleContextDelivery(
      {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'session-1',
        nativeTurnId: 'turn-1',
        taskText: 'prompt',
        projectHint: { cwd: '/work/a' },
      },
      bindingSecret,
    );

    const compact = await gateway.handleContextReplay(
      {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'session-1',
      },
      bindingSecret,
    );
    expect(compact).toMatchObject({
      outcome: 'DELIVERED',
      contextText: 'frozen-context',
      contextPackIdentity: 'pack-1',
    });
    expect(context.builds).toBe(1);
  });
});
