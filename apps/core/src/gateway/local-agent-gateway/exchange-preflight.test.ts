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
import type { DataUseKind } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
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

describe('LocalAgentGateway exchange preflight (default-deny boundary)', () => {
  let dir: string;
  let db: SqliteDatabase;
  let userControl: UserControl;
  let dataLifecycle: DataLifecycle;
  let credentials: SecureCredentialStore;
  let gateway: LocalAgentGateway;
  let registrationId: string;
  let bindingSecret: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-preflight-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    userControl = new UserControl(new SqliteUserControlRepository(db));
    dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    credentials = new InMemorySecureCredentialStore();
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
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function preflight(overrides: Record<string, unknown> = {}) {
    return gateway.handleExchangePreflight(
      {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        nativeSessionId: 'native-session-1',
        eventKind: 'USER_PROMPT_SUBMITTED',
        nativeTurnId: 'turn-1',
        projectHint: { cwd: '/Users/alice/work' },
        ...overrides,
      } as never,
      bindingSecret,
    );
  }

  it('denies by default even when connected: both uses revoked', async () => {
    const alpha = userControl.createProject('Alpha');
    userControl.setAgentDefaultProject(registrationId, alpha.projectId);

    const decision = await preflight();
    expect(decision).toMatchObject({
      outcome: 'DATA_USE_DENIED',
      projectResolution: 'AUTHORIZED_DEFAULT',
      projectId: alpha.projectId,
      captureEligible: false,
      contextEligible: false,
    });
  });

  it('covers all four capture/context combinations independently', async () => {
    const alpha = userControl.createProject('Alpha');
    userControl.setAgentDefaultProject(registrationId, alpha.projectId);

    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    let decision = await preflight();
    expect(decision).toMatchObject({
      outcome: 'ELIGIBLE',
      captureEligible: true,
      contextEligible: false,
      captureGeneration: 2,
      contextGeneration: null,
    });

    dataLifecycle.grantScopedUse({ useKind: 'CONTEXT_DELIVERY', userId: userControl.getState().userId });
    decision = await preflight();
    expect(decision).toMatchObject({
      outcome: 'ELIGIBLE',
      captureEligible: true,
      contextEligible: true,
      captureGeneration: 2,
      contextGeneration: 2,
    });

    revokeEveryGrantOfKind(dataLifecycle, 'NEW_CONVERSATION_CAPTURE');
    decision = await preflight();
    expect(decision).toMatchObject({
      outcome: 'ELIGIBLE',
      captureEligible: false,
      contextEligible: true,
      captureGeneration: null,
      contextGeneration: 2,
    });

    revokeEveryGrantOfKind(dataLifecycle, 'CONTEXT_DELIVERY');
    decision = await preflight();
    expect(decision).toMatchObject({
      outcome: 'DATA_USE_DENIED',
      captureEligible: false,
      contextEligible: false,
    });
  });

  it('makes only the granted Project eligible: scoped grants are the eligibility truth', async () => {
    const alpha = userControl.createProject('Alpha');
    const beta = userControl.createProject('Beta');
    userControl.setAgentDefaultProject(registrationId, alpha.projectId);
    userControl.upsertAgentProjectMapping({
      agentRegistrationId: registrationId,
      connectorInstallationId: null,
      kind: 'cwd',
      key: '/Users/alice/beta',
      projectId: beta.projectId,
    });

    // A capture grant scoped to Alpha covers the default-project turn only.
    dataLifecycle.grantScopedUse({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      userId: userControl.getState().userId,
      projectId: alpha.projectId,
    });
    const alphaDecision = await preflight();
    expect(alphaDecision).toMatchObject({
      outcome: 'ELIGIBLE',
      projectId: alpha.projectId,
      captureEligible: true,
    });
    const betaDecision = await preflight({ projectHint: { cwd: '/Users/alice/beta' } });
    expect(betaDecision).toMatchObject({
      outcome: 'DATA_USE_DENIED',
      projectId: beta.projectId,
      captureEligible: false,
    });

    // A user-wide grant covers every Project again; revoking it re-denies Beta.
    dataLifecycle.grantScopedUse({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      userId: userControl.getState().userId,
    });
    const covered = await preflight({ projectHint: { cwd: '/Users/alice/beta' } });
    expect(covered).toMatchObject({ outcome: 'ELIGIBLE', captureEligible: true });
    revokeEveryGrantOfKind(dataLifecycle, 'NEW_CONVERSATION_CAPTURE');
    const revoked = await preflight({ projectHint: { cwd: '/Users/alice/beta' } });
    expect(revoked).toMatchObject({ outcome: 'DATA_USE_DENIED', captureEligible: false });
  });

  it('resolves EXACT mappings and reports AMBIGUOUS and UNBOUND without granting', async () => {
    const alpha = userControl.createProject('Alpha');
    const beta = userControl.createProject('Beta');
    userControl.upsertAgentProjectMapping({
      agentRegistrationId: registrationId,
      connectorInstallationId: null,
      kind: 'cwd',
      key: '/Users/alice/work',
      projectId: alpha.projectId,
    });

    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    const exact = await preflight();
    expect(exact).toMatchObject({
      outcome: 'ELIGIBLE',
      projectResolution: 'EXACT',
      projectId: alpha.projectId,
    });

    userControl.upsertAgentProjectMapping({
      agentRegistrationId: registrationId,
      connectorInstallationId: 'codex-installation-1',
      kind: 'native_session',
      key: 'native-session-1',
      projectId: beta.projectId,
    });
    const ambiguous = await preflight();
    expect(ambiguous).toMatchObject({
      outcome: 'PROJECT_AMBIGUOUS',
      projectResolution: 'AMBIGUOUS',
      captureEligible: false,
    });

    userControl.removeAgentProjectMapping(
      userControl
        .listAgentProjectMappings(registrationId)
        .find((mapping) => mapping.kind === 'cwd')?.mappingId as string,
    );
    userControl.removeAgentProjectMapping(
      userControl
        .listAgentProjectMappings(registrationId)
        .find((mapping) => mapping.kind === 'native_session')?.mappingId as string,
    );
    const unbound = await preflight();
    expect(unbound).toMatchObject({
      outcome: 'PROJECT_UNBOUND',
      projectResolution: 'UNBOUND',
      captureEligible: false,
    });
  });

  it('rejects content events without a native turn id before anything else', async () => {
    const decision = await preflight({ nativeTurnId: null });
    expect(decision).toMatchObject({
      outcome: 'CODEX_NATIVE_TURN_ID_MISSING',
      captureEligible: false,
      contextEligible: false,
    });
  });

  it('rejects when the switch is off, even with granted permissions', async () => {
    dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
    userControl.setAgentConnectionPreference(registrationId, 'disabled');
    gateway.handlePreferenceDisabled(registrationId);

    const decision = await preflight();
    expect(decision.outcome).toBe('AGENT_DISABLED');
  });

  it('leaves no turn identity, content or digest behind on denial', async () => {
    const alpha = userControl.createProject('Alpha');
    userControl.setAgentDefaultProject(registrationId, alpha.projectId);

    const decision = await preflight({ nativeTurnId: 'turn-secret-xyz' });
    expect(decision.outcome).toBe('DATA_USE_DENIED');

    for (const table of [
      'lag_agent_sessions',
      'uc_agent_registrations',
      'uc_agent_connection_preferences',
      'uc_local_agent_bindings',
      'dl_data_use_grants',
    ]) {
      const rows = db.all(`SELECT * FROM ${table}`);
      expect(JSON.stringify(rows)).not.toContain('turn-secret-xyz');
    }
  });

  it('rejects forged or missing binding tokens without resolving anything', async () => {
    await expect(
      gateway.handleExchangePreflight(
        {
          agentType: 'codex',
          codexInstallationId: 'codex-installation-1',
          nativeSessionId: 'native-session-1',
          eventKind: 'USER_PROMPT_SUBMITTED',
          nativeTurnId: 'turn-1',
          projectHint: null,
        },
        'forged',
      ),
    ).rejects.toMatchObject({ code: 'AGENT_BINDING_INVALID' });
    await expect(
      gateway.handleExchangePreflight(
        {
          agentType: 'codex',
          codexInstallationId: 'codex-installation-1',
          nativeSessionId: 'native-session-1',
          eventKind: 'USER_PROMPT_SUBMITTED',
          nativeTurnId: 'turn-1',
          projectHint: null,
        },
        undefined,
      ),
    ).rejects.toMatchObject({ code: 'AGENT_BINDING_INVALID' });
  });
});
