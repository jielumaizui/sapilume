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
import { SqliteDataLifecycleRepository } from '../../adapters/sqlite/data-lifecycle-repository.js';
import { SqliteDurableJobRepository } from '../../adapters/sqlite/durable-job-repository.js';
import { SqliteSourceEvidenceRepository } from '../../adapters/sqlite/source-evidence-repository.js';
import { SqliteUserControlRepository } from '../../adapters/sqlite/user-control-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import {
  EmptyContextPort,
  type ContextPort,
} from '../../modules/agent-runtime/agent-runtime-contract.js';
import { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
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

const DETECTED: CodexProbeResult = {
  cli: { version: '0.142.0', error: null },
  desktop: { version: null, error: null },
  ideExtensionDetected: false,
  codexInstallationId: 'codex-installation-1',
};

const PLUGIN_INSTALLED: CodexPluginStatus = {
  marketplaceRegistered: true,
  pluginInstalled: true,
  pluginEnabled: true,
  installedVersion: '0.1.0',
  mcpServerConfigured: true,
  error: null,
};

class SlowContextPort implements ContextPort {
  buildContextPack(): Promise<never> {
    return new Promise(() => undefined); // never resolves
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
  let contextPort: ContextPort;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-runtime-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    userControl = new UserControl(new SqliteUserControlRepository(db));
    dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    credentials = new InMemorySecureCredentialStore();
    contextPort = new EmptyContextPort();
    const sourceEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(db),
      dataLifecycle,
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
      dataUsesProvider: () => dataLifecycle.getPermissions(),
      inbox: new SqliteConnectorInboxRepository(db),
      jobs: new SqliteDurableJobRepository(db),
      sourceEvidence,
      dataLifecycle,
      limits: { inboxMaxPendingEvents: 1000, inboxMaxPendingPayloadBytes: 32 * 1024 * 1024 },
      agentRuntime: new AgentRuntime(new SqliteAgentRuntimeRepository(db), contextPort, 50),
      database: db,
    });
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
    const projectId = userControl.createProject('Alpha').projectId;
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
      projectHint: { cwd: '/Users/alice/work' },
    };
  }

  function runRecordCount(): number {
    return db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ar_run_coordination_records')?.n ?? -1;
  }

  it('creates a coordination record with an honest empty delivery when context is granted', async () => {
    dataLifecycle.grantUse('CONTEXT_DELIVERY');

    const response = await gateway.handleContextDelivery(contextRequest(), bindingSecret);

    expect(response).toMatchObject({
      outcome: 'EMPTY_NO_CONSUMER',
      contextText: null,
    });
    expect(response.runId).toEqual(expect.any(String));
    const run = db.get<{ state: string; observability: string }>(
      'SELECT state, observability FROM ar_run_coordination_records WHERE run_id = ?',
      response.runId as string,
    );
    expect(run).toEqual({ state: 'OPEN', observability: 'OBSERVABLE' });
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
    dataLifecycle.grantUse('NEW_CONVERSATION_CAPTURE');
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
    const slowGateway = new LocalAgentGateway({
      userControl,
      probes: {
        codex: {
          installation: { probeCodex: () => Promise.resolve(DETECTED) },
          plugin: { probeCodexPlugin: () => Promise.resolve(PLUGIN_INSTALLED) },
        },
      },
      sessions: new SqliteAgentSessionRepository(db),
      credentials,
      dataUsesProvider: () => dataLifecycle.getPermissions(),
      inbox: new SqliteConnectorInboxRepository(db),
      jobs: new SqliteDurableJobRepository(db),
      sourceEvidence: new SourceEvidence(new SqliteSourceEvidenceRepository(db), dataLifecycle),
      dataLifecycle,
      limits: { inboxMaxPendingEvents: 1000, inboxMaxPendingPayloadBytes: 32 * 1024 * 1024 },
      agentRuntime: new AgentRuntime(new SqliteAgentRuntimeRepository(db), new SlowContextPort(), 50),
      database: db,
    });
    dataLifecycle.grantUse('CONTEXT_DELIVERY');

    const response = await slowGateway.handleContextDelivery(contextRequest(), bindingSecret);

    expect(response).toMatchObject({ outcome: 'TIMEOUT', contextText: null });
    const delivery = db.get<{ outcome: string }>(
      'SELECT outcome FROM ar_context_delivery_results WHERE run_id = ?',
      response.runId as string,
    );
    expect(delivery?.outcome).toBe('TIMEOUT');
  });

  it('returns the frozen result on a repeated request for the same turn', async () => {
    dataLifecycle.grantUse('CONTEXT_DELIVERY');
    const first = await gateway.handleContextDelivery(contextRequest(), bindingSecret);
    const second = await gateway.handleContextDelivery(contextRequest(), bindingSecret);

    expect(second.runId).toBe(first.runId);
    expect(runRecordCount()).toBe(1);
  });

  it('does not build new context on a compact lifecycle event', async () => {
    dataLifecycle.grantUse('CONTEXT_DELIVERY');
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
    dataLifecycle.grantUse('CONTEXT_DELIVERY');
    const response = await gateway.handleContextDelivery(contextRequest(), bindingSecret);
    const runId = response.runId as string;

    const runtime = new AgentRuntime(
      new SqliteAgentRuntimeRepository(db),
      new EmptyContextPort(),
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
    dataLifecycle.grantUse('NEW_CONVERSATION_CAPTURE');
    dataLifecycle.grantUse('CONTEXT_DELIVERY');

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
    expect(contextResponse.outcome).toBe('EMPTY_NO_CONSUMER');
    expect(contextResponse.runId).toEqual(expect.any(String));
    expect(runRecordCount()).toBe(1);
  });

  it('snapshots the permission generation at turn start', async () => {
    dataLifecycle.grantUse('CONTEXT_DELIVERY');
    const granted = dataLifecycle.checkEligibility('CONTEXT_DELIVERY');
    const response = await gateway.handleContextDelivery(contextRequest(), bindingSecret);

    const run = db.get<{ context_permission_generation: number }>(
      'SELECT context_permission_generation FROM ar_run_coordination_records WHERE run_id = ?',
      response.runId as string,
    );
    expect(run?.context_permission_generation).toBe(granted.generation);
  });

  it('returns the frozen result for a replay after revocation', async () => {
    dataLifecycle.grantUse('CONTEXT_DELIVERY');
    const first = await gateway.handleContextDelivery(contextRequest(), bindingSecret);
    expect(first.outcome).toBe('EMPTY_NO_CONSUMER');

    dataLifecycle.revokeUse('CONTEXT_DELIVERY');
    const replay = await gateway.handleContextDelivery(contextRequest(), bindingSecret);
    expect(replay).toMatchObject({ outcome: 'EMPTY_NO_CONSUMER', runId: first.runId });
  });

  it('propagates source deletion to coordination records', async () => {
    dataLifecycle.grantUse('CONTEXT_DELIVERY');
    const response = await gateway.handleContextDelivery(contextRequest(), bindingSecret);
    expect(runRecordCount()).toBe(1);

    const runtime = new AgentRuntime(new SqliteAgentRuntimeRepository(db), new EmptyContextPort(), 50);
    const evidence = new SourceEvidence(new SqliteSourceEvidenceRepository(db), dataLifecycle);
    dataLifecycle.attachLifecycle([gateway, runtime, evidence], evidence);
    dataLifecycle.requestDeleteSource(registrationId, 'native-session-1');
    expect(runRecordCount()).toBe(0);
    expect(
      db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ar_context_delivery_results')?.n,
    ).toBe(0);
  });
});
