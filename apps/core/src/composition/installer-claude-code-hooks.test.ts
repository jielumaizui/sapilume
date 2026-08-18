import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CLAUDE_CODE_AGENT_TYPE, CODEX_AGENT_TYPE } from '../modules/user-control/agent-catalog.js';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import type { CoreLaunchDescriptor, CoreLauncher } from '../platform/platform-adapter.js';
import {
  InstallerUninstallIncomplete,
  SapilumeInstaller,
  type ClaudeCodeHookInstallPort,
  type CoreSupervision,
  type InstallerPorts,
  type PluginInstallPort,
} from './installer.js';
import { ExternalChangeInventory } from './external-change-inventory.js';
import type { InstallLayout } from './install-layout.js';
import { codexPluginTemplatesDir } from './paths.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeLayout(): InstallLayout {
  const homeDir = mkdtempSync(join(tmpdir(), 'sapilume-claude-hooks-'));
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

class FakeClaudeCodeHooks implements ClaudeCodeHookInstallPort {
  readonly agentType = CLAUDE_CODE_AGENT_TYPE;
  readonly calls: string[] = [];
  residualAfterUninstall: readonly string[] = [];
  private installed = false;

  constructor(readonly claudeDir: string, readonly bridgeMainPath: string) {}

  async installOrRepair(): Promise<string> {
    this.calls.push('installOrRepair');
    this.installed = true;
    return 'claude-installation-id';
  }

  uninstall(): void {
    this.calls.push('uninstall');
    this.installed = false;
  }

  residue(): readonly string[] {
    return this.installed ? ['settings.json:SessionStart'] : this.residualAfterUninstall;
  }
}

function makePorts(layout: InstallLayout): InstallerPorts {
  let installedPlist: string | null = null;
  const launcher: CoreLauncher = {
    serviceKind: 'macos-launch-agent',
    definitionPath: layout.coreServiceDefinitionPath,
    serviceId: layout.coreServiceId,
    renderDefinition: (descriptor: CoreLaunchDescriptor) => JSON.stringify(descriptor),
    readInstalledDefinition: () => installedPlist,
    install: async (descriptor) => { installedPlist = JSON.stringify(descriptor); },
    kickstart: async () => {},
    unload: async () => { installedPlist = null; },
    removeDefinition: () => { installedPlist = null; },
    uninstall: async () => { installedPlist = null; },
    isLoaded: async () => installedPlist !== null,
    loadedPid: async () => installedPlist === null ? null : 4242,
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

describe('SapilumeInstaller Claude Code Hook lifecycle', () => {
  it('journals install and repair, then removes the exact Hook inventory after a clean uninstall', async () => {
    const layout = makeLayout();
    const ports = makePorts(layout);
    const hooks = new FakeClaudeCodeHooks(layout.claudeCodeHome, layout.claudeCodeBridgeMainPath);
    ports.claudeCodeHooks = hooks;
    const installer = new SapilumeInstaller(layout, ports);

    await installer.install();
    expect(ExternalChangeInventory.load(layout.dataDir).list().map((entry) => entry.kind).sort()).toEqual([
      'claude-code-hooks', 'claude-code-installation-identity', 'codex-marketplace', 'codex-plugin', 'core-launch-agent',
    ]);
    await installer.repair();
    await installer.uninstall();

    expect(hooks.calls).toEqual(['installOrRepair', 'installOrRepair', 'uninstall']);
    expect(ExternalChangeInventory.load(layout.dataDir).list()).toEqual([]);
  });

  it('retains both Hook inventory entries when uninstall cannot prove zero residue', async () => {
    const layout = makeLayout();
    const ports = makePorts(layout);
    const hooks = new FakeClaudeCodeHooks(layout.claudeCodeHome, layout.claudeCodeBridgeMainPath);
    ports.claudeCodeHooks = hooks;
    const installer = new SapilumeInstaller(layout, ports);
    await installer.install();
    hooks.residualAfterUninstall = ['settings.json:SessionEnd'];

    const failure = await installer.uninstall().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(InstallerUninstallIncomplete);
    const remaining = ExternalChangeInventory.load(layout.dataDir).list().map(({ kind }) => kind);
    expect(remaining).toContain('claude-code-hooks');
    expect(remaining).toContain('claude-code-installation-identity');
  });
});
