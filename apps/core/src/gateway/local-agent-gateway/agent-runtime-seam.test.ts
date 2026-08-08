import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AGENT_BINDING_CREDENTIAL_SERVICE } from '@sapilume/contracts/connector-contract';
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
import { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import {
  type ContextPort,
} from '../../modules/context/context-contract.js';
import { DeterministicContextPort } from '../../test-support/deterministic-context.js';
import { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import { sourceTargetKey } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import type { DataUseKind } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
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


const TEST_DELETION_RETRY_POLICY = { maxAttempts: 5, delayMs: () => 1 } as const;

function sha256(payload: string): string {
  return `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`;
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

class SlowContextPort extends DeterministicContextPort {
  override prepare(): Promise<never> {
    return new Promise(() => undefined); // never resolves
  }
}

class BlockingContextPort extends DeterministicContextPort {
  override prepare(request: Parameters<DeterministicContextPort['prepare']>[0]) {
    const releaseAt = performance.now() + 80;
    while (performance.now() < releaseAt) {
      // Reproduce the synchronous better-sqlite3/CPU production failure mode.
    }
    return super.prepare(request);
  }
}

class InvalidContextPort extends DeterministicContextPort {
  override prepare(): never {
    throw new Error('invalid deterministic Context result');
  }
}

describe('AgentRuntime bounded context seam', () => {
  let dir: string;
  let db: SqliteDatabase;
  let userControl: UserControl;
  let dataLifecycle: DataLifecycle;
  let credentials: SecureCredentialStore;
  let gateway: LocalAgentGateway;
  let registrationId: string;
  let bindingSecret: string;
  let projectId: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-runtime-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    userControl = new UserControl(new SqliteUserControlRepository(db));
    dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    credentials = new InMemorySecureCredentialStore();
    gateway = createGateway(new DeterministicContextPort());
    await gateway.syncCatalog({ initialDeploymentSync: true });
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

  function contextRequest() {
    return {
      agentType: 'codex' as const,
      codexInstallationId: 'codex-installation-1',
      nativeSessionId: 'native-session-1',
      nativeTurnId: 'turn-1',
      taskText: 'the current prompt',
      projectHint: { cwd: '/Users/alice/work' },
    };
  }

  function runRecordCount(): number {
    return db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ar_run_coordination_records')?.n ?? -1;
  }

  function deliveryResultCount(): number {
    return db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ar_context_delivery_results')?.n ?? -1;
  }

  function createGateway(context: ContextPort): LocalAgentGateway {
    const sourceEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(db),
      dataLifecycle,
    );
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
      inbox: new SqliteConnectorInboxRepository(db),
      turns: new ConnectorTurns(new SqliteConnectorTurnRepository(db)),
      sourceEvidence,
      sourceIngestion: new SourceIngestion(sourceEvidence),
      dataLifecycle,
      limits: { inboxMaxPendingEvents: 1000, inboxMaxPendingPayloadBytes: 32 * 1024 * 1024 },
      claimLeaseMs: 30_000,
      agentRuntime: new AgentRuntime(new SqliteAgentRuntimeRepository(db), context, 50),
      database: db,
    });
  }

  it('creates a coordination record with an honest empty delivery when context is granted', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId });

    const response = await gateway.handleContextDelivery(contextRequest(), bindingSecret);

    expect(response).toMatchObject({
      outcome: 'DELIVERED_EMPTY',
      contextText: '',
    });
    expect(response.runId).toEqual(expect.any(String));
    const run = db.get<{ state: string; observability: string }>(
      'SELECT state, observability FROM ar_run_coordination_records WHERE run_id = ?',
      response.runId as string,
    );
    expect(run).toEqual({ state: 'OPEN', observability: 'OBSERVABLE' });
  });

  it('removes transient Context coordination when SessionEnd closes the canonical turn', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId });
    await gateway.handleContextDelivery(contextRequest(), bindingSecret);
    expect(runRecordCount()).toBe(1);

    expect(
      gateway.handleSessionEnded({
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'native-session-1',
        reason: 'normal shutdown',
      }),
    ).toMatchObject({ outcome: 'ENDED' });
    expect(runRecordCount()).toBe(0);
    expect(
      db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ar_context_delivery_results')?.n,
    ).toBe(0);
    expect(
      db.get<{ state: string }>(
        `SELECT state FROM lag_connector_turns
         WHERE native_session_id = 'native-session-1' AND native_turn_id = 'turn-1'`,
      )?.state,
    ).toBe('ENDED');
  });

  it('purges the previous turn when another turn starts in the same native session', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId });
    const first = await gateway.handleContextDelivery(contextRequest(), bindingSecret);
    expect(runRecordCount()).toBe(1);

    const second = await gateway.handleContextDelivery(
      { ...contextRequest(), nativeTurnId: 'turn-2', taskText: 'next prompt' },
      bindingSecret,
    );

    expect(second.runId).not.toBe(first.runId);
    expect(runRecordCount()).toBe(1);
    expect(
      db.all<{ native_turn_id: string }>(
        'SELECT native_turn_id FROM ar_run_coordination_records',
      ),
    ).toEqual([{ native_turn_id: 'turn-2' }]);
    expect(
      db.get<{ state: string }>(
        "SELECT state FROM lag_connector_turns WHERE native_turn_id = 'turn-1'",
      )?.state,
    ).toBe('ENDED');
  });

  it('creates no persistent turn metadata when context is not granted', async () => {
    const response = await gateway.handleContextDelivery(contextRequest(), bindingSecret);

    expect(response).toMatchObject({ outcome: 'NOT_ELIGIBLE', contextText: null, runId: null });
    expect(runRecordCount()).toBe(0);
  });

  it('creates nothing when both capture and context are off, even for events', async () => {
    const preflight = await gateway.handleExchangePreflight(
      {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'native-session-1',
        eventKind: 'USER_PROMPT_SUBMITTED',
        nativeTurnId: 'turn-1',
        projectHint: { cwd: '/Users/alice/work' },
      },
      bindingSecret,
    );
    expect(preflight.outcome).toBe('DATA_USE_DENIED');

    const event = await gateway.handleExchangeEvent(
      {
        schemaVersion: 1,
        connectorType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'native-session-1',
        nativeTurnId: 'turn-1',
        eventKind: 'USER_PROMPT_SUBMITTED',
        bridgeRequestId: 'bridge-request-1',
        stopHookActive: null,
        projectHint: { cwd: '/Users/alice/work' },
        payload: 'content that must not persist',
        occurredAtMs: null,
        capturedAtMs: Date.now(),
      },
      bindingSecret,
    );
    expect(event.outcome).toBe('DATA_USE_DENIED');

    const contextResponse = await gateway.handleContextDelivery(contextRequest(), bindingSecret);
    expect(contextResponse.outcome).toBe('NOT_ELIGIBLE');

    expect(runRecordCount()).toBe(0);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM lag_connector_inbox')?.n).toBe(0);
    expect(
      JSON.stringify(db.all('SELECT * FROM ar_run_coordination_records')),
    ).not.toContain('turn-1');
  });

  it('keeps capture-only turns out of AgentRuntime entirely', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    const event = await gateway.handleExchangeEvent(
      {
        schemaVersion: 1,
        connectorType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'native-session-1',
        nativeTurnId: 'turn-1',
        eventKind: 'USER_PROMPT_SUBMITTED',
        bridgeRequestId: 'bridge-request-1',
        stopHookActive: null,
        projectHint: { cwd: '/Users/alice/work' },
        payload: 'captured but not coordinated',
        occurredAtMs: null,
        capturedAtMs: Date.now(),
      },
      bindingSecret,
    );
    expect(event.outcome).toBe('ACCEPTED');
    expect(runRecordCount()).toBe(0);
  });

  it('fails open with TIMEOUT when the context build exceeds the budget', async () => {
    const slowGateway = createGateway(new SlowContextPort());
    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId });

    const response = await slowGateway.handleContextDelivery(contextRequest(), bindingSecret);

    expect(response).toMatchObject({ outcome: 'TIMEOUT', contextText: null });
    const delivery = db.get<{ outcome: string }>(
      'SELECT outcome FROM ar_context_delivery_results WHERE run_id = ?',
      response.runId as string,
    );
    expect(delivery?.outcome).toBe('TIMEOUT');
  });

  it('discards a synchronous Context result that returns after the absolute deadline', async () => {
    const blockingGateway = createGateway(new BlockingContextPort());
    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId });

    const response = await blockingGateway.handleContextDelivery(contextRequest(), bindingSecret);

    expect(response).toMatchObject({ outcome: 'TIMEOUT', contextText: null });
    expect(db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM ct_context_packs',
    )?.n).toBe(0);
    expect(db.get<{ outcome: string }>(
      'SELECT outcome FROM ar_context_delivery_results WHERE run_id = ?',
      response.runId as string,
    )?.outcome).toBe('TIMEOUT');
  });

  it('rejects an invalid Context owner result before persisting coordination state', async () => {
    const invalidGateway = createGateway(new InvalidContextPort());
    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId });

    await expect(
      invalidGateway.handleContextDelivery(contextRequest(), bindingSecret),
    ).rejects.toMatchObject({ code: 'AGENT_RUNTIME_STATE_CORRUPT' });

    expect(runRecordCount()).toBe(0);
    expect(deliveryResultCount()).toBe(0);
  });

  it('rejects a persisted delivery receipt whose outcome and pack identity disagree', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId });
    const response = await gateway.handleContextDelivery(contextRequest(), bindingSecret);
    expect(() =>
      db.run(
        'UPDATE ar_context_delivery_results SET outcome = ? WHERE run_id = ?',
        'TIMEOUT',
        response.runId as string,
      ),
    ).toThrow('invalid ContextDelivery result state');

    // Simulate a database created before migration 0015 so the adapter's
    // read boundary remains independently covered.
    db.exec('DROP TRIGGER ar_context_delivery_state_contract_update');
    db.run(
      'UPDATE ar_context_delivery_results SET outcome = ? WHERE run_id = ?',
      'TIMEOUT',
      response.runId as string,
    );

    await expect(
      gateway.handleContextDelivery(contextRequest(), bindingSecret),
    ).rejects.toMatchObject({ code: 'AGENT_RUNTIME_STATE_CORRUPT' });
  });

  it('returns the frozen result on a repeated request for the same turn', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId });
    const first = await gateway.handleContextDelivery(contextRequest(), bindingSecret);
    const second = await gateway.handleContextDelivery(contextRequest(), bindingSecret);

    expect(second.runId).toBe(first.runId);
    expect(runRecordCount()).toBe(1);
  });

  it('does not build new context on a compact lifecycle event', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId });
    await gateway.handleBootstrapHandshake({
      agentType: 'codex',
      codexInstallationId: 'codex-installation-1',
      nativeSessionId: 'native-session-1',
      sessionStartSource: 'compact',
    });

    // A compact reconcile never triggers a context build or a new record.
    expect(runRecordCount()).toBe(0);
  });

  it('returns the honest RunStop capability limitation for a Codex turn', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId });
    const response = await gateway.handleContextDelivery(contextRequest(), bindingSecret);
    const runId = response.runId as string;

    const runtime = new AgentRuntime(
      new SqliteAgentRuntimeRepository(db),
      new DeterministicContextPort(),
      50,
    );
    const stop = runtime.requestRunStop(runId);

    expect(stop.outcome).toBe('UNSUPPORTED_BY_CONNECTOR');
    const stored = db.get<{ run_stop_result: string }>(
      'SELECT run_stop_result FROM ar_run_coordination_records WHERE run_id = ?',
      runId,
    );
    expect(stored?.run_stop_result).toBe('UNSUPPORTED_BY_CONNECTOR');
  });

  it('accepts the event and creates the coordination record when both uses are granted', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId });

    const event = await gateway.handleExchangeEvent(
      {
        schemaVersion: 1,
        connectorType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'native-session-1',
        nativeTurnId: 'turn-1',
        eventKind: 'USER_PROMPT_SUBMITTED',
        bridgeRequestId: 'bridge-request-1',
        stopHookActive: null,
        projectHint: { cwd: '/Users/alice/work' },
        payload: 'captured and coordinated',
        occurredAtMs: null,
        capturedAtMs: Date.now(),
      },
      bindingSecret,
    );
    expect(event.outcome).toBe('ACCEPTED');

    const contextResponse = await gateway.handleContextDelivery(contextRequest(), bindingSecret);
    expect(contextResponse.outcome).toBe('DELIVERED_EMPTY');
    expect(contextResponse.runId).toEqual(expect.any(String));
    expect(runRecordCount()).toBe(1);
  });

  it('snapshots the permission generation at turn start', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId });
    const granted = dataLifecycle.checkEligibility({
      useKind: 'CONTEXT_DELIVERY',
      scope: {
        userId: userControl.getState().userId,
        agentRegistrationId: null,
        projectId: null,
        sourceId: null,
        operationId: null,
        processingLocation: null,
        providerId: null,
        profileGeneration: null,
      },
    });
    const response = await gateway.handleContextDelivery(contextRequest(), bindingSecret);

    const run = db.get<{ context_permission_generation: number }>(
      'SELECT context_permission_generation FROM ar_run_coordination_records WHERE run_id = ?',
      response.runId as string,
    );
    expect(run?.context_permission_generation).toBe(granted.generation);
  });

  it('returns the frozen result for a replay after revocation', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId });
    const first = await gateway.handleContextDelivery(contextRequest(), bindingSecret);
    expect(first.outcome).toBe('DELIVERED_EMPTY');

    revokeEveryGrantOfKind(dataLifecycle, 'CONTEXT_DELIVERY');
    const replay = await gateway.handleContextDelivery(contextRequest(), bindingSecret);
    expect(replay).toMatchObject({ outcome: 'DELIVERED_EMPTY', runId: first.runId });
  });

  it('propagates source deletion to coordination records', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId });
    await gateway.handleContextDelivery(contextRequest(), bindingSecret);
    expect(runRecordCount()).toBe(1);

    const runtime = new AgentRuntime(new SqliteAgentRuntimeRepository(db), new DeterministicContextPort(), 50);
    const evidence = new SourceEvidence(new SqliteSourceEvidenceRepository(db), dataLifecycle);
    dataLifecycle.attachLifecycle({
      participants: [
        new ConnectorCaptureLifecycle(
          new SqliteConnectorInboxRepository(db),
          new ConnectorTurns(new SqliteConnectorTurnRepository(db)),
        ),
        runtime,
        evidence,
      ],
      sourceResolution: evidence,
      retryPolicy: TEST_DELETION_RETRY_POLICY,
      claimLeaseMs: 30_000,
    });
    const turnId = db.get<{ turn_id: string }>(
      "SELECT turn_id FROM lag_connector_turns WHERE native_session_id = 'native-session-1' AND native_turn_id = 'turn-1'",
    )?.turn_id;
    expect(turnId).toBeDefined();
    // The canonical source exists once the turn's capture commits; the
    // SOURCE_ID delete then names it.
    evidence.captureConversation({
      turnId: turnId as string,
      agentRegistrationId: registrationId,
      connectorInstallationId: 'codex-installation-1',
      nativeSessionId: 'native-session-1',
      nativeTurnId: 'turn-1',
      projectId,
      eventIdentityKey: `seam:${turnId as string}:user`,
      acceptanceSeq: 1,
      agentSessionGeneration: 1,
      eventKind: 'USER_PROMPT_SUBMITTED',
      payload: 'seam prompt',
      payloadSha256: sha256('seam prompt'),
      stopCycle: null,
      stopHookActive: null,
      permissionGeneration: 1,
      deletionGenerationObserved: 0,
      occurredAtMs: null,
      capturedAtMs: 10,
      receivedAtMs: 20,
    });
    const source = new SqliteSourceEvidenceRepository(db).findConversationSource(
      sourceTargetKey({
        turnId: turnId as string,
        agentRegistrationId: registrationId,
        connectorInstallationId: 'codex-installation-1',
        nativeSessionId: 'native-session-1',
        nativeTurnId: 'turn-1',
        projectId,
      }),
    );
    if (source === null) {
      throw new Error('committed conversation source is missing');
    }
    dataLifecycle.requestDeleteSource(source.sourceId);
    expect(runRecordCount()).toBe(0);
    expect(
      db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ar_context_delivery_results')?.n,
    ).toBe(0);
  });
});
