import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AGENT_BINDING_CREDENTIAL_SERVICE } from '@sapilume/contracts/connector-contract';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { SqliteAgentRuntimeRepository } from '../../adapters/sqlite/agent-runtime-repository.js';
import { SqliteAgentSessionRepository } from '../../adapters/sqlite/agent-session-repository.js';
import { SqliteDataLifecycleRepository } from '../../adapters/sqlite/data-lifecycle-repository.js';
import { SqliteConnectorInboxRepository } from '../../adapters/sqlite/connector-inbox-repository.js';
import { SqliteConnectorTurnRepository } from '../../adapters/sqlite/connector-turn-repository.js';
import { SqliteSourceEvidenceRepository } from '../../adapters/sqlite/source-evidence-repository.js';
import { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import { DeterministicContextPort } from '../../test-support/deterministic-context.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { SourceIngestion } from '../../application/source-ingestion.js';
import { ConnectorTurns } from '../../modules/connector-turn/connector-turn.js';
import { SqliteUserControlRepository } from '../../adapters/sqlite/user-control-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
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

const HANDSHAKE = {
  agentType: 'codex' as const,
  codexInstallationId: 'codex-installation-1',
  nativeSessionId: 'native-session-1',
  sessionStartSource: 'startup' as const,
};

class ControllableCredentialStore extends InMemorySecureCredentialStore {
  failNextDelete: Error | null = null;

  override delete(service: string, account: string): Promise<void> {
    if (this.failNextDelete !== null) {
      const failure = this.failNextDelete;
      this.failNextDelete = null;
      return Promise.reject(failure);
    }
    return super.delete(service, account);
  }
}

describe('LocalAgentGateway handshake, binding and session recovery', () => {
  let dir: string;
  let db: SqliteDatabase;
  let userControl: UserControl;
  let credentials: ControllableCredentialStore;
  let gateway: LocalAgentGateway;
  let currentPluginStatus: CodexPluginStatus;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-handshake-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    userControl = new UserControl(new SqliteUserControlRepository(db));
    credentials = new ControllableCredentialStore();
    currentPluginStatus = PLUGIN_INSTALLED;
    const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    const sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(db), dataLifecycle);
    gateway = new LocalAgentGateway({
      userControl,
      probes: {
        codex: {
          installation: { probeCodex: () => Promise.resolve(DETECTED) },
          plugin: { probeCodexPlugin: () => Promise.resolve(currentPluginStatus) },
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

  it('establishes a binding and first session generation on the first handshake', async () => {
    const response = await gateway.handleBootstrapHandshake(HANDSHAKE);

    expect(response).toMatchObject({
      outcome: 'CONNECTED',
      reasonCode: null,
      sessionGeneration: 1,
      preference: 'enabled',
    });
    expect(response.bindingKeychainAccount).toEqual(expect.any(String));
    // v9: the handshake never projects a global dataUses copy; scoped
    // eligibility is decided per preflight/exchange by the core.
    expect(response).not.toHaveProperty('dataUses');

    const secret = await credentials.read(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      response.bindingKeychainAccount as string,
    );
    expect(secret).toEqual(expect.any(String));
    expect(gateway.listAgents()[0]?.observed).toMatchObject({ state: 'CONNECTED' });
  });

  it('keeps synthetic non-primary registrations out of every Connector lifecycle path', async () => {
    const fixtureIds = ['fixture-01', 'fixture-02', 'fixture-03', 'fixture-04'];
    for (const fixtureId of fixtureIds) {
      db.run(
        `INSERT INTO uc_agent_registrations
           (agent_registration_id, agent_type, agent_instance_key, created_at_ms, updated_at_ms)
         VALUES (?, 'codex', ?, 1, 1)`,
        `agent-${fixtureId}`,
        fixtureId,
      );
      db.run(
        `INSERT INTO uc_agent_connection_preferences
           (agent_registration_id, preference, updated_at_ms)
         VALUES (?, 'disabled', 1)`,
        `agent-${fixtureId}`,
      );
    }

    await gateway.syncCatalog({ initialDeploymentSync: true });
    const primary = userControl.getPrimaryAgentConnection('codex');
    expect(primary).not.toBeNull();
    expect(gateway.listAgents()).toEqual([
      expect.objectContaining({ agentRegistrationId: primary?.agentRegistrationId, agentType: 'codex' }),
    ]);

    await gateway.handleBootstrapHandshake(HANDSHAKE);
    expect(
      db.all<{ agent_registration_id: string }>(
        `SELECT agent_registration_id FROM uc_local_agent_bindings ORDER BY agent_registration_id`,
      ),
    ).toEqual([{ agent_registration_id: primary?.agentRegistrationId }]);
    expect(
      db.all<{ agent_registration_id: string }>(
        `SELECT agent_registration_id FROM lag_agent_sessions ORDER BY agent_registration_id`,
      ),
    ).toEqual([{ agent_registration_id: primary?.agentRegistrationId }]);
    expect(
      db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM uc_local_agent_bindings
         WHERE agent_registration_id IN (${fixtureIds.map(() => '?').join(', ')})`,
        ...fixtureIds.map((fixtureId) => `agent-${fixtureId}`),
      )?.n,
    ).toBe(0);
    expect(
      db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM lag_agent_sessions
         WHERE agent_registration_id IN (${fixtureIds.map(() => '?').join(', ')})`,
        ...fixtureIds.map((fixtureId) => `agent-${fixtureId}`),
      )?.n,
    ).toBe(0);
  });

  it('reuses the binding and generation across restarts of a conversation', async () => {
    const first = await gateway.handleBootstrapHandshake(HANDSHAKE);
    const second = await gateway.handleBootstrapHandshake({
      ...HANDSHAKE,
      nativeSessionId: 'native-session-2',
      sessionStartSource: 'resume',
    });

    expect(second.bindingKeychainAccount).toBe(first.bindingKeychainAccount);
    expect(second.sessionGeneration).toBe(first.sessionGeneration);
    expect(second.reasonCode).toBeNull();
  });

  it('bumps the generation only on a core epoch change, not on resume/compact', async () => {
    await gateway.handleBootstrapHandshake(HANDSHAKE);

    gateway.beginCoreEpoch();
    expect(gateway.listAgents()[0]?.observed).toMatchObject({ state: 'DETACHED' });
    const afterRestart = await gateway.handleBootstrapHandshake({
      ...HANDSHAKE,
      sessionStartSource: 'resume',
    });
    expect(afterRestart.sessionGeneration).toBe(2);

    const compact = await gateway.handleBootstrapHandshake({
      ...HANDSHAKE,
      sessionStartSource: 'compact',
    });
    expect(compact.sessionGeneration).toBe(2);
    expect(compact.bindingKeychainAccount).toBe(afterRestart.bindingKeychainAccount);
  });

  it('keeps CONNECTED until every concurrently observed native session has ended', async () => {
    await gateway.handleBootstrapHandshake(HANDSHAKE);
    await gateway.handleBootstrapHandshake({
      ...HANDSHAKE,
      nativeSessionId: 'native-session-2',
      sessionStartSource: 'startup',
    });

    expect(
      gateway.handleSessionEnded({
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'native-session-1',
        reason: 'logout',
      }).outcome,
    ).toBe('ENDED');
    expect(gateway.listAgents()[0]?.observed.state).toBe('CONNECTED');

    expect(
      gateway.handleSessionEnded({
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'native-session-2',
        reason: 'logout',
      }).outcome,
    ).toBe('ENDED');
    expect(gateway.listAgents()[0]?.observed).toMatchObject({
      state: 'DETACHED',
      reasonCode: null,
    });
  });

  it('requires a real Hook observation again when the installed plugin definition changes', async () => {
    await gateway.handleBootstrapHandshake(HANDSHAKE);
    currentPluginStatus = {
      ...PLUGIN_INSTALLED,
      definitionDigest: 'sha256:updated-plugin-definition',
    };
    await gateway.syncCatalog({ initialDeploymentSync: false });

    expect(gateway.listAgents()[0]?.observed).toMatchObject({
      state: 'CONNECTING',
      reasonCode: 'CODEX_HOOK_TRUST_REQUIRED',
    });

    await gateway.handleBootstrapHandshake(HANDSHAKE);
    expect(gateway.listAgents()[0]?.observed).toMatchObject({
      state: 'CONNECTED',
      reasonCode: null,
    });
  });

  it('auto-repairs a lost binding secret for the same known installation', async () => {
    const first = await gateway.handleBootstrapHandshake(HANDSHAKE);
    await credentials.delete(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      first.bindingKeychainAccount as string,
    );

    const repaired = await gateway.handleBootstrapHandshake(HANDSHAKE);

    expect(repaired.outcome).toBe('CONNECTED');
    expect(repaired.reasonCode).toBe('BINDING_AUTO_REPAIRED');
    expect(repaired.bindingKeychainAccount).toBe(first.bindingKeychainAccount);
    const newSecret = await credentials.read(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      first.bindingKeychainAccount as string,
    );
    expect(newSecret).toEqual(expect.any(String));
  });

  it('requires a rebind on installation identity conflict and never auto-repairs it', async () => {
    const first = await gateway.handleBootstrapHandshake(HANDSHAKE);
    const conflict = await gateway.handleBootstrapHandshake({
      ...HANDSHAKE,
      codexInstallationId: 'a-different-installation',
    });

    expect(conflict).toMatchObject({
      outcome: 'REBIND_REQUIRED',
      reasonCode: 'BINDING_CONFLICT',
      bindingKeychainAccount: null,
      sessionGeneration: null,
    });
    // Original binding untouched.
    expect(
      await credentials.read(
        AGENT_BINDING_CREDENTIAL_SERVICE,
        first.bindingKeychainAccount as string,
      ),
    ).toEqual(expect.any(String));

    // User-confirmed rebind revokes the old binding; the next handshake
    // establishes a fresh one for the new installation.
    const registrationId = gateway.listAgents()[0]?.agentRegistrationId as string;
    const oldBindingId = userControl.getActiveLocalAgentBinding(registrationId)?.bindingId;
    const oldSecret = await credentials.read(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      first.bindingKeychainAccount as string,
    );
    await gateway.rebindAgent(registrationId);
    const fresh = await gateway.handleBootstrapHandshake({
      ...HANDSHAKE,
      codexInstallationId: 'a-different-installation',
    });
    expect(fresh.outcome).toBe('CONNECTED');
    const newBinding = userControl.getActiveLocalAgentBinding(registrationId);
    expect(newBinding?.bindingId).not.toBe(oldBindingId);
    expect(newBinding?.agentInstallationId).toBe('a-different-installation');
    const newSecret = await credentials.read(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      fresh.bindingKeychainAccount as string,
    );
    expect(newSecret).toEqual(expect.any(String));
    expect(newSecret).not.toBe(oldSecret);
  });

  it('keeps the binding authoritative when credential deletion fails, then retries cleanly', async () => {
    const connected = await gateway.handleBootstrapHandshake(HANDSHAKE);
    const registrationId = gateway.listAgents()[0]?.agentRegistrationId as string;
    const binding = userControl.getActiveLocalAgentBinding(registrationId);
    credentials.failNextDelete = new Error('keychain delete failed');

    await expect(gateway.rebindAgent(registrationId)).rejects.toThrow('keychain delete failed');
    expect(userControl.getActiveLocalAgentBinding(registrationId)?.bindingId).toBe(
      binding?.bindingId,
    );
    expect(
      await credentials.read(
        AGENT_BINDING_CREDENTIAL_SERVICE,
        connected.bindingKeychainAccount as string,
      ),
    ).not.toBeNull();

    await gateway.rebindAgent(registrationId);
    expect(userControl.getActiveLocalAgentBinding(registrationId)).toBeNull();
    expect(
      await credentials.read(
        AGENT_BINDING_CREDENTIAL_SERVICE,
        connected.bindingKeychainAccount as string,
      ),
    ).toBeNull();
  });

  it('restores the same credential when database revocation fails', async () => {
    const connected = await gateway.handleBootstrapHandshake(HANDSHAKE);
    const registrationId = gateway.listAgents()[0]?.agentRegistrationId as string;
    const account = connected.bindingKeychainAccount as string;
    const originalSecret = await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, account);
    db.exec(`
      CREATE TRIGGER reject_binding_revoke
      BEFORE UPDATE OF status ON uc_local_agent_bindings
      WHEN NEW.status = 'revoked'
      BEGIN
        SELECT RAISE(ABORT, 'revoke rejected');
      END
    `);

    await expect(gateway.rebindAgent(registrationId)).rejects.toThrow(/revoke rejected/);
    expect(userControl.getActiveLocalAgentBinding(registrationId)).not.toBeNull();
    expect(await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, account)).toBe(
      originalSecret,
    );

    db.exec('DROP TRIGGER reject_binding_revoke');
    await gateway.rebindAgent(registrationId);
    expect(userControl.getActiveLocalAgentBinding(registrationId)).toBeNull();
  });

  it('authenticates exchange calls with the binding secret and rejects forgeries', async () => {
    const handshake = await gateway.handleBootstrapHandshake(HANDSHAKE);
    const secret = await credentials.read(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      handshake.bindingKeychainAccount as string,
    );

    const exchange = await gateway.handleExchangeHandshake(
      { agentType: 'codex', codexInstallationId: 'codex-installation-1', nativeSessionId: 'native-session-1' },
      secret ?? undefined,
    );
    expect(exchange).toMatchObject({
      preference: 'enabled',
      sessionGeneration: handshake.sessionGeneration,
    });

    await expect(
      gateway.handleExchangeHandshake(
        { agentType: 'codex', codexInstallationId: 'codex-installation-1', nativeSessionId: 'native-session-1' },
        'forged-secret',
      ),
    ).rejects.toMatchObject({ code: 'AGENT_BINDING_INVALID' });
    await expect(
      gateway.handleExchangeHandshake(
        { agentType: 'codex', codexInstallationId: 'codex-installation-1', nativeSessionId: 'native-session-1' },
        undefined,
      ),
    ).rejects.toMatchObject({ code: 'AGENT_BINDING_INVALID' });
  });

  it('refuses handshakes while the switch is off and reconnects without rebind after re-enable', async () => {
    const handshake = await gateway.handleBootstrapHandshake(HANDSHAKE);
    const registrationId = gateway.listAgents()[0]?.agentRegistrationId as string;

    userControl.setAgentConnectionPreference(registrationId, 'disabled');
    gateway.handlePreferenceDisabled(registrationId);

    const whileDisabled = await gateway.handleBootstrapHandshake(HANDSHAKE);
    expect(whileDisabled).toMatchObject({
      outcome: 'AGENT_DISABLED',
      bindingKeychainAccount: null,
      sessionGeneration: null,
    });

    const secret = await credentials.read(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      handshake.bindingKeychainAccount as string,
    );
    await expect(
      gateway.handleExchangeHandshake(
        { agentType: 'codex', codexInstallationId: 'codex-installation-1', nativeSessionId: 'native-session-1' },
        secret ?? undefined,
      ),
    ).rejects.toMatchObject({ code: 'AGENT_DISABLED' });

    userControl.setAgentConnectionPreference(registrationId, 'enabled');
    const reconnected = await gateway.handleBootstrapHandshake(HANDSHAKE);
    expect(reconnected.outcome).toBe('CONNECTED');
    expect(reconnected.bindingKeychainAccount).toBe(handshake.bindingKeychainAccount);
    expect(reconnected.sessionGeneration).toBe(
      (handshake.sessionGeneration ?? 0) + 1,
    );
  });

  it('keeps binding identity consistent under concurrent first handshakes', async () => {
    const [first, second] = await Promise.all([
      gateway.handleBootstrapHandshake(HANDSHAKE),
      gateway.handleBootstrapHandshake({
        ...HANDSHAKE,
        nativeSessionId: 'native-session-concurrent',
      }),
    ]);

    expect(first.outcome).toBe('CONNECTED');
    expect(second.outcome).toBe('CONNECTED');
    expect(first.bindingKeychainAccount).toBe(second.bindingKeychainAccount);
    expect(first.sessionGeneration).toBe(second.sessionGeneration);

    // The Keychain secret and the database fingerprint must match, so
    // exchange authentication works immediately after the race.
    const secret = await credentials.read(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      first.bindingKeychainAccount as string,
    );
    const exchange = await gateway.handleExchangeHandshake(
      { agentType: 'codex', codexInstallationId: 'codex-installation-1', nativeSessionId: 'native-session-1' },
      secret ?? undefined,
    );
    expect(exchange.sessionGeneration).toBe(first.sessionGeneration);
  });

  it('self-heals a fingerprint-mismatched binding secret on the next handshake', async () => {
    const first = await gateway.handleBootstrapHandshake(HANDSHAKE);
    // Simulate a crash between the Keychain write and the hash persist:
    // replace the stored secret so it no longer matches the database hash.
    await credentials.delete(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      first.bindingKeychainAccount as string,
    );
    await credentials.create(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      first.bindingKeychainAccount as string,
      'a-foreign-secret-that-does-not-match-the-hash',
    );

    const healed = await gateway.handleBootstrapHandshake(HANDSHAKE);

    expect(healed.outcome).toBe('CONNECTED');
    expect(healed.reasonCode).toBe('BINDING_AUTO_REPAIRED');
    const secret = await credentials.read(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      first.bindingKeychainAccount as string,
    );
    const exchange = await gateway.handleExchangeHandshake(
      { agentType: 'codex', codexInstallationId: 'codex-installation-1', nativeSessionId: 'native-session-1' },
      secret ?? undefined,
    );
    expect(exchange.sessionGeneration).toBeGreaterThanOrEqual(1);
  });

  it('connector_status answers with actionable state even without a binding', async () => {
    const before = gateway.connectorStatus('codex');
    expect(before).toMatchObject({
      binding: 'missing',
      sessionGeneration: null,
      observed: { reasonCode: 'CODEX_HOOK_TRUST_REQUIRED' },
    });

    await gateway.handleBootstrapHandshake(HANDSHAKE);
    const after = gateway.connectorStatus('codex');
    expect(after).toMatchObject({
      binding: 'active',
      sessionGeneration: 1,
      observed: { state: 'CONNECTED', reasonCode: null },
    });
    expect(JSON.stringify(after)).not.toContain('secret');
  });

  it('a preference disabled while the handshake awaited the Keychain never opens a generation', async () => {
    const first = await gateway.handleBootstrapHandshake(HANDSHAKE);
    expect(first.outcome).toBe('CONNECTED');

    // Rebuild the gateway over a gated credential store so the second
    // handshake blocks on the Keychain read until the test releases it.
    let releaseRead!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const inner = credentials;
    const gated: SecureCredentialStore = {
      read: async (service, account) => {
        await gate;
        return inner.read(service, account);
      },
      create: (service, account, secret) => inner.create(service, account, secret),
      delete: (service, account) => inner.delete(service, account),
    };
    const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    const sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(db), dataLifecycle);
    gateway = new LocalAgentGateway({
      userControl,
      probes: {
        codex: {
          installation: { probeCodex: () => Promise.resolve(DETECTED) },
          plugin: { probeCodexPlugin: () => Promise.resolve(PLUGIN_INSTALLED) },
        },
      },
      sessions: new SqliteAgentSessionRepository(db),
      credentials: gated,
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
    await gateway.syncCatalog({ initialDeploymentSync: false });

    const pending = gateway.handleBootstrapHandshake(HANDSHAKE);
    // Let the handshake reach the gated credential read.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const registrationId = userControl.listAgentConnections()[0]?.agentRegistrationId as string;
    userControl.setAgentConnectionPreference(registrationId, 'disabled');
    gateway.handlePreferenceDisabled(registrationId);
    releaseRead();

    const response = await pending;
    expect(response.outcome).toBe('AGENT_DISABLED');
    expect(response.sessionGeneration).toBeNull();
    const sessions = db.all<{ generation: number; closed_at_ms: number | null }>(
      'SELECT generation, closed_at_ms FROM lag_agent_sessions',
    );
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.closed_at_ms).not.toBeNull();
  });
});
