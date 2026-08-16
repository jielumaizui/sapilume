import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONNECTOR_CONTRACT_VERSION,
  type ContextDeliveryRequest,
} from '@sapilume/contracts/connector-contract';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { SqliteUserControlRepository } from '../../adapters/sqlite/user-control-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { SqliteAgentRuntimeRepository } from '../../adapters/sqlite/agent-runtime-repository.js';
import { SqliteSourceEvidenceRepository } from '../../adapters/sqlite/source-evidence-repository.js';
import { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import { DeterministicContextPort } from '../../test-support/deterministic-context.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { UserControl } from '../../modules/user-control/user-control.js';
import { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import { SqliteDataLifecycleRepository } from '../../adapters/sqlite/data-lifecycle-repository.js';
import { InMemorySecureCredentialStore } from '../../platform/platform-adapter.js';
import { SUPPORTED_AGENT_CATALOG } from './catalog.js';
import { InMemoryAgentSessionStore } from './agent-session-store.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import {
  compareVersions,
  LocalAgentGateway,
  type CodexInstallationProbe,
  type CodexPluginProbe,
  type CodexPluginStatus,
  type CodexProbeResult,
  type CodexSurfaceProbe,
} from './local-agent-gateway.js';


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

describe('compareVersions', () => {
  it('orders semantic versions numerically', () => {
    expect(compareVersions('0.142.0', '0.142.0')).toBe(0);
    expect(compareVersions('0.141.9', '0.142.0')).toBeLessThan(0);
    expect(compareVersions('0.142.1', '0.142.0')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0', '0.999.99')).toBeGreaterThan(0);
    expect(compareVersions('0.9.0', '0.10.0')).toBeLessThan(0);
  });
});

describe('LocalAgentGateway Context cancellation', () => {
  it('delegates the exact caller signal to the Context exchange coordinator', async () => {
    const request: ContextDeliveryRequest = {
      agentType: 'codex',
      codexInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'turn-1',
      taskText: 'Review the canonical owner',
      cwdHint: null,
    };
    const signal = new AbortController().signal;
    const deliver = vi.fn().mockResolvedValue({
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      outcome: 'TIMEOUT',
      contextText: null,
      contextPackIdentity: null,
      runId: null,
      explanationSummary: null,
    });
    const gateway = Object.create(LocalAgentGateway.prototype) as LocalAgentGateway;
    Reflect.set(gateway, 'contextExchange', { deliver });

    await gateway.handleContextDelivery(request, 'binding-secret', signal);

    expect(deliver).toHaveBeenCalledWith(request, 'binding-secret', signal);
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
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function gatewayWith(
    probe: CodexInstallationProbe,
    pluginProbe: CodexPluginProbe = pluginProbeReturning(PLUGIN_NOT_INSTALLED),
  ): LocalAgentGateway {
    const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db, new ReadModelStore(db)));
    const sourceEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(db, new ReadModelStore(db)),
      dataLifecycle,
    );
    return new LocalAgentGateway({
      userControl,
      probes: { codex: { installation: probe, plugin: pluginProbe } },
      sessions: new InMemoryAgentSessionStore(),
      credentials: new InMemorySecureCredentialStore(),
      bindingCredentialAccount: () => 'binding-test-codex',
    sourceEvidence,
    dataLifecycle,
    limits: { inboxMaxPendingEvents: 1000, inboxMaxPendingPayloadBytes: 32 * 1024 * 1024 },
    claimLeaseMs: 30_000,
    agentRuntime: new AgentRuntime(new SqliteAgentRuntimeRepository(db), new DeterministicContextPort(), 1500),
    database: db,
    });
  }

  it('lists only catalog agents and ignores everything else', () => {
    expect(SUPPORTED_AGENT_CATALOG.map((entry) => entry.agentType)).toEqual(['codex']);
  });

  it('defaults a detected compatible Codex to enabled on the first deployment sync', async () => {
    const gateway = gatewayWith(probeReturning(CLI_COMPATIBLE));
    await gateway.syncCatalog({ initialDeploymentSync: true });

    const agents = gateway.listAgents();
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({
      agentType: 'codex',
      displayName: 'Codex',
      preference: 'enabled',
      observed: {
        state: 'CONNECTING',
        reasonCode: 'CODEX_PLUGIN_NOT_INSTALLED',
        cliVersion: '0.142.0',
      },
    });
  });

  it('defaults an undetected Codex to disabled and reports WAITING_FOR_AGENT', async () => {
    const gateway = gatewayWith(probeReturning(NOT_FOUND));
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(gateway.listAgents()[0]).toMatchObject({
      preference: 'disabled',
      observed: { state: 'WAITING_FOR_AGENT', reasonCode: 'CODEX_NOT_FOUND' },
    });
  });

  it('keeps a later detection disabled when the first deployment found nothing', async () => {
    const gateway = gatewayWith(probeReturning(NOT_FOUND));
    await gateway.syncCatalog({ initialDeploymentSync: true });
    expect(gateway.listAgents()[0]?.preference).toBe('disabled');

    // Codex gets installed after the first deployment; later syncs must not
    // auto-enable it — the user opens the switch manually.
    const later = gatewayWith(probeReturning(CLI_COMPATIBLE));
    await later.syncCatalog({ initialDeploymentSync: false });

    expect(later.listAgents()[0]).toMatchObject({
      preference: 'disabled',
      observed: { state: 'CONNECTING', reasonCode: 'CODEX_PLUGIN_NOT_INSTALLED' },
    });
  });

  it('does not publish a new observed catalog when its commit participant fails', async () => {
    let observed: CodexProbeResult = NOT_FOUND;
    const gateway = gatewayWith({ probeCodex: () => Promise.resolve(observed) });
    await gateway.syncCatalog({ initialDeploymentSync: true });
    expect(gateway.listAgents()[0]?.observed.state).toBe('WAITING_FOR_AGENT');

    observed = CLI_COMPATIBLE;
    await expect(
      gateway.syncCatalog({
        initialDeploymentSync: false,
        onCommit: () => {
          throw new Error('activity commit rejected');
        },
      }),
    ).rejects.toThrow('activity commit rejected');

    expect(gateway.listAgents()[0]).toMatchObject({
      preference: 'disabled',
      observed: { state: 'WAITING_FOR_AGENT', reasonCode: 'CODEX_NOT_FOUND' },
    });
  });

  it('never auto-enables an agent the user turned off', async () => {
    const gateway = gatewayWith(probeReturning(CLI_COMPATIBLE));
    await gateway.syncCatalog({ initialDeploymentSync: true });
    const registrationId = gateway.listAgents()[0]?.agentRegistrationId as string;
    userControl.setAgentConnectionPreference(registrationId, 'disabled');

    const resynced = gatewayWith(probeReturning(CLI_COMPATIBLE));
    await resynced.syncCatalog({ initialDeploymentSync: false });

    expect(resynced.listAgents()[0]?.preference).toBe('disabled');
  });

  it('creates later-appearing catalog entries as disabled even when detected', async () => {
    // A registration created outside the initial deployment sync (for example
    // a catalog entry added by a product update) never defaults to enabled.
    const gateway = gatewayWith(probeReturning(CLI_COMPATIBLE));
    await gateway.syncCatalog({ initialDeploymentSync: false });

    expect(gateway.listAgents()[0]?.preference).toBe('disabled');
  });

  it('reports a CLI-only detection as connectable', async () => {
    const gateway = gatewayWith(probeReturning(CLI_COMPATIBLE));
    await gateway.syncCatalog({ initialDeploymentSync: true });

    const observed = gateway.listAgents()[0]?.observed;
    expect(observed).toMatchObject({
      state: 'CONNECTING',
      cliVersion: '0.142.0',
      desktopVersion: null,
      ideExtensionDetected: false,
    });
  });

  it('reports a desktop-only detection as connectable', async () => {
    const gateway = gatewayWith(
      probeReturning({ ...NOT_FOUND, desktop: surface('0.142.0') }),
    );
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(gateway.listAgents()[0]).toMatchObject({
      preference: 'enabled',
      observed: { state: 'CONNECTING', desktopVersion: '0.142.0' },
    });
  });

  it('reports CLI and desktop together without double counting', async () => {
    const gateway = gatewayWith(
      probeReturning({ ...CLI_COMPATIBLE, desktop: surface('0.143.1') }),
    );
    await gateway.syncCatalog({ initialDeploymentSync: true });

    const agents = gateway.listAgents();
    expect(agents).toHaveLength(1);
    expect(agents[0]?.observed).toMatchObject({
      state: 'CONNECTING',
      cliVersion: '0.142.0',
      desktopVersion: '0.143.1',
    });
  });

  it('arbitrates the best surface when one is outdated and the other compatible', async () => {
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

    expect(gateway.listAgents()[0]).toMatchObject({
      preference: 'enabled',
      observed: { state: 'CONNECTING', reasonCode: 'CODEX_PLUGIN_NOT_INSTALLED' },
    });

    const outdatedDesktop: CodexProbeResult = {
      cli: surface('0.142.0'),
      desktop: surface('0.100.0'),
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: null,
      codexInstallationIdError: null,
    };
    const secondDataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db, new ReadModelStore(db)));
    const secondEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(db, new ReadModelStore(db)),
      secondDataLifecycle,
    );
    const second = new LocalAgentGateway({
      userControl: new UserControl(new SqliteUserControlRepository(db)),
      probes: {
        codex: {
          installation: probeReturning(outdatedDesktop),
          plugin: pluginProbeReturning(PLUGIN_NOT_INSTALLED),
        },
      },
      sessions: new InMemoryAgentSessionStore(),
      credentials: new InMemorySecureCredentialStore(),
      bindingCredentialAccount: () => 'binding-test-codex',
      sourceEvidence: secondEvidence,
      dataLifecycle: secondDataLifecycle,
      limits: { inboxMaxPendingEvents: 1000, inboxMaxPendingPayloadBytes: 32 * 1024 * 1024 },
      claimLeaseMs: 30_000,
      agentRuntime: new AgentRuntime(new SqliteAgentRuntimeRepository(db), new DeterministicContextPort(), 1500),
      database: db,
    });
    await second.syncCatalog({ initialDeploymentSync: false });
    expect(second.listAgents()[0]?.observed.state).toBe('CONNECTING');
  });

  it('keeps a usable desktop surface visible when the CLI probe fails', async () => {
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

    expect(gateway.listAgents()[0]).toMatchObject({
      preference: 'enabled',
      observed: { state: 'CONNECTING', desktopVersion: '0.142.0' },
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

    expect(gateway.listAgents()[0]).toMatchObject({
      preference: 'disabled',
      observed: { state: 'ERROR', reasonCode: 'CODEX_PROBE_FAILED' },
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

    expect(gateway.listAgents()[0]).toMatchObject({
      preference: 'disabled',
      observed: { state: 'ERROR', reasonCode: 'CODEX_PROBE_FAILED' },
    });
  });

  it('prefers a known-outdated installation over a probe error on the other surface', async () => {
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

    expect(gateway.listAgents()[0]?.observed).toMatchObject({
      state: 'INCOMPATIBLE',
      reasonCode: 'CODEX_VERSION_UNSUPPORTED',
    });
  });

  it('reports an IDE-only detection as incompatible, never as supported', async () => {
    const gateway = gatewayWith(probeReturning({ ...NOT_FOUND, ideExtensionDetected: true }));
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(gateway.listAgents()[0]).toMatchObject({
      preference: 'disabled',
      observed: { state: 'INCOMPATIBLE', reasonCode: 'CODEX_SURFACE_UNSUPPORTED' },
    });
  });

  it('reports an IDE metadata probe failure instead of claiming Codex is absent', async () => {
    const gateway = gatewayWith(
      probeReturning({ ...NOT_FOUND, ideExtensionError: 'ENOTDIR: extensions' }),
    );
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(gateway.listAgents()[0]).toMatchObject({
      preference: 'disabled',
      observed: { state: 'ERROR', reasonCode: 'CODEX_PROBE_FAILED' },
    });
  });

  it('reports an outdated Codex as incompatible and does not auto-enable it', async () => {
    const gateway = gatewayWith(probeReturning({ ...CLI_COMPATIBLE, cli: surface('0.100.0') }));
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(gateway.listAgents()[0]).toMatchObject({
      preference: 'disabled',
      observed: { state: 'INCOMPATIBLE', reasonCode: 'CODEX_VERSION_UNSUPPORTED' },
    });
  });

  it('turns a throwing probe into ERROR instead of aborting the sync', async () => {
    const gateway = gatewayWith({
      probeCodex: () => Promise.reject(new Error('spawn failed')),
    });
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(gateway.listAgents()[0]?.observed).toMatchObject({
      state: 'ERROR',
      reasonCode: 'CODEX_PROBE_FAILED',
    });
  });

  it('treats an unparseable probed version as a probe failure', async () => {
    const gateway = gatewayWith(
      probeReturning({ ...CLI_COMPATIBLE, cli: surface('not-a-version') }),
    );
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(gateway.listAgents()[0]?.observed).toMatchObject({
      state: 'ERROR',
      reasonCode: 'CODEX_PROBE_FAILED',
    });
  });

  it('refuses to answer listAgents before the first sync', () => {
    const gateway = gatewayWith(probeReturning(CLI_COMPATIBLE));

    expect(thrownBy(() => gateway.listAgents())).toMatchObject({
      code: 'LOCAL_AGENT_GATEWAY_NOT_SYNCED',
    });
  });

  it('keeps the observed state fresh across re-syncs', async () => {
    let current = NOT_FOUND;
    const probe: CodexInstallationProbe = { probeCodex: () => Promise.resolve(current) };
    const gateway = gatewayWith(probe);
    await gateway.syncCatalog({ initialDeploymentSync: true });
    expect(gateway.listAgents()[0]?.observed.state).toBe('WAITING_FOR_AGENT');

    current = CLI_COMPATIBLE;
    await gateway.syncCatalog({ initialDeploymentSync: false });
    expect(gateway.listAgents()[0]?.observed.state).toBe('CONNECTING');
  });

  it('asks for plugin installation only when a usable surface exists', async () => {
    const gateway = gatewayWith(probeReturning(CLI_COMPATIBLE));
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(gateway.listAgents()[0]?.observed).toMatchObject({
      state: 'CONNECTING',
      reasonCode: 'CODEX_PLUGIN_NOT_INSTALLED',
      pluginInstalled: false,
      pluginVersion: null,
      mcpServerConfigured: false,
    });
  });

  it('reports a disabled plugin with its own reason instead of as missing', async () => {
    const gateway = gatewayWith(
      probeReturning(CLI_COMPATIBLE),
      pluginProbeReturning({ ...PLUGIN_INSTALLED, pluginEnabled: false }),
    );
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(gateway.listAgents()[0]?.observed).toMatchObject({
      state: 'CONNECTING',
      reasonCode: 'CODEX_PLUGIN_DISABLED',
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

    expect(gateway.listAgents()[0]?.observed).toMatchObject({
      state: 'ERROR',
      reasonCode: 'CODEX_PLUGIN_DAMAGED',
      pluginInstalled: true,
      pluginVersion: '0.1.0',
    });
  });

  it('reports a plugin version mismatch as incompatible', async () => {
    const gateway = gatewayWith(
      probeReturning(CLI_COMPATIBLE),
      pluginProbeReturning({ ...PLUGIN_INSTALLED, installedVersion: '0.0.9' }),
    );
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(gateway.listAgents()[0]?.observed).toMatchObject({
      state: 'INCOMPATIBLE',
      reasonCode: 'CODEX_PLUGIN_VERSION_MISMATCH',
      pluginInstalled: true,
      pluginVersion: '0.0.9',
    });
  });

  it('asks for hook trust once a matching plugin is installed and enabled', async () => {
    const gateway = gatewayWith(
      probeReturning(CLI_COMPATIBLE),
      pluginProbeReturning(PLUGIN_INSTALLED),
    );
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(gateway.listAgents()[0]?.observed).toMatchObject({
      state: 'CONNECTING',
      reasonCode: 'CODEX_HOOK_TRUST_REQUIRED',
      pluginInstalled: true,
      pluginVersion: '0.1.0',
      mcpServerConfigured: true,
    });
  });

  it('turns a plugin probe failure into ERROR instead of guessing installation state', async () => {
    const gateway = gatewayWith(
      probeReturning(CLI_COMPATIBLE),
      pluginProbeReturning({ ...PLUGIN_NOT_INSTALLED, error: 'config.toml unreadable' }),
    );
    await gateway.syncCatalog({ initialDeploymentSync: true });

    expect(gateway.listAgents()[0]?.observed).toMatchObject({
      state: 'ERROR',
      reasonCode: 'CODEX_PROBE_FAILED',
    });
  });

  it('serves a non-sensitive connector status for the MCP tool', async () => {
    const gateway = gatewayWith(
      probeReturning(CLI_COMPATIBLE),
      pluginProbeReturning(PLUGIN_INSTALLED),
    );
    await gateway.syncCatalog({ initialDeploymentSync: true });

    const status = gateway.connectorStatus('codex');
    expect(status).toMatchObject({
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      agentType: 'codex',
      registration: { preference: 'enabled' },
      observed: { state: 'CONNECTING', reasonCode: 'CODEX_HOOK_TRUST_REQUIRED' },
      plugin: { installed: true, enabled: true, installedVersion: '0.1.0' },
    });
  });
});
