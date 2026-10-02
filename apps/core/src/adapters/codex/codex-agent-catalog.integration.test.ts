import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { openDatabase, type SqliteDatabase } from '../sqlite/database.js';
import { runMigrations } from '../sqlite/migrations.js';
import { SqliteUserControlRepository } from '../sqlite/user-control-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { SqliteAgentRuntimeRepository } from '../sqlite/agent-runtime-repository.js';
import { SqliteSourceEvidenceRepository } from '../sqlite/source-evidence-repository.js';
import { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import { DeterministicContextPort } from '../../test-support/deterministic-context.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { UserControl } from '../../modules/user-control/user-control.js';
import { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import { SqliteDataLifecycleRepository } from '../sqlite/data-lifecycle-repository.js';
import { InMemorySecureCredentialStore } from '../../platform/platform-adapter.js';
import { SUPPORTED_AGENT_CATALOG, createSupportedAgentCatalog } from '../../modules/user-control/agent-catalog.js';
import { AgentProviderRegistry, type AgentProvider } from '../../gateway/local-agent-gateway/agent-provider-registry.js';
import { AgentCatalogService } from '../../gateway/local-agent-gateway/agent-catalog-service.js';
import { agentTypeId } from '../../modules/user-control/user-control-contract.js';
import { CodexAgentAdapter } from './codex-agent-adapter.js';
import { InMemoryAgentSessionStore } from '../../gateway/local-agent-gateway/agent-session-store.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { LocalAgentGateway } from '../../gateway/local-agent-gateway/local-agent-gateway.js';
import {
  compareVersions,
  type CodexInstallationProbe,
  type CodexPluginProbe,
  type CodexPluginStatus,
  type CodexProbeResult,
  type CodexSurfaceProbe,
} from './codex-observation.js';

function probeReturning(result: CodexProbeResult): CodexInstallationProbe {
  return { probeCodex: () => Promise.resolve(result) };
}

const ABSENT: CodexSurfaceProbe = { version: null, error: null };

function surface(version: string): CodexSurfaceProbe {
  return { version, error: null };
}

function failing(error: string): CodexSurfaceProbe {
  return { version: null, error };
}

const NOT_FOUND: CodexProbeResult = {
  cli: ABSENT,
  desktop: ABSENT,
  ideExtensionDetected: false,
  ideExtensionError: null,
  codexInstallationId: null,
  codexInstallationIdError: null,
};

const CLI_COMPATIBLE: CodexProbeResult = {
  cli: surface('0.142.0'),
  desktop: ABSENT,
  ideExtensionDetected: false,
  ideExtensionError: null,
  codexInstallationId: 'codex-installation-1',
  codexInstallationIdError: null,
};

const PLUGIN_NOT_INSTALLED: CodexPluginStatus = {
  marketplaceRegistered: false,
  marketplaceSource: null,
  pluginRegistered: false,
  cachePresent: false,
  pluginInstalled: false,
  pluginEnabled: false,
  installedVersion: null,
  mcpServerConfigured: false,
  definitionDigest: null,
  error: null,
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

function pluginProbeReturning(status: CodexPluginStatus): CodexPluginProbe {
  return { probeCodexPlugin: () => Promise.resolve(status) };
}

function thrownBy(operation: () => unknown): unknown {
  try {
    operation();
  } catch (error) {
    return error;
  }
  throw new Error('expected operation to throw');
}

function codexProvider(gateway: LocalAgentGateway) {
  const entry = gateway.listAgents().find((agent) => agent.agentType === 'codex');
  if (entry?.provider === null || entry === undefined) {
    throw new Error('Codex provider is unavailable');
  }
  return entry.provider;
}

describe('compareVersions', () => {
  it('orders semantic versions numerically', () => {
    expect(compareVersions('0.142.0', '0.142.0')).toBe(0);
    expect(compareVersions('0.141.9', '0.142.0')).toBeLessThan(0);
    expect(compareVersions('0.142.1', '0.142.0')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0', '0.999.99')).toBeGreaterThan(0);
    expect(compareVersions('0.9.0', '0.10.0')).toBeLessThan(0);
  });
});

describe('LocalAgentGateway catalog sync', () => {
  let dir: string;
  let db: SqliteDatabase;
  let userControl: UserControl;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-gateway-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    userControl = new UserControl(new SqliteUserControlRepository(db));
  });

  afterEach(() => {
    productionResourceCleanupPolicy.run('Codex catalog fixture cleanup failed', [() => db?.close(), () => rmSync(dir, { recursive: true, force: true })]);
  });

  function gatewayWith(probe: CodexInstallationProbe, pluginProbe: CodexPluginProbe = pluginProbeReturning(PLUGIN_NOT_INSTALLED)): LocalAgentGateway {
    const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db, new ReadModelStore(db)));
    const sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(db, new ReadModelStore(db)), dataLifecycle);
    const sessions = new InMemoryAgentSessionStore();
    const agentRuntime = new AgentRuntime(new SqliteAgentRuntimeRepository(db), new DeterministicContextPort(), 1500, () => ({
      eligible: true,
      contextPermissionGeneration: 1,
      deletionGenerationObserved: 0,
    }));
    const adapter = new CodexAgentAdapter({
      probes: { installation: probe, plugin: pluginProbe },
      userControl,
      sessions,
      credentials: new InMemorySecureCredentialStore(),
      bindingCredentialAccount: () => 'binding-test-codex',
      observeHistorySession: () => {},
      sourceEvidence,
      dataLifecycle,
      limits: { inboxMaxPendingEvents: 1000, inboxMaxPendingPayloadBytes: 32 * 1024 * 1024 },
      agentRuntime,
      database: db,
    });
    return new LocalAgentGateway({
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
  }

  it('keeps all current supported products in the display catalog without registering missing providers', () => {
    expect(SUPPORTED_AGENT_CATALOG.list()).toHaveLength(6);
  });

  it('composes a future catalog provider through the real UserControl and directory path', async () => {
    const futureType = agentTypeId('future-agent');
    const futureCatalog = createSupportedAgentCatalog([
      ...SUPPORTED_AGENT_CATALOG.list(),
      {
        ...SUPPORTED_AGENT_CATALOG.list()[0]!,
        agentType: futureType,
        displayName: 'Future Agent',
        surfaces: SUPPORTED_AGENT_CATALOG.list()[0]!.surfaces.map((surface) => ({
          ...surface,
          evidence: surface.evidence.map((evidence) => ({
            ...evidence,
            contractVersion: 'future-v1',
          })),
        })),
      },
    ]);
    const observation = {
      usable: true,
      installationId: 'future-installation',
      installationIdError: null,
      definitionDigest: null,
      integration: null,
      connection: () => ({
        state: 'CONNECTED' as const,
        reason: null,
        surfaces: [],
        integration: null,
      }),
    };
    const provider: AgentProvider = {
      descriptor: () => ({
        agentType: futureType,
        surfaceId: 'tui',
        contractVersion: 'future-v1',
        contextRefreshSurface: 'NONE',
        capabilityExecution: false,
        gapIssueObjectKeys: ['future-gap'],
      }),
      observe: async () => observation,
      commitObservation: () => {},
      currentObservation: () => observation,
      connectorPort: () => {
        throw new Error('future catalog fixture does not expose a connector port');
      },
      rebindAgent: async () => {},
    };
    const futureUserControl = new UserControl(new SqliteUserControlRepository(db), null, futureCatalog);
    const service = new AgentCatalogService({
      userControl: futureUserControl,
      providers: new AgentProviderRegistry([provider], futureCatalog),
      sessions: new InMemoryAgentSessionStore(),
      transaction: (operation) => db.transaction(operation),
      countOpenConnectorGaps: (objectKeys) => objectKeys.length,
    });

    await service.syncCatalog({ initialDeploymentSync: true });

    const listed = service.listAgents().find(({ agentType }) => agentType === futureType);
    expect(listed).toMatchObject({
      displayName: 'Future Agent',
      provider: {
        adapter: { surfaceId: 'tui', contractVersion: 'future-v1' },
        preference: 'enabled',
        openGapCount: 1,
        observed: { state: 'CONNECTED' },
      },
    });
    expect(listed?.provider?.adapter).toEqual({
      agentType: futureType,
      surfaceId: 'tui',
      contractVersion: 'future-v1',
      capabilityExecution: false,
    });
  });

  it('defaults a detected compatible Codex to enabled on the first deployment sync', async () => {
    const gateway = gatewayWith(probeReturning(CLI_COMPATIBLE));
    await gateway.syncCatalog({ initialDeploymentSync: true });

    const agents = gateway.listAgents();
    expect(agents).toHaveLength(6);
    expect(agents.find((agent) => agent.agentType === 'codex')).toMatchObject({
      agentType: 'codex',
      displayName: 'Codex',
      provider: {
        preference: 'enabled',
        observed: {
          state: 'CONNECTING',
          reason: { code: 'CODEX_PLUGIN_NOT_INSTALLED' },
          surfaces: expect.arrayContaining([expect.objectContaining({ surfaceId: 'cli', version: '0.142.0', detected: true })]),
        },
      },
    });
  });

  it('defaults an undetected Codex to disabled and reports WAITING_FOR_AGENT', async () => {
    const gateway = gatewayWith(probeReturning(NOT_FOUND));
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(codexProvider(gateway)).toMatchObject({
      preference: 'disabled',
      observed: { state: 'WAITING_FOR_AGENT', reason: { code: 'CODEX_NOT_FOUND' } },
    });
  });

  it('keeps a later detection disabled when the first deployment found nothing', async () => {
    const gateway = gatewayWith(probeReturning(NOT_FOUND));
    await gateway.syncCatalog({ initialDeploymentSync: true });
    expect(codexProvider(gateway).preference).toBe('disabled');

    // Codex gets installed after the first deployment; later syncs must not
    // auto-enable it — the user opens the switch manually.
    const later = gatewayWith(probeReturning(CLI_COMPATIBLE));
    await later.syncCatalog({ initialDeploymentSync: false });

    expect(codexProvider(later)).toMatchObject({
      preference: 'disabled',
      observed: { state: 'CONNECTING', reason: { code: 'CODEX_PLUGIN_NOT_INSTALLED' } },
    });
  });

  it('serializes concurrent catalog observations in request order', async () => {
    let probeCount = 0;
    const events: string[] = [];
    let releaseFirst!: () => void;
    let announceFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      announceFirst = resolve;
    });
    const firstCanFinish = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const gateway = gatewayWith({
      probeCodex: async () => {
        probeCount += 1;
        if (probeCount === 1) {
          events.push('first-started');
          announceFirst();
          await firstCanFinish;
          events.push('first-finished');
          return NOT_FOUND;
        }
        events.push('second-started');
        return CLI_COMPATIBLE;
      },
    });

    const first = gateway.syncCatalog({ initialDeploymentSync: true });
    let second: Promise<unknown> | null = null;
    try {
      await firstStarted;
      second = gateway.syncCatalog({ initialDeploymentSync: false });
      await Promise.resolve();
      expect(probeCount).toBe(1);

      releaseFirst();
      await Promise.all([first, second]);
      expect(events).toEqual(['first-started', 'first-finished', 'second-started']);
      expect(codexProvider(gateway)).toMatchObject({
        preference: 'disabled',
        observed: { state: 'CONNECTING', reason: { code: 'CODEX_PLUGIN_NOT_INSTALLED' } },
      });
    } finally {
      releaseFirst();
      await Promise.allSettled(second === null ? [first] : [first, second]);
    }
  });

  it('does not publish a new observed catalog when its commit participant fails', async () => {
    let observed: CodexProbeResult = NOT_FOUND;
    const gateway = gatewayWith({ probeCodex: () => Promise.resolve(observed) });
    await gateway.syncCatalog({ initialDeploymentSync: true });
    expect(codexProvider(gateway).observed.state).toBe('WAITING_FOR_AGENT');

    observed = CLI_COMPATIBLE;
    await expect(
      gateway.syncCatalog({
        initialDeploymentSync: false,
        onCommit: () => {
          throw new Error('activity commit rejected');
        },
      }),
    ).rejects.toThrow('activity commit rejected');

    expect(codexProvider(gateway)).toMatchObject({
      preference: 'disabled',
      observed: { state: 'WAITING_FOR_AGENT', reason: { code: 'CODEX_NOT_FOUND' } },
    });

    await gateway.syncCatalog({ initialDeploymentSync: false });
    expect(codexProvider(gateway)).toMatchObject({
      preference: 'disabled',
      observed: { state: 'CONNECTING', reason: { code: 'CODEX_PLUGIN_NOT_INSTALLED' } },
    });
  });

  it('never auto-enables an agent the user turned off', async () => {
    const gateway = gatewayWith(probeReturning(CLI_COMPATIBLE));
    await gateway.syncCatalog({ initialDeploymentSync: true });
    const registrationId = codexProvider(gateway).agentRegistrationId;
    userControl.setAgentConnectionPreference(registrationId, 'disabled');

    const resynced = gatewayWith(probeReturning(CLI_COMPATIBLE));
    await resynced.syncCatalog({ initialDeploymentSync: false });

    expect(codexProvider(resynced).preference).toBe('disabled');
  });

  it('creates later-appearing catalog entries as disabled even when detected', async () => {
    // A registration created outside the initial deployment sync (for example
    // a catalog entry added by a product update) never defaults to enabled.
    const gateway = gatewayWith(probeReturning(CLI_COMPATIBLE));
    await gateway.syncCatalog({ initialDeploymentSync: false });

    expect(codexProvider(gateway).preference).toBe('disabled');
  });

  it('reports a CLI-only detection as connectable', async () => {
    const gateway = gatewayWith(probeReturning(CLI_COMPATIBLE));
    await gateway.syncCatalog({ initialDeploymentSync: true });

    const observed = codexProvider(gateway).observed;
    expect(observed).toMatchObject({
      state: 'CONNECTING',
      surfaces: [
        expect.objectContaining({ surfaceId: 'cli', version: '0.142.0', detected: true }),
        expect.objectContaining({ surfaceId: 'desktop', version: null, detected: false }),
        expect.objectContaining({ surfaceId: 'ide-extension', detected: false }),
      ],
    });
  });

  it('reports a desktop-only detection as an unsupported native surface', async () => {
    const gateway = gatewayWith(probeReturning({ ...NOT_FOUND, desktop: surface('0.142.0') }));
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(codexProvider(gateway)).toMatchObject({
      preference: 'disabled',
      observed: {
        state: 'INCOMPATIBLE',
        reason: { code: 'CODEX_SURFACE_UNSUPPORTED' },
        surfaces: expect.arrayContaining([expect.objectContaining({ surfaceId: 'desktop', version: '0.142.0', detected: true })]),
      },
    });
  });

  it('reports CLI and desktop together without double counting', async () => {
    const gateway = gatewayWith(probeReturning({ ...CLI_COMPATIBLE, desktop: surface('0.143.1') }));
    await gateway.syncCatalog({ initialDeploymentSync: true });

    const agents = gateway.listAgents();
    expect(agents).toHaveLength(6);
    expect(codexProvider(gateway).observed).toMatchObject({
      state: 'CONNECTING',
      surfaces: expect.arrayContaining([
        expect.objectContaining({ surfaceId: 'cli', version: '0.142.0' }),
        expect.objectContaining({ surfaceId: 'desktop', version: '0.143.1' }),
      ]),
    });
  });

  it('uses only the catalog TUI surface for compatibility', async () => {
    const outdatedCli: CodexProbeResult = {
      cli: surface('0.100.0'),
      desktop: surface('0.142.0'),
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: 'codex-installation-1',
      codexInstallationIdError: null,
    };
    const gateway = gatewayWith(probeReturning(outdatedCli));
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(codexProvider(gateway)).toMatchObject({
      preference: 'disabled',
      observed: { state: 'INCOMPATIBLE', reason: { code: 'CODEX_VERSION_UNSUPPORTED' } },
    });

    const outdatedDesktop: CodexProbeResult = {
      cli: surface('0.142.0'),
      desktop: surface('0.100.0'),
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: null,
      codexInstallationIdError: null,
    };
    const second = gatewayWith(probeReturning(outdatedDesktop));
    await second.syncCatalog({ initialDeploymentSync: false });
    expect(codexProvider(second).observed.state).toBe('CONNECTING');
  });

  it('keeps a desktop observation visible without using it to hide a CLI probe failure', async () => {
    const gateway = gatewayWith(
      probeReturning({
        cli: failing('codex --version timed out'),
        desktop: surface('0.142.0'),
        ideExtensionDetected: false,
        ideExtensionError: null,
        codexInstallationId: 'codex-installation-1',
        codexInstallationIdError: null,
      }),
    );
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(codexProvider(gateway)).toMatchObject({
      preference: 'disabled',
      observed: {
        state: 'ERROR',
        reason: { code: 'CODEX_PROBE_FAILED' },
        surfaces: expect.arrayContaining([expect.objectContaining({ surfaceId: 'desktop', version: '0.142.0', detected: true })]),
      },
    });
  });

  it('reports ERROR only when no surface produced usable facts', async () => {
    const gateway = gatewayWith(
      probeReturning({
        cli: failing('codex --version timed out'),
        desktop: ABSENT,
        ideExtensionDetected: false,
        ideExtensionError: null,
        codexInstallationId: null,
        codexInstallationIdError: null,
      }),
    );
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(codexProvider(gateway)).toMatchObject({
      preference: 'disabled',
      observed: { state: 'ERROR', reason: { code: 'CODEX_PROBE_FAILED' } },
    });
  });

  it('does not enable or report usable when the Codex installation identity is unreadable', async () => {
    const gateway = gatewayWith(
      probeReturning({
        ...CLI_COMPATIBLE,
        codexInstallationId: null,
        codexInstallationIdError: 'EACCES: installation_id',
      }),
    );
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(codexProvider(gateway)).toMatchObject({
      preference: 'disabled',
      observed: { state: 'ERROR', reason: { code: 'CODEX_PROBE_FAILED' } },
    });
  });

  it('does not use an unsupported desktop version to hide a TUI probe error', async () => {
    const gateway = gatewayWith(
      probeReturning({
        cli: failing('codex --version timed out'),
        desktop: surface('0.100.0'),
        ideExtensionDetected: false,
        ideExtensionError: null,
        codexInstallationId: null,
        codexInstallationIdError: null,
      }),
    );
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(codexProvider(gateway).observed).toMatchObject({
      state: 'ERROR',
      reason: { code: 'CODEX_PROBE_FAILED' },
    });
  });

  it('reports an IDE-only detection as incompatible, never as supported', async () => {
    const gateway = gatewayWith(probeReturning({ ...NOT_FOUND, ideExtensionDetected: true }));
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(codexProvider(gateway)).toMatchObject({
      preference: 'disabled',
      observed: { state: 'INCOMPATIBLE', reason: { code: 'CODEX_SURFACE_UNSUPPORTED' } },
    });
  });

  it('reports an IDE metadata probe failure instead of claiming Codex is absent', async () => {
    const gateway = gatewayWith(probeReturning({ ...NOT_FOUND, ideExtensionError: 'ENOTDIR: extensions' }));
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(codexProvider(gateway)).toMatchObject({
      preference: 'disabled',
      observed: { state: 'ERROR', reason: { code: 'CODEX_PROBE_FAILED' } },
    });
  });

  it('reports an outdated Codex as incompatible and does not auto-enable it', async () => {
    const gateway = gatewayWith(probeReturning({ ...CLI_COMPATIBLE, cli: surface('0.100.0') }));
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(codexProvider(gateway)).toMatchObject({
      preference: 'disabled',
      observed: { state: 'INCOMPATIBLE', reason: { code: 'CODEX_VERSION_UNSUPPORTED' } },
    });
  });

  it('turns a throwing probe into ERROR instead of aborting the sync', async () => {
    const gateway = gatewayWith({
      probeCodex: () => Promise.reject(new Error('spawn failed')),
    });
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(codexProvider(gateway).observed).toMatchObject({
      state: 'ERROR',
      reason: { code: 'CODEX_PROBE_FAILED' },
    });
  });

  it('treats an unparseable probed version as a probe failure', async () => {
    const gateway = gatewayWith(probeReturning({ ...CLI_COMPATIBLE, cli: surface('not-a-version') }));
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(codexProvider(gateway).observed).toMatchObject({
      state: 'ERROR',
      reason: { code: 'CODEX_PROBE_FAILED' },
    });
  });

  it('refuses to answer listAgents before the first sync', () => {
    const gateway = gatewayWith(probeReturning(CLI_COMPATIBLE));

    expect(gateway.hasPersistedRegistration()).toBe(false);
    expect(gateway.listSessionCatalog()).toEqual(expect.arrayContaining([expect.objectContaining({ agentType: 'codex', provider: null })]));
    expect(thrownBy(() => gateway.listAgents())).toMatchObject({
      code: 'LOCAL_AGENT_GATEWAY_NOT_SYNCED',
    });
  });

  it('exposes persisted registration as the restart sync owner', async () => {
    const gateway = gatewayWith(probeReturning(CLI_COMPATIBLE));
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(gateway.hasPersistedRegistration()).toBe(true);
  });

  it('keeps the observed state fresh across re-syncs', async () => {
    let current = NOT_FOUND;
    const probe: CodexInstallationProbe = { probeCodex: () => Promise.resolve(current) };
    const gateway = gatewayWith(probe);
    await gateway.syncCatalog({ initialDeploymentSync: true });
    expect(codexProvider(gateway).observed.state).toBe('WAITING_FOR_AGENT');

    current = CLI_COMPATIBLE;
    await gateway.syncCatalog({ initialDeploymentSync: false });
    expect(codexProvider(gateway).observed.state).toBe('CONNECTING');
  });

  it('asks for plugin installation only when a usable surface exists', async () => {
    const gateway = gatewayWith(probeReturning(CLI_COMPATIBLE));
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(codexProvider(gateway).observed).toMatchObject({
      state: 'CONNECTING',
      reason: { code: 'CODEX_PLUGIN_NOT_INSTALLED' },
      integration: {
        kind: 'codex-plugin',
        installed: false,
        version: null,
        configured: false,
      },
    });
  });

  it('reports an unregistered Windows cache as missing without advertising its MCP as configured', async () => {
    const gateway = gatewayWith(
      probeReturning(CLI_COMPATIBLE),
      pluginProbeReturning({
        ...PLUGIN_INSTALLED,
        pluginRegistered: false,
        pluginInstalled: false,
        pluginEnabled: false,
      }),
    );
    await gateway.syncCatalog({ initialDeploymentSync: true });
    expect(codexProvider(gateway).observed).toMatchObject({
      state: 'CONNECTING',
      reason: { code: 'CODEX_PLUGIN_NOT_INSTALLED' },
      integration: { installed: false, configured: false, version: PLUGIN_INSTALLED.installedVersion },
    });
  });

  it('reports a disabled plugin with its own reason instead of as missing', async () => {
    const gateway = gatewayWith(probeReturning(CLI_COMPATIBLE), pluginProbeReturning({ ...PLUGIN_INSTALLED, pluginEnabled: false }));
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(codexProvider(gateway).observed).toMatchObject({
      state: 'CONNECTING',
      reason: { code: 'CODEX_PLUGIN_DISABLED' },
    });
  });

  it('reports a present plugin with an invalid Hook or MCP definition as damaged', async () => {
    const gateway = gatewayWith(
      probeReturning(CLI_COMPATIBLE),
      pluginProbeReturning({
        ...PLUGIN_INSTALLED,
        mcpServerConfigured: false,
        definitionDigest: null,
      }),
    );
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(codexProvider(gateway).observed).toMatchObject({
      state: 'ERROR',
      reason: { code: 'CODEX_PLUGIN_DAMAGED' },
      integration: expect.objectContaining({ installed: true, version: '0.1.0' }),
    });
  });

  it('reports a plugin version mismatch as incompatible', async () => {
    const gateway = gatewayWith(probeReturning(CLI_COMPATIBLE), pluginProbeReturning({ ...PLUGIN_INSTALLED, installedVersion: '0.0.9' }));
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(codexProvider(gateway).observed).toMatchObject({
      state: 'INCOMPATIBLE',
      reason: { code: 'CODEX_PLUGIN_VERSION_MISMATCH' },
      integration: expect.objectContaining({ installed: true, version: '0.0.9' }),
    });
  });

  it('asks for hook trust once a matching plugin is installed and enabled', async () => {
    const gateway = gatewayWith(probeReturning(CLI_COMPATIBLE), pluginProbeReturning(PLUGIN_INSTALLED));
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(codexProvider(gateway).observed).toMatchObject({
      state: 'CONNECTING',
      reason: { code: 'CODEX_HOOK_TRUST_REQUIRED' },
      integration: {
        kind: 'codex-plugin',
        installed: true,
        version: '0.1.0',
        configured: true,
      },
    });
  });

  it('turns a plugin probe failure into ERROR instead of guessing installation state', async () => {
    const gateway = gatewayWith(probeReturning(CLI_COMPATIBLE), pluginProbeReturning({ ...PLUGIN_NOT_INSTALLED, error: 'config.toml unreadable' }));
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(codexProvider(gateway).observed).toMatchObject({
      state: 'ERROR',
      reason: { code: 'CODEX_PROBE_FAILED' },
    });
  });
});
