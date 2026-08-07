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
import { DeterministicContextPort } from '../../test-support/deterministic-context.js';
import { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { SourceIngestion } from '../../application/source-ingestion.js';
import { ConnectorTurns } from '../../modules/connector-turn/connector-turn.js';
import { UserControl } from '../../modules/user-control/user-control.js';
import {
  InMemorySecureCredentialStore,
  type SecureCredentialStore,
} from '../../platform/platform-adapter.js';
import { ActivityLog } from '../../support/activity-log.js';
import { NeedsAttention } from '../../support/needs-attention.js';
import {
  LocalAgentGateway,
  type CodexPluginStatus,
  type CodexProbeResult,
} from './local-agent-gateway.js';


const SECRET_SENTINEL = 'sk-live-secret-sentinel-value';
const PROMPT_SENTINEL = 'please remember my passphrase hunter2';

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

/**
 * Secret/prompt/digest hygiene scan: no user-facing surface (session read
 * model, activity log, needs attention, connector status) may contain the
 * binding secret, prompt content or content digests.
 */
describe('secret and content hygiene scan', () => {
  let dir: string;
  let db: SqliteDatabase;
  let gateway: LocalAgentGateway;
  let userControl: UserControl;
  let dataLifecycle: DataLifecycle;
  let credentials: SecureCredentialStore;
  let activityLog: ActivityLog;
  let needsAttention: NeedsAttention;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-hygiene-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    userControl = new UserControl(new SqliteUserControlRepository(db));
    dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    const sourceEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(db),
      dataLifecycle,
    );
    credentials = new InMemorySecureCredentialStore();
    activityLog = new ActivityLog(db);
    needsAttention = new NeedsAttention(db);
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
      inbox: new SqliteConnectorInboxRepository(db),
      turns: new ConnectorTurns(new SqliteConnectorTurnRepository(db)),
      sourceEvidence,
      sourceIngestion: new SourceIngestion(sourceEvidence),
      dataLifecycle,
      limits: { inboxMaxPendingEvents: 1000, inboxMaxPendingPayloadBytes: 32 * 1024 * 1024 },
      claimLeaseMs: 30_000,
      agentRuntime: new AgentRuntime(new SqliteAgentRuntimeRepository(db), new DeterministicContextPort(), 1500),
      database: db,
    });
    await gateway.syncCatalog({ initialDeploymentSync: true });
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('user-facing surfaces never contain secrets, prompts or digests', async () => {
    const handshake = await gateway.handleBootstrapHandshake({
      agentType: 'codex',
      codexInstallationId: 'codex-installation-1',
      nativeSessionId: 'native-session-1',
      sessionStartSource: 'startup',
    });
    const registrationId = gateway.listAgents()[0]?.agentRegistrationId as string;
    const secret = (await credentials.read(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      handshake.bindingKeychainAccount as string,
    )) as string;

    // Exercise real system paths with sentinel content flowing past them.
    const projectId = userControl.createProject(PROMPT_SENTINEL).projectId;
    userControl.setAgentDefaultProject(registrationId, projectId);
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    const acceptance = await gateway.handleExchangeEvent(
      {
        schemaVersion: 1,
        connectorType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'native-session-1',
        nativeTurnId: 'turn-1',
        eventKind: 'USER_PROMPT_SUBMITTED',
        bridgeRequestId: 'bridge-request-1',
        stopHookActive: null,
        projectHint: null,
        payload: PROMPT_SENTINEL,
        occurredAtMs: null,
        capturedAtMs: Date.now(),
      },
      secret,
    );
    expect(acceptance.outcome).toBe('ACCEPTED');
    await gateway.rebindAgent(registrationId);
    activityLog.record('AGENT_REBOUND', 'agent_registration', registrationId, 'binding revoked');
    needsAttention.open('CONNECTOR_GAP', 'codex', 'CORE_UNREACHABLE ×1');

    // Every surface a user or bridge can read:
    const surfaces = {
      listAgents: gateway.listAgents(),
      connectorStatus: gateway.connectorStatus('codex'),
      activityLog: activityLog.recent(50),
      needsAttention: needsAttention.listOpen(),
    };

    for (const [name, surface] of Object.entries(surfaces)) {
      const serialized = JSON.stringify(surface);
      expect(serialized, name).not.toContain(SECRET_SENTINEL);
      expect(serialized, name).not.toContain(secret);
      expect(serialized, name).not.toContain(PROMPT_SENTINEL);
      expect(serialized, name).not.toContain('sha256:');
    }
  });
});
