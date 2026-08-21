import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AGENT_BINDING_CREDENTIAL_SERVICE, agentConnectorCapabilityFingerprint } from '@sapilume/contracts/agent-connector-contract';
import { openDatabase, type SqliteDatabase } from '../sqlite/database.js';
import { runMigrations } from '../sqlite/migrations.js';
import { SqliteAgentRuntimeRepository } from '../sqlite/agent-runtime-repository.js';
import { SqliteDataLifecycleRepository } from '../sqlite/data-lifecycle-repository.js';
import { SqliteSourceEvidenceRepository } from '../sqlite/source-evidence-repository.js';
import { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import { DeterministicContextPort } from '../../test-support/deterministic-context.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { SqliteUserControlRepository } from '../../adapters/sqlite/user-control-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { UserControl } from '../../modules/user-control/user-control.js';
import { InMemorySecureCredentialStore, type SecureCredentialStore } from '../../platform/platform-adapter.js';
import { LocalAgentGateway } from '../../gateway/local-agent-gateway/local-agent-gateway.js';
import type { CodexProbeResult, CodexPluginStatus } from '../codex/codex-observation.js';
import { InMemoryAgentSessionStore } from '../../gateway/local-agent-gateway/agent-session-store.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { AgentProviderRegistry } from '../../gateway/local-agent-gateway/agent-provider-registry.js';
import { CodexAgentAdapter } from '../codex/codex-agent-adapter.js';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';

const IDENTITY = {
  agentType: 'codex',
  surfaceId: 'tui',
  connectorInstallationId: 'codex-installation-1',
  capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'codex', surfaceId: 'tui' }),
} as const;

const DETECTED: CodexProbeResult = {
  cli: { version: '0.147.0', error: null },
  desktop: { version: null, error: null },
  ideExtensionDetected: false,
  ideExtensionError: null,
  codexInstallationId: IDENTITY.connectorInstallationId,
  codexInstallationIdError: null,
};
const PLUGIN: CodexPluginStatus = {
  marketplaceRegistered: true,
  marketplaceSource: '/marketplace',
  pluginRegistered: true,
  cachePresent: true,
  pluginInstalled: true,
  pluginEnabled: true,
  installedVersion: '0.1.0',
  mcpServerConfigured: true,
  definitionDigest: 'sha256:plugin-definition',
  error: null,
};

class ControllableCredentialStore extends InMemorySecureCredentialStore {
  failNextDelete: Error | null = null;

  override delete(service: string, account: string): Promise<void> {
    if (this.failNextDelete === null) return super.delete(service, account);
    const failure = this.failNextDelete;
    this.failNextDelete = null;
    return Promise.reject(failure);
  }
}

class DeferredContextPort extends DeterministicContextPort {
  private releasePrepare!: () => void;
  private markStarted!: () => void;
  private readonly permit = new Promise<void>((resolve) => {
    this.releasePrepare = resolve;
  });
  private readonly started = new Promise<void>((resolve) => {
    this.markStarted = resolve;
  });

  override async prepare(request: Parameters<DeterministicContextPort['prepare']>[0]) {
    this.markStarted();
    await this.permit;
    return super.prepare(request);
  }

  waitForPrepare(): Promise<void> {
    return this.started;
  }

  release(): void {
    this.releasePrepare();
  }
}

