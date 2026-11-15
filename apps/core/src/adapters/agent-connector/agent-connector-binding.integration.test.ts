import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { registerAgentConnectorRoutes } from '../loopback-http/agent-connector-routes.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentConnectorBinding } from './agent-connector-binding.js';
import {
  AGENT_BINDING_CREDENTIAL_SERVICE,
  AGENT_CONNECTOR_CONTRACT_VERSION,
  AgentConnectorAcceptanceSchema,
  agentConnectorCapabilityFingerprint,
} from '@sapilume/contracts/agent-connector-contract';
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
  return (input: { agentRegistrationId: string; connectorInstallationId: string; nativeSessionId: string; nativeTurnId: string }) => {
    const userId = userControl.getState().userId;
    const captureScope = sourceEvidence.connectorCapture.conversationScope({ userId, ...input });
    const { sourceId } = captureScope;
    const barrier = sourceId === null ? null : dataLifecycle.deletionBarrierFor('source', sourceId);
    const context = dataLifecycle.checkEligibility({
      useKind: 'CONTEXT_DELIVERY',
      userId,
      scope: exactDataUseScope({ agent: input.agentRegistrationId, ...(sourceId === null ? {} : { source: sourceId }) }),
    });
    return {
      eligible: captureScope.available && barrier === null && context.eligible,
      conversationCaptureGeneration: captureScope.conversationCaptureGeneration,
      contextPermissionGeneration: context.generation,
      deletionGenerationObserved: barrier?.generation ?? 0,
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
  let sourceEvidence: SourceEvidence;
  let contextPort: DeterministicContextPort;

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
    sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(db, new ReadModelStore(db)), dataLifecycle);
    dataLifecycle.attachSourceDeletion({ participants: [sourceEvidence], retryPolicy: { maxAttempts: 3, delayMs: () => 1 }, claimLeaseMs: 1_000 });
    contextPort = new DeterministicContextPort();
    agentRuntime = new AgentRuntime(new SqliteAgentRuntimeRepository(db), contextPort, 1_500, eligibilitySnapshot(dataLifecycle, sourceEvidence, userControl));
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
        conversationCaptureGeneration: 0,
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
          nativeEvent: null,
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
          nativeEvent: null,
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
  async function generationScenario() {
    const handshake = await bootstrap();
    const secret = (await credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, handshake.bindingKeychainAccount!)) ?? undefined;
    const userId = userControl.getState().userId;
    for (const useKind of ['CONTEXT_DELIVERY', 'NEW_CONVERSATION_CAPTURE'] as const)
      dataLifecycle.grantUse({ useKind, userId, scope: exactDataUseScope({ agent: registrationId() }) });
    const ctx = 'context-without-capture';
    const scopeOf = (nativeTurnId = ctx) =>
      sourceEvidence.connectorCapture.conversationScope({
        userId,
        agentRegistrationId: registrationId(),
        connectorInstallationId: IDENTITY.connectorInstallationId,
        nativeSessionId: 'native-session-1',
        nativeTurnId,
      });
    const deliver = (nativeTurnId = ctx) =>
      connector().deliverContext(
        { ...IDENTITY, nativeSessionId: 'native-session-1', nativeTurnId, taskText: 'synthetic DS01 Context', cwdHint: null },
        secret,
        new AbortController().signal,
      );
    const capture = async (nativeTurnId: string) => {
      const accepted = await connector().exchangeEvent(
        {
          schemaVersion: 2,
          nativeEvent: null,
          ...IDENTITY,
          nativeSessionId: 'native-session-1',
          nativeTurnId,
          eventKind: 'USER_PROMPT_SUBMITTED',
          role: 'USER',
          finality: null,
          bridgeRequestId: `bridge:${nativeTurnId}`,
          cursor: null,
          gap: null,
          cwdHint: null,
          payload: `synthetic:${nativeTurnId}`,
          occurredAtMs: null,
          capturedAtMs: Date.now(),
        },
        secret,
      );
      expect(accepted.outcome).toBe('ACCEPTED');
      if (accepted.inboxId === null) throw new Error('accepted inbox missing');
      expect(gateway.drainInboxEvent(accepted.inboxId)).toBe('committed');
      return sourceEvidence.connectorCapture.inbox(accepted.inboxId)!.captureSourceId;
    };
    const retire = (sourceId: string) => {
      const target = sourceEvidence.findSourceDeletionTarget(sourceId)!;
      const operation = db.transaction(() => {
        const pending = sourceEvidence.markSourceDeletePending(sourceId, target.sourceGeneration);
        return dataLifecycle.beginSourceDeletion(sourceId, pending.sourceGeneration);
      });
      dataLifecycle.driveSourceDeletion(operation.operationId);
      expect(sourceEvidence.readSourceRecord(sourceId)?.lifecycleState).toBe('CONTENT_REMOVED');
      return operation;
    };
    const advanceHead = async () => {
      const before = eligibilitySnapshot(
        dataLifecycle,
        sourceEvidence,
        userControl,
      )({
        agentRegistrationId: registrationId(),
        connectorInstallationId: IDENTITY.connectorInstallationId,
        nativeSessionId: 'native-session-1',
        nativeTurnId: ctx,
      });
      const source0 = await capture('capture-generation-zero');
      expect(scopeOf()).toEqual({ sourceId: source0, conversationCaptureGeneration: 0, available: true });
      retire(source0);
      expect(scopeOf()).toEqual({ sourceId: null, conversationCaptureGeneration: 1, available: true });
      const source1 = await capture('capture-generation-one');
      expect(source1).not.toBe(source0);
      expect(scopeOf()).toEqual({ sourceId: source1, conversationCaptureGeneration: 1, available: true });
      const after = eligibilitySnapshot(
        dataLifecycle,
        sourceEvidence,
        userControl,
      )({
        agentRegistrationId: registrationId(),
        connectorInstallationId: IDENTITY.connectorInstallationId,
        nativeSessionId: 'native-session-1',
        nativeTurnId: ctx,
      });
      expect(after).toEqual({ ...before, conversationCaptureGeneration: 1 });
    };
    const refresh = (runId: string, baseExposureId: string, requestId: string) =>
      connector().requestRunContext(
        { ...IDENTITY, runId, baseExposureId, requestId, queryText: 'synthetic exact refresh' },
        secret,
        new AbortController().signal,
      );
    const exposure = (exposureId: string) => db.get('SELECT * FROM ar_context_delivery_results WHERE exposure_id = ?', exposureId);
    const exposures = (runId: string) => db.all('SELECT * FROM ar_context_delivery_results WHERE run_id = ? ORDER BY attempt_no', runId);
    const noCaptureRows = () => {
      for (const table of ['se_sources', 'se_conversation_heads', 'se_connector_turns']) expect(db.get(`SELECT count(*) AS n FROM ${table}`)).toEqual({ n: 0 });
    };
    return { secret, ctx, scopeOf, deliver, capture, retire, advanceHead, refresh, exposure, exposures, noCaptureRows };
  }

  it('rejects an unrequested old initial generation and permits a new explicit request on the same Context-only Run', async () => {
    const f = await generationScenario();
    const start = connector().observeRunBoundary(
      { ...IDENTITY, nativeSessionId: 'native-session-1', nativeTurnId: f.ctx, eventId: 'ds01-context-start', boundary: 'START', observedAtMs: Date.now() },
      f.secret,
    );
    expect(start).toMatchObject({ outcome: 'RECORDED', runId: expect.any(String) });
    const runId = start.runId!;
    f.noCaptureRows();
    expect(f.exposures(runId)).toEqual([]);
    await f.advanceHead();
    const prepare = vi.spyOn(contextPort, 'prepare');
    const read = vi.spyOn(contextPort, 'readFrozen');
    const rejected = await f.deliver();
    expect(rejected).toMatchObject({ outcome: 'REJECTED', runId, contextText: null, contextPackIdentity: null });
    expect(f.exposure(rejected.exposureId!)).toMatchObject({
      status: 'SETTLED',
      outcome: 'REJECTED',
      detail_code: 'AUTHORIZATION_CHANGED',
      conversation_capture_generation: 0,
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    const fresh = await f.refresh(runId, rejected.exposureId!, randomUUID());
    expect(fresh).toMatchObject({ outcome: 'EMPTY', runId, contextText: '', contextPackIdentity: expect.any(String) });
    expect(f.exposure(fresh.exposureId!)).toMatchObject({ attempt_no: 2, conversation_capture_generation: 1 });
    expect(agentRuntime.findRun(runId)).toMatchObject({ conversationCaptureGeneration: 0 });
  });

  it('denies old settled Context and same-ID replay without rewriting history, then persists a new explicit generation', async () => {
    const f = await generationScenario();
    const initial = await f.deliver();
    const requestId = randomUUID();
    const oldRefresh = await f.refresh(initial.runId!, initial.exposureId!, requestId);
    expect(oldRefresh).toMatchObject({ outcome: 'EMPTY' });
    f.noCaptureRows();
    const before = f.exposures(initial.runId!);
    await f.advanceHead();
    const prepare = vi.spyOn(contextPort, 'prepare');
    const read = vi.spyOn(contextPort, 'readFrozen');
    await expect(f.deliver()).resolves.toMatchObject({ outcome: 'REJECTED', exposureId: initial.exposureId, contextText: null, contextPackIdentity: null });
    for (const exposureId of [initial.exposureId!, oldRefresh.exposureId!])
      await expect(
        connector().replayContext({ ...IDENTITY, nativeSessionId: 'native-session-1', nativeTurnId: f.ctx, runId: initial.runId!, exposureId }, f.secret),
      ).resolves.toMatchObject({ outcome: 'REJECTED', contextText: null, contextPackIdentity: null });
    await expect(f.refresh(initial.runId!, initial.exposureId!, requestId)).resolves.toMatchObject({
      outcome: 'REJECTED',
      exposureId: oldRefresh.exposureId,
      contextText: null,
      contextPackIdentity: null,
    });
    expect(f.exposures(initial.runId!)).toEqual(before);
    expect(prepare).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    const fresh = await f.refresh(initial.runId!, oldRefresh.exposureId!, randomUUID());
    expect(fresh).toMatchObject({ outcome: 'EMPTY', contextPackIdentity: expect.any(String) });
    expect(f.exposure(fresh.exposureId!)).toMatchObject({ attempt_no: 3, conversation_capture_generation: 1 });
    db.close();
    db = openDatabase(join(dir, 'test.db'), 5_000);
    runMigrations(db, defaultMigrationsDir);
    expect(new SqliteAgentRuntimeRepository(db).findRunById(initial.runId!)).toMatchObject({ conversationCaptureGeneration: 0 });
    expect(f.exposures(initial.runId!).slice(0, 2)).toEqual(before);
    expect(f.exposure(fresh.exposureId!)).toMatchObject({ conversation_capture_generation: 1 });
  });

  it.each(['INITIAL', 'EXPLICIT_REFRESH'] as const)('does not join a preparing old %s after the real conversation head advances', async (kind) => {
    const f = await generationScenario();
    const initial = kind === 'INITIAL' ? null : await f.deliver();
    const initialRow = initial === null ? null : f.exposure(initial.exposureId!);
    const requestId = randomUUID();
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const permit = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prepare = contextPort.prepare.bind(contextPort);
    const spy = vi.spyOn(contextPort, 'prepare').mockImplementationOnce(async (request) => {
      entered();
      await permit;
      return prepare(request);
    });
    const request = () => (kind === 'INITIAL' ? f.deliver() : f.refresh(initial!.runId!, initial!.exposureId!, requestId));
    const pending = request();
    const drained = pending.catch(() => undefined);
    let duplicate: ReturnType<typeof request> | undefined;
    try {
      await started;
      const preparing = db.get<{ run_id: string; exposure_id: string }>(
        `SELECT run.run_id, exposure.exposure_id FROM ar_run_coordination_records AS run
        JOIN ar_context_delivery_results AS exposure USING (run_id) WHERE run.native_turn_id = ? AND exposure.status='PREPARING'`,
        f.ctx,
      )!;
      expect(f.exposure(preparing.exposure_id)).toMatchObject({ conversation_capture_generation: 0 });
      await f.advanceHead();
      duplicate = request();
      let observed: unknown;
      void duplicate.then(
        (value) => {
          observed = value;
        },
        (error) => {
          observed = error;
        },
      );
      await vi.waitFor(() =>
        expect(observed).toMatchObject({ outcome: 'REJECTED', runId: preparing.run_id, exposureId: preparing.exposure_id, contextPackIdentity: null }),
      );
      expect(f.exposure(preparing.exposure_id)).toMatchObject({
        status: 'SETTLED',
        outcome: 'REJECTED',
        detail_code: 'AUTHORIZATION_CHANGED',
        context_pack_identity: null,
      });
      expect(spy).toHaveBeenCalledTimes(1);
      release();
      await expect(pending).resolves.toMatchObject({ outcome: 'REJECTED', exposureId: preparing.exposure_id, contextText: null, contextPackIdentity: null });
      if (initial !== null) expect(f.exposure(initial.exposureId!)).toEqual(initialRow);
      expect(f.exposures(preparing.run_id)).toHaveLength(kind === 'INITIAL' ? 1 : 2);
      const fresh = await f.refresh(preparing.run_id, preparing.exposure_id, randomUUID());
      expect(fresh).toMatchObject({ outcome: 'EMPTY', contextPackIdentity: expect.any(String) });
      expect(f.exposure(fresh.exposureId!)).toMatchObject({ conversation_capture_generation: 1, attempt_no: kind === 'INITIAL' ? 2 : 3 });
    } finally {
      release();
      await drained;
      await duplicate?.catch(() => undefined);
    }
  });

  it('keeps a captured deleted family rejected while a new turn in the same session remains usable', async () => {
    const f = await generationScenario();
    const oldSource = await f.capture(f.ctx);
    const initial = await f.deliver();
    const history = f.exposures(initial.runId!);
    f.retire(oldSource);
    const newSource = await f.capture('fresh-bound-turn');
    expect(f.scopeOf()).toEqual({ sourceId: oldSource, conversationCaptureGeneration: 0, available: false });
    expect(f.scopeOf('fresh-bound-turn')).toEqual({ sourceId: newSource, conversationCaptureGeneration: 1, available: true });
    await expect(f.refresh(initial.runId!, initial.exposureId!, randomUUID())).resolves.toMatchObject({
      outcome: 'REJECTED',
      detailCode: 'CONTEXT_DELIVERY_DENIED',
      contextText: null,
      contextPackIdentity: null,
    });
    expect(f.exposures(initial.runId!)).toEqual(history);
    const fresh = await f.deliver('fresh-bound-turn');
    expect(fresh).toMatchObject({ outcome: 'EMPTY' });
    expect(f.exposure(fresh.exposureId!)).toMatchObject({ conversation_capture_generation: 1 });
  });
  it('keeps queued and repeated HTTP events bound through two real same-session Source deletions', async () => {
    const f = await generationScenario();
    const server = Fastify();
    registerAgentConnectorRoutes({
      app: server,
      options: {
        connectorBootstrapCredential: 'synthetic-bootstrap',
        connectorFor: (type) => (type === IDENTITY.agentType ? connector() : null),
        retireSessionObservation: () => Promise.resolve(),
      },
      requestSignal: () => new AbortController().signal,
      sendError: (reply, statusCode, code) => reply.code(statusCode).send({ error: { code } }),
    });
    const post = async (nativeTurnId: string, assistant = false, replay = false) => {
      const response = await server.inject({
        method: 'POST',
        url: '/internal/v2/connector/events',
        headers: { 'x-sapilume-contract-version': String(AGENT_CONNECTOR_CONTRACT_VERSION), 'x-sapilume-agent-binding': f.secret! },
        payload: {
          schemaVersion: 2,
          nativeEvent: null,
          ...IDENTITY,
          nativeSessionId: 'native-session-1',
          nativeTurnId,
          eventKind: assistant ? 'ASSISTANT_STOP_OBSERVED' : 'USER_PROMPT_SUBMITTED',
          role: assistant ? 'ASSISTANT' : 'USER',
          finality: assistant ? 'TERMINAL' : null,
          bridgeRequestId: `${nativeTurnId}:${assistant}:${replay}`,
          cursor: null,
          gap: null,
          cwdHint: null,
          payload: `synthetic:${nativeTurnId}:${assistant}`,
          occurredAtMs: null,
          capturedAtMs: Date.now(),
        },
      });
      expect(response.statusCode).toBe(200);
      return AgentConnectorAcceptanceSchema.parse(response.json());
    };
    try {
      const oldUser = await post('queued-old');
      const oldAssistant = await post('queued-old', true);
      expect(oldUser.outcome).toBe('ACCEPTED');
      expect(oldAssistant.outcome).toBe('ACCEPTED');
      const oldId = sourceEvidence.connectorCapture.inbox(oldUser.inboxId!)!.captureSourceId;
      const deletion = f.retire(oldId);
      expect(gateway.drainInboxEvent(oldUser.inboxId!)).toBe('discarded');
      expect(gateway.drainInboxEvent(oldAssistant.inboxId!)).toBe('discarded');
      for (const assistant of [false, true])
        expect(await post('queued-old', assistant, true)).toMatchObject({
          outcome: 'NO_CHANGE_IDEMPOTENT',
          inboxId: assistant ? oldAssistant.inboxId : oldUser.inboxId,
        });
      expect(db.get('SELECT count(*) AS n FROM se_source_revisions')).toEqual({ n: 0 });
      const freshUser = await post('fresh-one');
      const freshAssistant = await post('fresh-one', true);
      expect(freshUser.outcome).toBe('ACCEPTED');
      expect(freshAssistant.outcome).toBe('ACCEPTED');
      expect(gateway.drainInboxEvent(freshUser.inboxId!)).toBe('committed');
      expect(gateway.drainInboxEvent(freshAssistant.inboxId!)).toBe('committed');
      const newId = sourceEvidence.connectorCapture.inbox(freshUser.inboxId!)!.captureSourceId;
      expect(newId).not.toBe(oldId);
      expect(sourceEvidence.connectorCapture.inbox(freshAssistant.inboxId!)!.captureSourceId).toBe(newId);
      expect(db.get('SELECT count(*) AS n FROM ar_run_fact_links WHERE source_id=?', newId)).toEqual({ n: 2 });
      const head = db.get('SELECT generation,active_source_id FROM se_conversation_heads');
      dataLifecycle.driveSourceDeletion(deletion.operationId);
      expect(db.get('SELECT generation,active_source_id FROM se_conversation_heads')).toEqual(head);
      f.retire(newId);
      const newest = await post('fresh-two');
      expect(newest.outcome).toBe('ACCEPTED');
      expect(gateway.drainInboxEvent(newest.inboxId!)).toBe('committed');
      expect(sourceEvidence.readSourceRecord(sourceEvidence.connectorCapture.inbox(newest.inboxId!)!.captureSourceId)).toMatchObject({
        conversationCaptureGeneration: 2,
        lifecycleState: 'ACTIVE',
      });
      expect(db.get('SELECT count(*) AS n FROM se_connector_turns')).toEqual({ n: 5 });
      expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    } finally {
      await server.close();
    }
  });
});
