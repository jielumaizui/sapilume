import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentConnectorBinding } from './agent-connector-binding.js';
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
import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';

const IDENTITY = {
  agentType: 'codex',
  surfaceId: 'tui',
  connectorInstallationId: 'codex-installation-1',
  capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'codex', surfaceId: 'tui' }),
} as const;

function eligibilitySnapshot(dataLifecycle: DataLifecycle, sourceEvidence: SourceEvidence, userControl: UserControl) {
  return (input: { agentRegistrationId: string; connectorInstallationId: string; nativeSessionId: string }) => {
    const userId = userControl.getState().userId;
    const sourceId = sourceEvidence.connectorCapture.findConversationSourceId({ userId, ...input });
    const context = dataLifecycle.checkEligibility({
      useKind: 'CONTEXT_DELIVERY',
      userId,
      scope: exactDataUseScope({ agent: input.agentRegistrationId, ...(sourceId === null ? {} : { source: sourceId }) }),
    });
    return {
      eligible: context.eligible,
      contextPermissionGeneration: context.generation,
      deletionGenerationObserved: sourceId === null ? 0 : (dataLifecycle.deletionBarrierFor('source', sourceId)?.generation ?? 0),
    };
  };
}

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
  private prepareStarted = false;
  private readonly permit = new Promise<void>((resolve) => {
    this.releasePrepare = resolve;
  });

  override async prepare(request: Parameters<DeterministicContextPort['prepare']>[0]) {
    this.prepareStarted = true;
    await this.permit;
    return super.prepare(request);
  }

  waitForPrepare(): Promise<void> {
    return vi.waitFor(() => expect(this.prepareStarted).toBe(true));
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
  let agentRuntime: AgentRuntime;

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
    agentRuntime = new AgentRuntime(
      new SqliteAgentRuntimeRepository(db),
      new DeterministicContextPort(),
      1_500,
      eligibilitySnapshot(dataLifecycle, sourceEvidence, userControl),
    );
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
    productionResourceCleanupPolicy.run('Agent connector binding fixture cleanup failed', [
      () => db?.close(),
      () => rmSync(dir, { recursive: true, force: true }),
    ]);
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

  if (process.platform === 'win32') {
    for (const operation of ['create', 'read'] as const) {
      it.each(['installation', 'digest', 'disabled', 'unchanged'] as const)(
        `revalidates binding observation after credential ${operation}: %s`,
        async (change) => {
          let installationId: string = IDENTITY.connectorInstallationId;
          let digest = 'sha256:initial';
          const observeHistorySession = vi.fn();
          const bindingOwner = new AgentConnectorBinding({
            agentType: CODEX_AGENT_TYPE,
            surfaceId: 'tui',
            userControl,
            sessions,
            credentials,
            database: db,
            bindingCredentialAccount: () => 'binding-test-codex',
            observedIntegrationDigest: () => digest,
            expectedInstallationId: () => installationId,
            observeHistorySession,
            detachRuntimeObservation: () => {},
          });
          const request = { ...IDENTITY, nativeSessionId: 'race-session', lifecycleSource: 'STARTUP' as const };
          if (operation === 'read') {
            await bindingOwner.bootstrap(request);
            gateway.beginCoreEpoch();
            observeHistorySession.mockClear();
          }
          const previousBinding = userControl.getActiveLocalAgentBinding(registrationId());
          let release!: () => void;
          const permit = new Promise<void>((resolve) => {
            release = resolve;
          });
          let reached = false;
          const originalCreate = credentials.create.bind(credentials);
          const originalRead = credentials.read.bind(credentials);
          const spy =
            operation === 'create'
              ? vi.spyOn(credentials, 'create').mockImplementationOnce(async (...args) => {
                  await originalCreate(...args);
                  reached = true;
                  await permit;
                })
              : vi.spyOn(credentials, 'read').mockImplementationOnce(async (...args) => {
                  const secret = await originalRead(...args);
                  reached = true;
                  await permit;
                  return secret;
                });
          const pending = bindingOwner.bootstrap(request);
          try {
            const deadline = Date.now() + 5_000;
            while (!reached && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
            expect(reached).toBe(true);
            if (change === 'installation') installationId = 'installation-refreshed';
            if (change === 'digest') digest = 'sha256:refreshed';
            if (change === 'disabled') userControl.setAgentConnectionPreference(registrationId(), 'disabled');
            release();
            expect(await pending).toMatchObject({
              outcome: change === 'unchanged' ? 'CONNECTED' : change === 'disabled' ? 'AGENT_DISABLED' : 'REBIND_REQUIRED',
            });
            if (change === 'unchanged') {
              expect(observeHistorySession).toHaveBeenCalledOnce();
              return;
            }
            expect(observeHistorySession).not.toHaveBeenCalled();
            expect(sessions.findOpen(registrationId())).toBeNull();
            expect(userControl.getActiveLocalAgentBinding(registrationId())).toEqual(previousBinding);
            if (operation === 'create') {
              expect(await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, 'binding-test-codex')).toBeNull();
            }
            userControl.setAgentConnectionPreference(registrationId(), 'enabled');
            if (change === 'installation' && previousBinding !== null) await bindingOwner.rebindAgent(registrationId());
            expect(await bindingOwner.bootstrap({ ...request, connectorInstallationId: installationId })).toMatchObject({ outcome: 'CONNECTED' });
          } finally {
            release();
            await pending.finally(() => spy.mockRestore());
          }
        },
      );
    }
  }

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

  it('settles PREPARING Context on epoch restart and reattaches only the exact native tuple', async () => {
    const first = await bootstrap();
    const grant = dataLifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId: userControl.getState().userId,
      scope: exactDataUseScope({ agent: registrationId() }),
    });
    const repository = new SqliteAgentRuntimeRepository(db);
    const begun = repository.beginInitialExposure(
      {
        runId: 'restart-run',
        turnId: 'restart-turn',
        agentRegistrationId: registrationId(),
        connectorInstallationId: IDENTITY.connectorInstallationId,
        agentSessionGeneration: first.sessionGeneration!,
        nativeSessionId: 'native-session-1',
        nativeTurnId: 'native-turn-restart',
        initialContextEligible: true,
        contextPermissionGeneration: grant.generation,
        deletionGenerationObserved: 0,
        refreshLimit: 2,
        contextConfigRevision: 0,
        contextTimeoutMs: 1_500,
        contextMaxItems: 20,
        contextMaxChars: 2_200,
        observability: 'OBSERVABLE',
        state: 'OPEN',
      },
      'restart-exposure',
    );

    gateway.beginCoreEpoch();
    expect(repository.findDeliveryByExposureId(begun.exposureId)).toMatchObject({
      outcome: 'UNAVAILABLE',
      detailCode: 'CORE_RESTARTED',
      handoff: 'NOT_ATTEMPTED',
    });
    expect(repository.findRunById(begun.record.runId)).toMatchObject({ observability: 'UNOBSERVABLE', state: 'OPEN' });
    expect(db.get<{ count: number }>('SELECT COUNT(*) AS count FROM ct_context_packs')?.count).toBe(0);

    const restarted = await bootstrap();
    const secret = await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, restarted.bindingKeychainAccount!);
    const same = connector().observeRunBoundary(
      {
        ...IDENTITY,
        nativeSessionId: 'native-session-1',
        nativeTurnId: 'native-turn-restart',
        eventId: 'restart-start',
        boundary: 'START',
        observedAtMs: Date.now(),
      },
      secret ?? undefined,
    );
    expect(same).toMatchObject({ outcome: 'RECORDED', runId: begun.record.runId, state: 'OPEN' });
    expect(repository.findRunById(begun.record.runId)).toMatchObject({
      agentSessionGeneration: restarted.sessionGeneration,
      observability: 'OBSERVABLE',
    });
    const different = connector().observeRunBoundary(
      {
        ...IDENTITY,
        nativeSessionId: 'native-session-1',
        nativeTurnId: 'different-native-turn',
        eventId: 'different-start',
        boundary: 'START',
        observedAtMs: Date.now(),
      },
      secret ?? undefined,
    );
    expect(different).toMatchObject({ outcome: 'RECORDED', runId: expect.any(String), state: 'OPEN' });
    expect(different.runId).not.toBe(begun.record.runId);
    expect(repository.findRunById(begun.record.runId)).toMatchObject({ nativeTurnId: 'native-turn-restart' });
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
    let markReadStarted!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const readStarted = new Promise<void>((resolve) => {
      markReadStarted = resolve;
    });
    const inner = credentials;
    const gated: SecureCredentialStore = {
      read: async (service, target) => {
        markReadStarted();
        await gate;
        return inner.read(service, target);
      },
      create: (service, target, secret) => inner.create(service, target, secret),
      delete: (service, target) => inner.delete(service, target),
    };
    await inner.delete(AGENT_BINDING_CREDENTIAL_SERVICE, account);
    const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db, new ReadModelStore(db)));
    const sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(db, new ReadModelStore(db)), dataLifecycle);
    const runtime = new AgentRuntime(
      new SqliteAgentRuntimeRepository(db),
      new DeterministicContextPort(),
      1_500,
      eligibilitySnapshot(dataLifecycle, sourceEvidence, userControl),
    );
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
    const settled = pending.catch(() => undefined);
    try {
      await readStarted;
      userControl.setAgentConnectionPreference(registrationId(), 'disabled');
      gateway.handlePreferenceDisabled(registrationId());
      releaseRead();
      await expect(pending).resolves.toMatchObject({ outcome: 'AGENT_DISABLED', sessionGeneration: null });
    } finally {
      releaseRead();
      await settled;
    }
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
    const delivered = await connector().deliverContext(request, secret ?? undefined, new AbortController().signal);
    expect(delivered).toMatchObject({
      outcome: 'EMPTY',
      contextText: '',
    });
    expect(delivered.explanationSummary).not.toHaveProperty('packId');
    if (delivered.runId === null || delivered.exposureId === null) throw new Error('Context attempt identity was not returned');

    await expect(
      connector().replayContext(
        {
          agentType: IDENTITY.agentType,
          surfaceId: IDENTITY.surfaceId,
          connectorInstallationId: IDENTITY.connectorInstallationId,
          capabilityFingerprint: IDENTITY.capabilityFingerprint,
          nativeSessionId: 'native-session-1',
          nativeTurnId: 'different-native-turn',
          runId: delivered.runId,
          exposureId: delivered.exposureId,
        },
        secret ?? undefined,
      ),
    ).resolves.toMatchObject({
      outcome: 'REJECTED',
      contextText: null,
      contextPackIdentity: null,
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
          nativeTurnId: request.nativeTurnId,
          runId: delivered.runId,
          exposureId: delivered.exposureId,
        },
        secret ?? undefined,
      ),
    ).resolves.toMatchObject({
      outcome: 'REJECTED',
      contextText: null,
      contextPackIdentity: null,
    });
  });

  it('binds each explicit refresh and replay to its own accepted authorization snapshot', async () => {
    const handshake = await bootstrap();
    const secret = await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, handshake.bindingKeychainAccount!);
    const scope = exactDataUseScope({ agent: registrationId() });
    const initialGrant = dataLifecycle.grantUse({
      useKind: 'CONTEXT_DELIVERY',
      userId: userControl.getState().userId,
      scope,
    });
    const initial = await connector().deliverContext(
      {
        ...IDENTITY,
        nativeSessionId: 'native-session-1',
        nativeTurnId: 'turn-explicit-context',
        taskText: 'initial task',
        cwdHint: '/tmp/isolated',
      },
      secret ?? undefined,
      new AbortController().signal,
    );
    if (initial.runId === null || initial.exposureId === null) throw new Error('initial Context identity was not returned');

    dataLifecycle.revokeGrant(initialGrant.permissionId);
    const refreshedGrant = dataLifecycle.grantUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId, scope });
    const refreshRequest = {
      ...IDENTITY,
      runId: initial.runId,
      baseExposureId: initial.exposureId,
      requestId: 'ccbdde5e-3aa5-4215-af7a-44816cff89d8',
      queryText: 'supplemental task context',
    } as const;
    const refreshed = await connector().requestRunContext(refreshRequest, secret ?? undefined, new AbortController().signal);
    expect(refreshed).toMatchObject({ outcome: 'EMPTY', runId: initial.runId, exposureId: expect.any(String), detailCode: null });
    if (refreshed.exposureId === null) throw new Error('explicit Context identity was not returned');

    const replay = (exposureId: string) =>
      connector().replayContext(
        {
          ...IDENTITY,
          nativeSessionId: 'native-session-1',
          nativeTurnId: 'turn-explicit-context',
          runId: initial.runId!,
          exposureId,
        },
        secret ?? undefined,
      );
    await expect(replay(initial.exposureId)).resolves.toMatchObject({ outcome: 'REJECTED' });
    await expect(replay(refreshed.exposureId)).resolves.toMatchObject({ outcome: 'EMPTY', exposureId: refreshed.exposureId });

    dataLifecycle.revokeGrant(refreshedGrant.permissionId);
    dataLifecycle.grantUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId, scope });
    await expect(connector().requestRunContext(refreshRequest, secret ?? undefined, new AbortController().signal)).resolves.toMatchObject({
      outcome: 'REJECTED',
      contextText: null,
      contextPackIdentity: null,
      runId: initial.runId,
      exposureId: refreshed.exposureId,
    });
  });

  it('keeps capture and initial Context independent across all four permission combinations', async () => {
    const handshake = await bootstrap();
    const secret = await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, handshake.bindingKeychainAccount!);
    const userId = userControl.getState().userId;
    const scope = exactDataUseScope({ agent: registrationId() });
    const event = (nativeTurnId: string, bridgeRequestId: string) =>
      connector().exchangeEvent(
        {
          schemaVersion: 2,
          ...IDENTITY,
          nativeSessionId: 'native-session-1',
          nativeTurnId,
          eventKind: 'USER_PROMPT_SUBMITTED',
          role: 'USER',
          finality: null,
          bridgeRequestId,
          cursor: null,
          gap: null,
          cwdHint: '/tmp/isolated',
          payload: `payload:${nativeTurnId}`,
          occurredAtMs: null,
          capturedAtMs: Date.now(),
        },
        secret ?? undefined,
      );
    const context = (nativeTurnId: string) =>
      connector().deliverContext(
        {
          ...IDENTITY,
          nativeSessionId: 'native-session-1',
          nativeTurnId,
          taskText: `task:${nativeTurnId}`,
          cwdHint: '/tmp/isolated',
        },
        secret ?? undefined,
        new AbortController().signal,
      );

    await expect(event('turn-neither', 'bridge-neither')).resolves.toMatchObject({ outcome: 'DATA_USE_DENIED' });
    await expect(context('turn-neither')).resolves.toMatchObject({ outcome: 'REJECTED', runId: null, exposureId: null });
    expect(agentRuntime.listRuns({ agentRegistrationId: null, state: 'OPEN', after: null, limit: 10 }).runs).toEqual([]);

    const contextGrant = dataLifecycle.grantUse({ useKind: 'CONTEXT_DELIVERY', userId, scope });
    await expect(event('turn-context-only', 'bridge-context-only')).resolves.toMatchObject({ outcome: 'DATA_USE_DENIED' });
    expect(agentRuntime.listRuns({ agentRegistrationId: null, state: 'OPEN', after: null, limit: 10 }).runs).toEqual([
      expect.objectContaining({ nativeTurnId: 'turn-context-only', initialContextEligible: true }),
    ]);
    await expect(context('turn-context-only')).resolves.toMatchObject({ outcome: 'EMPTY', runId: expect.any(String), exposureId: expect.any(String) });
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_connector_inbox')?.n).toBe(0);
    dataLifecycle.revokeGrant(contextGrant.permissionId);

    const captureGrant = dataLifecycle.grantUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId, scope });
    await expect(event('turn-capture-only', 'bridge-capture-only')).resolves.toMatchObject({ outcome: 'ACCEPTED' });
    await expect(context('turn-capture-only')).resolves.toMatchObject({ outcome: 'REJECTED', runId: null, exposureId: null });
    expect(agentRuntime.listRuns({ agentRegistrationId: null, state: 'OPEN', after: null, limit: 10 }).runs).toContainEqual(
      expect.objectContaining({ nativeTurnId: 'turn-capture-only', initialContextEligible: false }),
    );
    expect(
      db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM ar_context_delivery_results AS exposure
         JOIN ar_run_coordination_records AS run ON run.run_id = exposure.run_id
         WHERE run.native_turn_id = 'turn-capture-only'`,
      )?.n,
    ).toBe(0);

    dataLifecycle.grantUse({ useKind: 'CONTEXT_DELIVERY', userId, scope });
    await expect(context('turn-capture-only')).resolves.toMatchObject({ outcome: 'REJECTED', runId: null, exposureId: null });
    await expect(event('turn-both', 'bridge-both')).resolves.toMatchObject({ outcome: 'ACCEPTED' });
    await expect(context('turn-both')).resolves.toMatchObject({ outcome: 'EMPTY', runId: expect.any(String), exposureId: expect.any(String) });
    expect(agentRuntime.listRuns({ agentRegistrationId: null, state: 'OPEN', after: null, limit: 10 }).runs).toContainEqual(
      expect.objectContaining({ nativeTurnId: 'turn-both', initialContextEligible: true }),
    );

    const [reverseContext, reverseCapture] = await Promise.all([context('turn-both-reverse'), event('turn-both-reverse', 'bridge-both-reverse')]);
    expect(reverseContext).toMatchObject({ outcome: 'EMPTY', runId: expect.any(String), exposureId: expect.any(String) });
    expect(reverseCapture).toMatchObject({ outcome: 'ACCEPTED' });
    expect(db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ar_run_coordination_records WHERE native_turn_id = 'turn-both-reverse'`)?.n).toBe(1);

    dataLifecycle.revokeGrant(captureGrant.permissionId);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM se_connector_inbox')?.n).toBe(3);
  });

  it('rechecks Context eligibility at the final commit when a grant changes in flight', async () => {
    const deferredContext = new DeferredContextPort('frozen context');
    const sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(db, new ReadModelStore(db)), dataLifecycle);
    const runtime = new AgentRuntime(
      new SqliteAgentRuntimeRepository(db),
      deferredContext,
      1_500,
      eligibilitySnapshot(dataLifecycle, sourceEvidence, userControl),
    );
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
    const settled = pending.catch(() => undefined);
    try {
      await deferredContext.waitForPrepare();
      dataLifecycle.revokeGrant(grant.permissionId);
      deferredContext.release();

      await expect(pending).resolves.toMatchObject({
        outcome: 'REJECTED',
        contextText: null,
        contextPackIdentity: null,
      });
    } finally {
      deferredContext.release();
      await settled;
    }
    const openRuns = runtime.listRuns({ agentRegistrationId: null, state: 'OPEN', after: null, limit: 10 }).runs;
    expect(openRuns).toEqual([
      expect.objectContaining({
        agentRegistrationId: registrationId(),
        nativeTurnId: 'turn-context-in-flight',
        state: 'OPEN',
      }),
    ]);
    const inspection = runtime.inspectRun(openRuns[0]!.runId);
    expect(inspection?.exposures.at(-1)).toMatchObject({ outcome: 'REJECTED' });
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
    const inboxId = db.get<{ inbox_id: string }>('SELECT inbox_id FROM se_connector_inbox')?.inbox_id;
    if (inboxId === undefined) throw new Error('accepted inbox identity missing');
    expect(gateway.drainInboxEvent(inboxId)).toBe('committed');
    expect(db.get<{ kind: string; native_turn_id: string }>(`SELECT kind, native_turn_id FROM ar_run_fact_links WHERE kind = 'SOURCE_TURN'`)).toEqual({
      kind: 'SOURCE_TURN',
      native_turn_id: 'turn-with-gap',
    });
  });
});
