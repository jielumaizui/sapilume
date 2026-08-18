import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CODEX_AGENT_TYPE, OPENCODE_AGENT_TYPE } from '../modules/user-control/agent-catalog.js';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import type { CoreLaunchDescriptor, CoreLauncher } from '../platform/platform-adapter.js';
import {
  SapilumeInstaller,
  type CoreSupervision,
  type InstallerPorts,
  type PluginInstallPort,
} from './installer.js';
import { ExternalChangeInventory } from './external-change-inventory.js';
import type { InstallLayout } from './install-layout.js';
import type { OpenCodePluginInstallPort } from './opencode-plugin-lifecycle.js';
import { codexPluginTemplatesDir } from './paths.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeLayout(): InstallLayout {
  const homeDir = mkdtempSync(join(tmpdir(), 'sapilume-opencode-lifecycle-'));
  tempDirs.push(homeDir);
  const runtimeDir = join(homeDir, 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  const bridgeMainPath = join(runtimeDir, 'bridge-main.js');
  writeFileSync(join(runtimeDir, 'core-main.js'), '// core');
  writeFileSync(bridgeMainPath, '// bridge');
  return {
    homeDir,
    dataDir: join(homeDir, 'Library', 'Application Support', 'Sapilume'),
    codexHome: join(homeDir, '.codex'),
    claudeCodeHome: join(homeDir, '.claude'),
    openCodeConfigDir: join(homeDir, '.config', 'opencode'),
    hermesHome: join(homeDir, '.hermes'),
    clineHome: join(homeDir, '.cline'),
    openClawStateDir: join(homeDir, '.openclaw'),
    openClawConfigPath: join(homeDir, '.openclaw', 'openclaw.json'),
    nodePath: process.execPath,
    coreMainPath: join(runtimeDir, 'core-main.js'),
    bridgeMainPath,
    claudeCodeBridgeMainPath: bridgeMainPath,
    openCodeBridgePluginPath: bridgeMainPath,
    hermesBridgeMainPath: bridgeMainPath,
    clineBridgePluginPath: bridgeMainPath,
    openClawBridgePluginPath: bridgeMainPath,
    templatesDir: codexPluginTemplatesDir,
    coreServiceId: 'com.sapilume.core',
    coreServiceDefinitionPath: join(homeDir, 'Library', 'LaunchAgents', 'com.sapilume.core.plist'),
  };
}

class FakeOpenCodePlugin implements OpenCodePluginInstallPort {
  readonly agentType = OPENCODE_AGENT_TYPE;
  readonly pluginDir: string;
  readonly bridgePluginPath: string;
  readonly calls: string[] = [];

  constructor(homeDir: string) {
    this.pluginDir = join(homeDir, '.config', 'opencode', 'plugins');
    this.bridgePluginPath = join(homeDir, 'runtime', 'bridge-main.js');
  }

  async installOrRepair(): Promise<string> {
    this.calls.push('install-or-repair');
    return '2a0c6f54-8b62-43df-9230-4f6b7125c642';
  }

  uninstall(): void {
    this.calls.push('uninstall');
  }

  residue(): readonly string[] {
    return [];
  }
}

function makePorts(layout: InstallLayout): InstallerPorts {
  let loaded = false;
  let installedDefinition: string | null = null;
  const launcher: CoreLauncher = {
    serviceKind: 'macos-launch-agent',
    definitionPath: layout.coreServiceDefinitionPath,
    serviceId: layout.coreServiceId,
    renderDefinition: (descriptor: CoreLaunchDescriptor) => JSON.stringify(descriptor),
    readInstalledDefinition: () => installedDefinition,
    install: async (descriptor) => {
      installedDefinition = JSON.stringify(descriptor);
      loaded = true;
    },
    kickstart: async () => {},
    unload: async () => { loaded = false; },
    removeDefinition: () => { installedDefinition = null; loaded = false; },
    uninstall: async () => { installedDefinition = null; loaded = false; },
    isLoaded: async () => loaded,
    loadedPid: async () => (loaded ? 4242 : null),
    ownsRuntime: async (runtime) => runtime.pid === 4242,
    uninstallRecoveryAction: () => 'remove test core service',
  };
  const pluginInstaller: PluginInstallPort = {
    agentType: CODEX_AGENT_TYPE,
    install: async () => ({}),
    uninstall: async () => {},
  };
  const supervision: CoreSupervision = {
    waitUntilHealthy: async () => {},
    waitUntilDown: async () => {},
    liveRuntime: async () => ({
      schemaVersion: 2,
      runtimeId: 'test-runtime',
      installationId: 'test-installation',
      bootstrapCredentialAccount: 'test-bootstrap-account',
      pid: 4242,
      port: 23117,
      canonicalUrl: 'http://sapilume-test.localhost:23117/',
      startedAtMs: 1,
    }),
    healthyRuntime: async () => ({
      schemaVersion: 2,
      runtimeId: 'test-runtime',
      installationId: 'test-installation',
      bootstrapCredentialAccount: 'test-bootstrap-account',
      pid: 4242,
      port: 23117,
      canonicalUrl: 'http://sapilume-test.localhost:23117/',
      startedAtMs: 1,
    }),
    healthyCorePid: async () => 4242,
  };
  return {
    launcher,
    pluginInstaller,
    supervision,
    credentials: new InMemorySecureCredentialStore(),
    credentialStoreLabel: 'test credential store',
    probePlugin: async () => ({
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
    }),
  };
}

describe('SapilumeInstaller OpenCode plugin lifecycle', () => {
  it('owns plugin install, repair, and uninstall in the one transaction inventory', async () => {
    const layout = makeLayout();
    const openCodePlugin = new FakeOpenCodePlugin(layout.homeDir);
    const installer = new SapilumeInstaller(layout, {
      ...makePorts(layout),
      openCodePlugin,
    });

    await installer.install();
    expect(openCodePlugin.calls).toEqual(['install-or-repair']);
    expect(ExternalChangeInventory.load(layout.dataDir).list().map((entry) => entry.kind).sort()).toEqual([
      'codex-marketplace',
      'codex-plugin',
      'core-launch-agent',
      'opencode-installation-identity',
      'opencode-plugin',
    ]);

    await installer.repair();
    await installer.uninstall();
    expect(openCodePlugin.calls).toEqual(['install-or-repair', 'install-or-repair', 'uninstall']);
    expect(ExternalChangeInventory.load(layout.dataDir).list()).toEqual([]);
  });
});