describe('shared Agent connector binding', () => {
  let dir: string;
  let db: SqliteDatabase;
  let userControl: UserControl;
  let credentials: ControllableCredentialStore;
  let gateway: LocalAgentGateway;
  let adapter: CodexAgentAdapter;
  let sessions: InMemoryAgentSessionStore;
  let dataLifecycle: DataLifecycle;

  const connector = () => adapter.connectorPort();
  const bootstrap = (nativeSessionId = 'native-session-1', installationId: string = IDENTITY.connectorInstallationId) =>
    connector().bootstrap({
      ...IDENTITY,
      connectorInstallationId: installationId,
      nativeSessionId,
      lifecycleSource: 'STARTUP',
    });
  const preflight = (secret: string | undefined) =>
    connector().exchangePreflight(
      {
        ...IDENTITY,
        nativeSessionId: 'native-session-1',
        eventKind: 'USER_PROMPT_SUBMITTED',
        nativeTurnId: 'turn-1',
        cwdHint: '/tmp/isolated',
      },
      secret,
    );
  const registrationId = () => userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE)!.agentRegistrationId;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-agent-connector-binding-'));
    db = openDatabase(join(dir, 'test.db'), 5_000);
    runMigrations(db, defaultMigrationsDir);
    userControl = new UserControl(new SqliteUserControlRepository(db));
    credentials = new ControllableCredentialStore();
    sessions = new InMemoryAgentSessionStore();
    dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db, new ReadModelStore(db)));
    const sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(db, new ReadModelStore(db)), dataLifecycle);
    const agentRuntime = new AgentRuntime(new SqliteAgentRuntimeRepository(db), new DeterministicContextPort(), 1_500);
    adapter = new CodexAgentAdapter({
      probes: {
        installation: { probeCodex: () => Promise.resolve(DETECTED) },
        plugin: { probeCodexPlugin: () => Promise.resolve(PLUGIN) },
      },
      userControl,
      sessions,
      credentials,
      bindingCredentialAccount: () => 'binding-test-codex',
      observeHistorySession: () => {},
      sourceEvidence,
      dataLifecycle,
      limits: { inboxMaxPendingEvents: 1_000, inboxMaxPendingPayloadBytes: 32 * 1024 * 1024 },
      agentRuntime,
      database: db,
    });
    gateway = new LocalAgentGateway({
      userControl,
      providers: new AgentProviderRegistry([adapter]),
      sessions,
      sourceEvidence,
      dataLifecycle,
      claimLeaseMs: 30_000,
      countOpenConnectorGaps: () => 0,
      agentRuntime,
      database: db,
    });
    await gateway.syncCatalog({ initialDeploymentSync: true });
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates one binding, opens concurrent native sessions, and closes only the observed session', async () => {
    const first = await bootstrap();
    const second = await bootstrap('native-session-2');
    expect(first).toMatchObject({ outcome: 'CONNECTED', sessionGeneration: 1, preference: 'enabled' });
    expect(second.bindingKeychainAccount).toBe(first.bindingKeychainAccount);
    const secret = await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, first.bindingKeychainAccount!);
    expect(secret).toEqual(expect.any(String));

    expect(connector().sessionEnded({ ...IDENTITY, nativeSessionId: 'native-session-1', reason: 'closed' })).toMatchObject({ outcome: 'ENDED' });
    expect(sessions.findOpen(registrationId())?.activeNativeSessionIds).toEqual(['native-session-2']);
    expect(connector().sessionEnded({ ...IDENTITY, nativeSessionId: 'native-session-2', reason: 'closed' })).toMatchObject({ outcome: 'ENDED' });
    expect(sessions.findOpen(registrationId())?.activeNativeSessionIds).toEqual([]);
    expect(
      adapter.currentObservation().connection({
        binding: userControl.getActiveLocalAgentBinding(registrationId()),
        session: sessions.findOpen(registrationId()),
      }).state,
    ).toBe('DETACHED');
  });

  it('keeps a binding across epoch restart but requires an explicit rebind for a different installation', async () => {
    const first = await bootstrap();
    gateway.beginCoreEpoch();
    const afterEpoch = await bootstrap('native-session-2');
    expect(afterEpoch).toMatchObject({ outcome: 'CONNECTED', sessionGeneration: 2 });
    expect(afterEpoch.bindingKeychainAccount).toBe(first.bindingKeychainAccount);

    const conflict = await bootstrap('native-session-3', 'another-installation');
    expect(conflict).toMatchObject({ outcome: 'REBIND_REQUIRED', reasonCode: 'BINDING_CONFLICT' });
    await gateway.rebindAgent(registrationId());
    expect(await bootstrap('native-session-3', 'another-installation')).toMatchObject({ outcome: 'CONNECTED' });
  });

  it('repairs a missing credential but never accepts a forged binding secret', async () => {
    const connection = await bootstrap();
    const account = connection.bindingKeychainAccount!;
    await credentials.delete(AGENT_BINDING_CREDENTIAL_SERVICE, account);
    expect(await bootstrap()).toMatchObject({ outcome: 'CONNECTED', reasonCode: 'BINDING_AUTO_REPAIRED' });
    const repaired = await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, account);
    await expect(preflight('forged-secret')).rejects.toMatchObject({ code: 'AGENT_BINDING_INVALID' });
    await expect(preflight(repaired ?? undefined)).resolves.toMatchObject({ outcome: 'DATA_USE_DENIED' });
  });

  it('preserves the only credential when rebind deletion or database revocation fails', async () => {
    const connection = await bootstrap();
    const account = connection.bindingKeychainAccount!;
    const originalSecret = await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, account);
    credentials.failNextDelete = new Error('credential delete failed');
    await expect(gateway.rebindAgent(registrationId())).rejects.toThrow('credential delete failed');
    expect(await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, account)).toBe(originalSecret);

    db.exec(`
      CREATE TRIGGER reject_binding_revoke BEFORE UPDATE OF status ON uc_local_agent_bindings
      WHEN NEW.status = 'revoked' BEGIN SELECT RAISE(ABORT, 'revoke rejected'); END
    `);
    await expect(gateway.rebindAgent(registrationId())).rejects.toThrow('revoke rejected');
    expect(await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, account)).toBe(originalSecret);
  });

  it('checks the identity fingerprint before it reaches a binding or session owner', async () => {
    await expect(
      connector().bootstrap({
        ...IDENTITY,
        capabilityFingerprint: '0'.repeat(64),
        nativeSessionId: 'native-session-1',
        lifecycleSource: 'STARTUP',
      }),
    ).rejects.toMatchObject({ code: 'AGENT_BINDING_INVALID' });
    expect(userControl.getActiveLocalAgentBinding(registrationId())).toBeNull();
  });

  it('allows a content-free user preflight to defer transcript identity, but never lets an assistant event borrow a null turn id', async () => {
    const handshake = await bootstrap();
    const secret = await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, handshake.bindingKeychainAccount!);
    await expect(
      connector().exchangePreflight(
        {
          ...IDENTITY,
          nativeSessionId: 'native-session-1',
          eventKind: 'USER_PROMPT_SUBMITTED',
          nativeTurnId: null,
          cwdHint: '/tmp/isolated',
        },
        secret ?? undefined,
      ),
    ).resolves.toMatchObject({ outcome: 'DATA_USE_DENIED' });
    await expect(
      connector().exchangePreflight(
        {
          ...IDENTITY,
          nativeSessionId: 'native-session-1',
          eventKind: 'ASSISTANT_STOP_OBSERVED',
          nativeTurnId: null,
          cwdHint: '/tmp/isolated',
        },
        secret ?? undefined,
      ),
    ).resolves.toMatchObject({ outcome: 'STALE_AGENT_SESSION' });
  });

  it('does not create a session when preference is disabled while credential repair is in flight', async () => {
    const first = await bootstrap();
    const account = first.bindingKeychainAccount!;
    let releaseRead!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const inner = credentials;
    const gated: SecureCredentialStore = {
      read: async (service, target) => {
        await gate;
        return inner.read(service, target);
      },
      create: (service, target, secret) => inner.create(service, target, secret),
      delete: (service, target) => inner.delete(service, target),
    };
    await inner.delete(AGENT_BINDING_CREDENTIAL_SERVICE, account);
    const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db, new ReadModelStore(db)));
    const sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(db, new ReadModelStore(db)), dataLifecycle);
    const runtime = new AgentRuntime(new SqliteAgentRuntimeRepository(db), new DeterministicContextPort(), 1_500);
    adapter = new CodexAgentAdapter({
      probes: {
        installation: { probeCodex: () => Promise.resolve(DETECTED) },
        plugin: { probeCodexPlugin: () => Promise.resolve(PLUGIN) },
      },
      userControl,
      sessions,
      credentials: gated,
      bindingCredentialAccount: () => 'binding-test-codex',
      observeHistorySession: () => {},
      sourceEvidence,
      dataLifecycle,
      limits: { inboxMaxPendingEvents: 1_000, inboxMaxPendingPayloadBytes: 32 * 1024 * 1024 },
      agentRuntime: runtime,
      database: db,
    });
    gateway = new LocalAgentGateway({
      userControl,
      providers: new AgentProviderRegistry([adapter]),
      sessions,
      sourceEvidence,
      dataLifecycle,
      claimLeaseMs: 30_000,
      countOpenConnectorGaps: () => 0,
      agentRuntime: runtime,
      database: db,
    });
    await gateway.syncCatalog({ initialDeploymentSync: false });
    const pending = bootstrap('native-session-race');
    await new Promise((resolve) => setTimeout(resolve, 20));
    userControl.setAgentConnectionPreference(registrationId(), 'disabled');
    gateway.handlePreferenceDisabled(registrationId());
    releaseRead();
    await expect(pending).resolves.toMatchObject({ outcome: 'AGENT_DISABLED', sessionGeneration: null });
    expect(sessions.findOpen(registrationId())).toBeNull();
  });

  it('never replays a frozen Context pack after its Context grant is revoked', async () => {
    const handshake = await bootstrap();
    const secret = await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, handshake.bindingKeychainAccount!);
    const grant = dataLifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId: userControl.getState().userId,
      scope: exactDataUseScope({ agent: registrationId() }),
    });
    const request = {
      ...IDENTITY,
      nativeSessionId: 'native-session-1',
      nativeTurnId: 'turn-context-revoked',
      taskText: 'relevant context',
      cwdHint: '/tmp/isolated',
    };
    await expect(connector().deliverContext(request, secret ?? undefined, new AbortController().signal)).resolves.toMatchObject({
      outcome: 'EMPTY',
      contextText: '',
    });

    dataLifecycle.revokeGrant(grant.permissionId);
    await expect(
      connector().replayContext(
        {
          agentType: IDENTITY.agentType,
          surfaceId: IDENTITY.surfaceId,
          connectorInstallationId: IDENTITY.connectorInstallationId,
          capabilityFingerprint: IDENTITY.capabilityFingerprint,
          nativeSessionId: 'native-session-1',
        },
        secret ?? undefined,
      ),
    ).resolves.toMatchObject({
      outcome: 'REJECTED',
      contextText: null,
      contextPackIdentity: null,
    });
  });

  it('rechecks Context eligibility at the final commit when a grant changes in flight', async () => {
    const deferredContext = new DeferredContextPort('frozen context');
    const sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(db, new ReadModelStore(db)), dataLifecycle);
    const runtime = new AgentRuntime(new SqliteAgentRuntimeRepository(db), deferredContext, 1_500);
    adapter = new CodexAgentAdapter({
      probes: {
        installation: { probeCodex: () => Promise.resolve(DETECTED) },
        plugin: { probeCodexPlugin: () => Promise.resolve(PLUGIN) },
      },
      userControl,
      sessions,
      credentials,
      bindingCredentialAccount: () => 'binding-test-codex',
      observeHistorySession: () => {},
      sourceEvidence,
      dataLifecycle,
      limits: { inboxMaxPendingEvents: 1_000, inboxMaxPendingPayloadBytes: 32 * 1024 * 1024 },
      agentRuntime: runtime,
      database: db,
    });
    gateway = new LocalAgentGateway({
      userControl,
      providers: new AgentProviderRegistry([adapter]),
      sessions,
      sourceEvidence,
      dataLifecycle,
      claimLeaseMs: 30_000,
      countOpenConnectorGaps: () => 0,
      agentRuntime: runtime,
      database: db,
    });
    await gateway.syncCatalog({ initialDeploymentSync: false });

    const handshake = await bootstrap();
    const secret = await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, handshake.bindingKeychainAccount!);
    const grant = dataLifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId: userControl.getState().userId,
      scope: exactDataUseScope({ agent: registrationId() }),
    });
    const pending = connector().deliverContext(
      {
        ...IDENTITY,
        nativeSessionId: 'native-session-1',
        nativeTurnId: 'turn-context-in-flight',
        taskText: 'relevant context',
        cwdHint: null,
      },
      secret ?? undefined,
      new AbortController().signal,
    );
    await deferredContext.waitForPrepare();
    dataLifecycle.revokeGrant(grant.permissionId);
    deferredContext.release();

    await expect(pending).resolves.toMatchObject({
      outcome: 'REJECTED',
      contextText: null,
      contextPackIdentity: null,
    });
    expect(
      runtime.findLatestOpenRunForSession({
        agentRegistrationId: registrationId(),
        connectorInstallationId: IDENTITY.connectorInstallationId,
        nativeSessionId: 'native-session-1',
        agentSessionGeneration: 1,
      }),
    ).toBeNull();
  });

  it('projects an authenticated in-band native cursor gap while SourceEvidence still owns the accepted event', async () => {
    const handshake = await bootstrap();
    const secret = await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, handshake.bindingKeychainAccount!);
    dataLifecycle.grantUse({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      userId: userControl.getState().userId,
      scope: exactDataUseScope({ agent: registrationId() }),
    });

    await expect(
      connector().exchangeEvent(
        {
          schemaVersion: 2,
          ...IDENTITY,
          nativeSessionId: 'native-session-1',
          nativeTurnId: 'turn-with-gap',
          eventKind: 'USER_PROMPT_SUBMITTED',
          role: 'USER',
          finality: null,
          bridgeRequestId: 'bridge-gap-1',
          cursor: null,
          gap: { code: 'NATIVE_CURSOR_GAP', afterCursor: 'cursor-42' },
          cwdHint: '/tmp/isolated',
          payload: 'accepted content after a reported gap',
          occurredAtMs: null,
          capturedAtMs: Date.now(),
        },
        secret ?? undefined,
      ),
    ).resolves.toMatchObject({ outcome: 'ACCEPTED' });

    expect(
      db.get<{ detail: string }>(
        `SELECT detail FROM app_needs_attention
       WHERE code = 'CONNECTOR_GAP' AND object_key = 'codex' AND state = 'open'`,
      )?.detail,
    ).toBe('IN_BAND_GAP:NATIVE_CURSOR_GAP');
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_connector_inbox')?.n).toBe(1);
  });
});
