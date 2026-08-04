import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { SqliteUserControlRepository } from '../../adapters/sqlite/user-control-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { UserControl } from '../../modules/user-control/user-control.js';
import { SUPPORTED_AGENT_CATALOG } from './catalog.js';
import {
  compareVersions,
  LocalAgentGateway,
  type CodexInstallationProbe,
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
};

const CLI_COMPATIBLE: CodexProbeResult = {
  cli: surface('0.142.0'),
  desktop: ABSENT,
  ideExtensionDetected: false,
};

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

  function gatewayWith(probe: CodexInstallationProbe): LocalAgentGateway {
    return new LocalAgentGateway({ userControl, probes: { codex: probe } });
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
    const later = new LocalAgentGateway({
      userControl,
      probes: { codex: probeReturning(CLI_COMPATIBLE) },
    });
    await later.syncCatalog({ initialDeploymentSync: false });

    expect(later.listAgents()[0]).toMatchObject({
      preference: 'disabled',
      observed: { state: 'CONNECTING', reasonCode: 'CODEX_PLUGIN_NOT_INSTALLED' },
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
    };
    const second = new LocalAgentGateway({
      userControl: new UserControl(new SqliteUserControlRepository(db)),
      probes: { codex: probeReturning(outdatedDesktop) },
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
});
