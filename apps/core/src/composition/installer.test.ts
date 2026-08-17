import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_BINDING_CREDENTIAL_SERVICE } from '@sapilume/contracts/agent-connector-contract';
import { agentBindingCredentialAccount, bootstrapCredentialAccount } from '@sapilume/contracts/credential-account';
import { CodexPluginInstaller } from '../adapters/codex/codex-plugin-installer.js';
import { ProcessCodexCliRunner } from '../adapters/codex/codex-cli-process.js';
import { FileCodexPluginProbe } from '../adapters/codex/codex-plugin-probe.js';
import { CODEX_AGENT_TYPE, HERMES_AGENT_TYPE } from '../modules/user-control/agent-catalog.js';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import type { CoreLaunchDescriptor, CoreLauncher } from '../platform/platform-adapter.js';
import {
  InstallerRuntimeInvalid,
  InstallerStepFailed,
  InstallerUninstallIncomplete,
  RuntimeFileCoreSupervision,
  SapilumeInstaller,
  type CoreSupervision,
  type HermesPluginInstallPort,
  type InstallerPorts,
  type PluginInstallPort,
} from './installer.js';
import { ExternalChangeInventory } from './external-change-inventory.js';
import { rotateCoreLogs } from './core-log-rotation.js';
import {
  InstallLayoutInvalid,
  resolveInstallLayout,
  type InstallLayout,
} from './install-layout.js';
import { ControlCenterRuntimeFiles } from './control-center-runtime.js';
import { InstallerOperationInProgress } from './installer-operation-lock.js';
import { codexPluginTemplatesDir } from './paths.js';

const tempDirs: string[] = [];

afterEach(() => { while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true }); });

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sapilume-installer-'));
  tempDirs.push(dir);
  return dir;
}

function makeLayout(homeDir: string): InstallLayout {
  const dataDir = join(homeDir, 'Library', 'Application Support', 'Sapilume');
  // Runtime artifacts the verification insists on.
  const coreMainPath = join(homeDir, 'runtime', 'core-main.js');
  const bridgeMainPath = join(homeDir, 'runtime', 'bridge-main.js');
  mkdirSync(join(homeDir, 'runtime'), { recursive: true });
  writeFileSync(coreMainPath, '// core');
  writeFileSync(bridgeMainPath, '// bridge');
  return {
    homeDir,
    dataDir,
    codexHome: join(homeDir, '.codex'),
    claudeCodeHome: join(homeDir, '.claude'),
    openCodeConfigDir: join(homeDir, '.config', 'opencode'),
    hermesHome: join(homeDir, '.hermes'),
    clineHome: join(homeDir, '.cline'),
    openClawStateDir: join(homeDir, '.openclaw'),
    openClawConfigPath: join(homeDir, '.openclaw', 'openclaw.json'),
    claudeCodeBridgeMainPath: bridgeMainPath,
    openCodeBridgePluginPath: bridgeMainPath,
    hermesBridgeMainPath: bridgeMainPath,
    clineBridgePluginPath: bridgeMainPath,
    openClawBridgePluginPath: bridgeMainPath,
    nodePath: process.execPath,
    coreMainPath,
    bridgeMainPath,
    templatesDir: codexPluginTemplatesDir,
    coreServiceId: 'com.sapilume.core',
    coreServiceDefinitionPath: join(homeDir, 'Library', 'LaunchAgents', 'com.sapilume.core.plist'),
  };
}

class FakeLauncher implements CoreLauncher {
  readonly definitionPath: string;
  readonly serviceId = 'com.sapilume.core';
  calls: string[] = [];
  pid: number | null = null;
  private installed: string | null = null;
  private loaded = false;
  failOnInstall: Error | null = null;
  failOnUninstall: Error | null = null;

  constructor(homeDir: string) {
    this.definitionPath = join(homeDir, 'Library', 'LaunchAgents', 'com.sapilume.core.plist');
  }

  renderDefinition(descriptor: CoreLaunchDescriptor): string {
    return JSON.stringify(descriptor);
  }

  readInstalledDefinition(): string | null {
    return this.installed;
  }

  install(descriptor: CoreLaunchDescriptor): Promise<void> {
    this.calls.push('install');
    if (this.failOnInstall !== null) {
      return Promise.reject(this.failOnInstall);
    }
    this.installed = this.renderDefinition(descriptor);
    this.loaded = true;
    this.pid = 4242;
    return Promise.resolve();
  }

  kickstart(): Promise<void> {
    this.calls.push('kickstart');
    return Promise.resolve();
  }

  unload(): Promise<void> {
    this.calls.push('unload');
    if (this.failOnUninstall !== null) {
      return Promise.reject(this.failOnUninstall);
    }
    this.loaded = false;
    this.pid = null;
    return Promise.resolve();
  }

  removeDefinition(): void {
    this.calls.push('removeDefinition');
    this.installed = null;
  }

  uninstall(): Promise<void> {
    this.calls.push('uninstall');
    if (this.failOnUninstall !== null) {
      return Promise.reject(this.failOnUninstall);
    }
    this.installed = null;
    this.loaded = false;
    this.pid = null;
    return Promise.resolve();
  }

  isLoaded(): Promise<boolean> {
    return Promise.resolve(this.loaded);
  }

  loadedPid(): Promise<number | null> {
    return Promise.resolve(this.pid);
  }

  uninstallRecoveryAction(): string {
    return `launchctl bootout gui/$UID/${this.serviceId} && rm ${this.definitionPath}`;
  }

  /** Test escape hatch: simulate external drift of the installed plist. */
  drift(): void {
    this.installed = '{"drifted":true}';
  }

  /** Test escape hatch: simulate an externally unloaded service (no call record). */
  forceUnloaded(): void {
    this.loaded = false;
    this.pid = null;
  }
}

class FakeSupervision implements CoreSupervision {
  downWaits = 0;
  readonly downPids: Array<number | null> = [];
  healthy = true;
  /** Pid reported by the healthy runtime descriptor; matches the launcher by default. */
  healthyPid: number | null = 4242;
  failOnDown: Error | null = null;

  waitUntilHealthy(): Promise<void> {
    return this.healthy ? Promise.resolve() : Promise.reject(new Error('core never came up'));
  }

  waitUntilDown(expectedPid: number | null): Promise<void> {
    this.downWaits += 1;
    this.downPids.push(expectedPid);
    if (this.failOnDown !== null) {
      return Promise.reject(this.failOnDown);
    }
    return Promise.resolve();
  }

  healthyCorePid(): Promise<number | null> {
    return Promise.resolve(this.healthy ? this.healthyPid : null);
  }
}

class FakePluginInstaller implements PluginInstallPort {
  readonly agentType = CODEX_AGENT_TYPE;
  calls: string[] = [];
  failOnInstall: Error | null = null;
  failOnUninstall: Error | null = null;

  install(codexHome: string, marketplaceDir: string): Promise<unknown> {
    this.calls.push(`install:${codexHome}:${marketplaceDir}`);
    if (this.failOnInstall !== null) {
      return Promise.reject(this.failOnInstall);
    }
    return Promise.resolve({});
  }

  uninstall(codexHome: string): Promise<void> {
    this.calls.push(`uninstall:${codexHome}`);
    if (this.failOnUninstall !== null) {
      return Promise.reject(this.failOnUninstall);
    }
    return Promise.resolve();
  }
}

function makePorts(homeDir: string): InstallerPorts & {
  launcher: FakeLauncher;
  pluginInstaller: FakePluginInstaller;
  supervision: FakeSupervision;
  credentials: InMemorySecureCredentialStore;
} {
  return {
    launcher: new FakeLauncher(homeDir),
    pluginInstaller: new FakePluginInstaller(),
    supervision: new FakeSupervision(),
    credentials: new InMemorySecureCredentialStore(),
    probePlugin: () =>
      Promise.resolve({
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

describe('SapilumeInstaller (fake ports)', () => {
  it('serializes install, repair and uninstall across the whole lifecycle', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const ports = makePorts(homeDir);
    let finishPluginInstall: (() => void) | null = null;
    ports.pluginInstaller.install = () =>
      new Promise<void>((resolveInstall) => {
        finishPluginInstall = resolveInstall;
      });
    const installer = new SapilumeInstaller(layout, ports);

    const first = installer.install();
    await Promise.resolve();
    await expect(installer.repair()).rejects.toBeInstanceOf(InstallerOperationInProgress);
    await expect(installer.uninstall()).rejects.toBeInstanceOf(InstallerOperationInProgress);
    (finishPluginInstall as (() => void) | null)?.();
    await first;
  });

  it('installs fresh: plugin, launcher, health wait with pid match, full inventory', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const ports = makePorts(homeDir);
    await new SapilumeInstaller(layout, ports).install();

    const descriptor = JSON.parse(ports.launcher.readInstalledDefinition() as string) as CoreLaunchDescriptor;
    expect(descriptor.programArguments).toEqual([
      process.execPath,
      layout.coreMainPath,
      'serve',
      '--data-dir',
      layout.dataDir,
    ]);
    // The core owns the first auto-open itself; the launcher never suppresses it.
    expect(descriptor.programArguments).not.toContain('--no-open');

    const entries = ExternalChangeInventory.load(layout.dataDir).list();
    expect(entries.map((entry) => entry.kind).sort()).toEqual([
      'codex-marketplace',
      'codex-plugin',
      'core-launch-agent',
    ]);
    // Recovery actions name the real Codex identity.
    expect(
      entries.find((entry) => entry.kind === 'codex-plugin')?.revertAction,
    ).toContain('codex plugin remove sapilume@sapilume-local');
    expect(
      entries.find((entry) => entry.kind === 'codex-marketplace')?.revertAction,
    ).toContain('codex plugin marketplace remove sapilume-local');
    expect(entries.find((entry) => entry.kind === 'core-launch-agent')?.objectRef).toBe(
      layout.coreServiceDefinitionPath,
    );
    expect(
      entries.find((entry) => entry.kind === 'core-launch-agent')?.revertAction,
    ).toContain(`launchctl bootout gui/$UID/com.sapilume.core`);
  });

  it('repeated install is idempotent', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const ports = makePorts(homeDir);
    const installer = new SapilumeInstaller(layout, ports);
    await installer.install();
    await installer.install();
    expect(ExternalChangeInventory.load(layout.dataDir).list()).toHaveLength(3);
    expect(ports.pluginInstaller.calls.filter((call) => call.startsWith('install')).length).toBe(2);
  });

  it('fails the install when the healthy core is not the LaunchAgent process', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const ports = makePorts(homeDir);
    // A manually started core (different pid) holds the data dir.
    ports.supervision.healthyPid = 9999;
    const failure = await new SapilumeInstaller(layout, ports)
      .install()
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(InstallerStepFailed);
    expect((failure as InstallerStepFailed).step).toBe('core-start');
    expect((failure as InstallerStepFailed).message).toContain('9999');
  });

  it('fails the repair when the healthy core is not the LaunchAgent process', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const ports = makePorts(homeDir);
    const installer = new SapilumeInstaller(layout, ports);
    await installer.install();
    ports.supervision.healthyPid = 9999;
    const failure = await installer.repair().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(InstallerStepFailed);
    expect((failure as InstallerStepFailed).recoveryAction).toContain('stop it first');
  });

  it('repair reinstalls the plugin, rewrites a drifted plist and re-checks health', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const ports = makePorts(homeDir);
    const installer = new SapilumeInstaller(layout, ports);
    await installer.install();
    ports.launcher.calls = [];
    ports.launcher.drift();

    await installer.repair();
    expect(ports.launcher.calls).toContain('install');
    expect(ports.launcher.readInstalledDefinition()).toBe(ports.launcher.renderDefinition(installer.launchDescriptor()));
    expect(ports.pluginInstaller.calls.filter((call) => call.startsWith('install')).length).toBe(2);
  });

  it('repair before any install still records every external change', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const ports = makePorts(homeDir);
    await new SapilumeInstaller(layout, ports).repair();
    expect(
      ExternalChangeInventory.load(layout.dataDir).list().map((entry) => entry.kind).sort(),
    ).toEqual(['codex-marketplace', 'codex-plugin', 'core-launch-agent']);
  });

  it('repair activates current runtime, bootstraps an unloaded service, and surfaces an unhealthy core', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const ports = makePorts(homeDir);
    const installer = new SapilumeInstaller(layout, ports);
    await installer.install();

    // An unchanged plist still points at mutable runtime files: repair must
    // restart once so the running process actually loads the repaired build.
    ports.launcher.calls = [];
    await installer.repair();
    expect(ports.launcher.calls).toEqual(['kickstart']);

    // Unloaded externally: re-install.
    ports.launcher.forceUnloaded();
    ports.launcher.calls = [];
    await installer.repair();
    expect(ports.launcher.calls).toEqual(['install']);

    // Unhealthy: kickstart once and wait again.
    ports.supervision.healthy = false;
    ports.launcher.calls = [];
    await expect(installer.repair()).rejects.toThrow(InstallerStepFailed);
    expect(ports.launcher.calls).toContain('kickstart');
  });

  it('fails with a typed error and recovery action when the runtime moved', async () => {
    const homeDir = makeDir();
    const layout = { ...makeLayout(homeDir), coreMainPath: join(homeDir, 'gone', 'main.js') };
    const installer = new SapilumeInstaller(layout, makePorts(homeDir));
    const failure = await installer.install().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(InstallerRuntimeInvalid);
    expect((failure as InstallerRuntimeInvalid).recoveryAction).toContain('sapilume repair');
    expect((failure as InstallerRuntimeInvalid).missing).toEqual([layout.coreMainPath]);
  });

  it('creates the Hermes native plugin from an empty profile after verifying the packaged bridge', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const entryPath = join(layout.hermesHome, 'plugins', 'sapilume', '__init__.py');
    const calls: string[] = [];
    const hermesPlugin: HermesPluginInstallPort = {
      agentType: HERMES_AGENT_TYPE,
      pluginDir: join(layout.hermesHome, 'plugins', 'sapilume'),
      entryPath,
      bridgeMainPath: layout.hermesBridgeMainPath,
      installOrRepair: async () => {
        calls.push('install');
        mkdirSync(join(layout.hermesHome, 'plugins', 'sapilume'), { recursive: true });
        writeFileSync(entryPath, '# Sapilume Hermes plugin');
        return '8a5827d6-d759-43c5-93be-6e833ed0edbd';
      },
      uninstall: async () => { calls.push('uninstall'); },
      residue: () => [],
    };
    expect(existsSync(entryPath)).toBe(false);

    const installer = new SapilumeInstaller(layout, { ...makePorts(homeDir), hermesPlugin });
    await installer.install();

    expect(calls).toEqual(['install']);
    expect(existsSync(entryPath)).toBe(true);
    expect(ExternalChangeInventory.load(layout.dataDir).list().map(({ kind }) => kind)).toEqual(expect.arrayContaining([
      'hermes-plugin',
      'hermes-installation-identity',
    ]));
  });

  it('a permission failure on the LaunchAgent step surfaces its recovery action', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const ports = makePorts(homeDir);
    ports.launcher.failOnInstall = Object.assign(new Error('EACCES: permission denied'), {
      code: 'EACCES',
    });
    const failure = await new SapilumeInstaller(layout, ports)
      .install()
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(InstallerStepFailed);
    expect((failure as InstallerStepFailed).step).toBe('core-launch-agent');
    expect((failure as InstallerStepFailed).recoveryAction).toContain('sapilume repair');
    expect((failure as InstallerStepFailed).message).toContain('EACCES');
  });

  it('a failed plugin step records whatever actually registered before failing', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const ports = makePorts(homeDir);
    ports.pluginInstaller.failOnInstall = new Error('codex exploded');
    ports.probePlugin = () =>
      Promise.resolve({
        marketplaceRegistered: true,
        marketplaceSource: '/marketplace',
        pluginRegistered: false,
        cachePresent: false,
        pluginInstalled: false,
        pluginEnabled: false,
        installedVersion: null,
        mcpServerConfigured: false,
        definitionDigest: null,
        error: null,
      });
    const failure = await new SapilumeInstaller(layout, ports)
      .install()
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(InstallerStepFailed);
    expect((failure as InstallerStepFailed).step).toBe('codex-plugin');
    expect(ports.launcher.calls).toEqual([]);
    // The marketplace got registered before the crash: it is on the record.
    expect(
      ExternalChangeInventory.load(layout.dataDir).list().map((entry) => entry.kind),
    ).toEqual(['codex-marketplace']);
  });

  it('a corrupt inventory is preserved aside and rebuilt, never silently trusted', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    mkdirSync(layout.dataDir, { recursive: true });
    const inventoryPath = join(layout.dataDir, 'external-change-inventory.json');
    writeFileSync(inventoryPath, '{not json');

    const ports = makePorts(homeDir);
    await new SapilumeInstaller(layout, ports).install();
    expect(ExternalChangeInventory.load(layout.dataDir).list()).toHaveLength(3);
    expect(readdirSync(layout.dataDir).some((name) => name.startsWith('external-change-inventory.json.corrupt-'))).toBe(true);
  });

  it('does not advance in-memory inventory state when the atomic rename fails', () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const inventory = ExternalChangeInventory.load(layout.dataDir);
    inventory.upsert({
      kind: 'codex-plugin',
      objectRef: 'sapilume@sapilume-local',
      action: 'installed',
      revertAction: 'remove plugin',
    });
    const inventoryPath = join(layout.dataDir, 'external-change-inventory.json');
    rmSync(inventoryPath);
    mkdirSync(inventoryPath);

    expect(() =>
      inventory.upsert({
        kind: 'core-launch-agent',
        objectRef: layout.coreServiceDefinitionPath,
        action: 'installed',
        revertAction: 'remove launch agent',
      }),
    ).toThrow();
    expect(inventory.list().map((entry) => entry.kind)).toEqual(['codex-plugin']);
    expect(
      readdirSync(layout.dataDir).filter((name) =>
        name.startsWith('external-change-inventory.json.tmp-'),
      ),
    ).toEqual([]);
  });

  it('does not treat an unreadable inventory path as an empty ownership record', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    mkdirSync(join(layout.dataDir, 'external-change-inventory.json'), { recursive: true });
    const ports = makePorts(homeDir);

    await expect(new SapilumeInstaller(layout, ports).install()).rejects.toThrow();
    expect(ports.pluginInstaller.calls).toEqual([]);
    expect(ports.launcher.calls).toEqual([]);
  });

  it('uninstall reverts every external change but keeps user data', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const ports = makePorts(homeDir);
    const installer = new SapilumeInstaller(layout, ports);
    await installer.install();
    new ControlCenterRuntimeFiles(layout.dataDir).ensureInstallationIdentity(
      'installation-user-data',
    );
    // User data marker: the global SourceEvidence/Cognition family lives here.
    writeFileSync(join(layout.dataDir, 'sapilume.db'), 'user-data');

    await installer.uninstall();
    expect(ports.launcher.calls).toContain('unload');
    expect(ports.launcher.calls).toContain('removeDefinition');
    expect(ports.pluginInstaller.calls.some((call) => call.startsWith('uninstall:'))).toBe(true);
    expect(ports.supervision.downWaits).toBe(1);
    expect(ports.supervision.downPids).toEqual([4242]);
    expect(existsSync(join(layout.dataDir, 'external-change-inventory.json'))).toBe(false);
    expect(readFileSync(join(layout.dataDir, 'sapilume.db'), 'utf8')).toBe('user-data');
  });

  it('removes every deterministic credential after the whole data directory was deleted', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const ports = makePorts(homeDir);
    const scopedAccount = bootstrapCredentialAccount(layout.dataDir);
    const bindingAccount = agentBindingCredentialAccount(layout.dataDir, 'codex');
    await ports.credentials.create(
      'com.sapilume.control-center.bootstrap',
      scopedAccount,
      'control-secret-that-is-long-enough',
    );
    await ports.credentials.create(
      'com.sapilume.connector.bootstrap',
      scopedAccount,
      'connector-secret-that-is-long-enough',
    );
    await ports.credentials.create(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      bindingAccount,
      'binding-secret-that-is-long-enough',
    );
    mkdirSync(layout.dataDir, { recursive: true });
    writeFileSync(join(layout.dataDir, 'installation.identity.json'), 'lost with data dir');
    rmSync(layout.dataDir, { recursive: true });

    await new SapilumeInstaller(layout, ports).uninstall();

    await expect(
      ports.credentials.read('com.sapilume.control-center.bootstrap', scopedAccount),
    ).resolves.toBeNull();
    await expect(
      ports.credentials.read('com.sapilume.connector.bootstrap', scopedAccount),
    ).resolves.toBeNull();
    await expect(
      ports.credentials.read(AGENT_BINDING_CREDENTIAL_SERVICE, bindingAccount),
    ).resolves.toBeNull();
  });

  it('accepts registered deterministic credentials as owned during uninstall', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const ports = makePorts(homeDir);
    const runtimeFiles = new ControlCenterRuntimeFiles(layout.dataDir);
    runtimeFiles.ensureInstallationIdentity('installation-deterministic');
    const scopedAccount = bootstrapCredentialAccount(layout.dataDir);
    const bindingAccount = agentBindingCredentialAccount(layout.dataDir, 'codex');
    const accounts = [
      ['com.sapilume.control-center.bootstrap', scopedAccount],
      ['com.sapilume.connector.bootstrap', scopedAccount],
      [AGENT_BINDING_CREDENTIAL_SERVICE, bindingAccount],
    ] as const;
    for (const [service, account] of accounts) {
      runtimeFiles.recordCredentialAccount(service, account);
      await ports.credentials.create(service, account, 'secret-that-is-long-enough');
    }

    await new SapilumeInstaller(layout, ports).uninstall();

    for (const [service, account] of accounts) {
      await expect(ports.credentials.read(service, account)).resolves.toBeNull();
    }
    expect(runtimeFiles.listCredentialAccounts()).toEqual([]);
    expect(existsSync(join(layout.dataDir, 'uninstall.in-progress'))).toBe(false);
  });

  it('uses the retained deterministic account registry when SQLite is corrupt', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const ports = makePorts(homeDir);
    const runtimeFiles = new ControlCenterRuntimeFiles(layout.dataDir);
    runtimeFiles.ensureInstallationIdentity('installation-corrupt-db');
    const scopedAccount = bootstrapCredentialAccount(layout.dataDir);
    const bindingAccount = agentBindingCredentialAccount(layout.dataDir, 'codex');
    const accounts = [
      ['com.sapilume.control-center.bootstrap', scopedAccount],
      ['com.sapilume.connector.bootstrap', scopedAccount],
      [AGENT_BINDING_CREDENTIAL_SERVICE, bindingAccount],
    ] as const;
    for (const [service, account] of accounts) {
      runtimeFiles.recordCredentialAccount(service, account);
      await ports.credentials.create(service, account, 'secret');
    }
    writeFileSync(join(layout.dataDir, 'sapilume.db'), 'not a sqlite database');

    await new SapilumeInstaller(layout, ports).uninstall();

    for (const [service, account] of accounts) {
      await expect(ports.credentials.read(service, account)).resolves.toBeNull();
    }
    expect(runtimeFiles.listCredentialAccounts()).toEqual([]);
    expect(readFileSync(join(layout.dataDir, 'sapilume.db'), 'utf8')).toBe(
      'not a sqlite database',
    );
  });

  it('refuses an unrecognized credential account without deleting it', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const ports = makePorts(homeDir);
    const runtimeFiles = new ControlCenterRuntimeFiles(layout.dataDir);
    runtimeFiles.ensureInstallationIdentity('installation-unrecognized-account');
    runtimeFiles.recordCredentialAccount(AGENT_BINDING_CREDENTIAL_SERVICE, 'binding-old-shape');
    await ports.credentials.create(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      'binding-old-shape',
      'secret-that-must-not-be-guessed-away',
    );

    await expect(new SapilumeInstaller(layout, ports).uninstall())
      .rejects.toBeInstanceOf(InstallerUninstallIncomplete);
    await expect(ports.credentials.read(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      'binding-old-shape',
    )).resolves.toBe('secret-that-must-not-be-guessed-away');
  });

  it('reports an unverifiable credential cleanup instead of silently succeeding', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const ports = makePorts(homeDir);
    mkdirSync(layout.dataDir, { recursive: true });
    writeFileSync(join(layout.dataDir, 'sapilume.db'), 'not a sqlite database');

    const failure = await new SapilumeInstaller(layout, ports)
      .uninstall()
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(InstallerUninstallIncomplete);
    expect((failure as InstallerUninstallIncomplete).failures).toEqual(
      expect.arrayContaining([expect.objectContaining({ step: 'keychain-credentials' })]),
    );
    expect(existsSync(join(layout.dataDir, 'uninstall.in-progress'))).toBe(true);
  });

  it('a failing revert keeps the inventory entry and reports recovery actions', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const ports = makePorts(homeDir);
    const installer = new SapilumeInstaller(layout, ports);
    await installer.install();
    ports.pluginInstaller.failOnUninstall = new Error('codex cli down');

    const failure = await installer.uninstall().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(InstallerUninstallIncomplete);
    const incomplete = failure as InstallerUninstallIncomplete;
    expect(incomplete.code).toBe('INSTALLER_UNINSTALL_INCOMPLETE');
    expect(incomplete.failures).toHaveLength(1);
    expect(incomplete.failures[0]?.step).toBe('codex-plugin');
    expect(incomplete.failures[0]?.recoveryAction).toContain('codex plugin remove sapilume@sapilume-local');
    // Launcher entry reverted; plugin entries stay recorded for the next run.
    const remaining = ExternalChangeInventory.load(layout.dataDir).list().map((entry) => entry.kind);
    expect(remaining.sort()).toEqual(['codex-marketplace', 'codex-plugin']);

    // A later uninstall with a healthy CLI completes and clears the record.
    ports.pluginInstaller.failOnUninstall = null;
    await installer.uninstall();
    expect(ExternalChangeInventory.load(layout.dataDir).list()).toEqual([]);
  });

  it('keeps the LaunchAgent inventory and shutdown marker until the exact pid is down', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const ports = makePorts(homeDir);
    const installer = new SapilumeInstaller(layout, ports);
    await installer.install();
    ports.supervision.failOnDown = new Error('pid still alive');

    const failure = await installer.uninstall().catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(InstallerUninstallIncomplete);
    expect((failure as InstallerUninstallIncomplete).failures).toEqual(
      expect.arrayContaining([expect.objectContaining({ step: 'core-stop' })]),
    );
    expect(
      ExternalChangeInventory.load(layout.dataDir).list().map((entry) => entry.kind),
    ).toContain('core-launch-agent');
    expect(ports.launcher.readInstalledDefinition()).not.toBeNull();
    expect(existsSync(join(layout.dataDir, 'uninstall.in-progress'))).toBe(true);

    ports.supervision.failOnDown = null;
    await installer.uninstall();
    expect(existsSync(join(layout.dataDir, 'uninstall.in-progress'))).toBe(false);
  });
});

describe('resolveInstallLayout', () => {
  it('honors SAPILUME_DATA_DIR, CODEX_HOME and HOME in that precedence', () => {
    const layout = resolveInstallLayout({
      HOME: '/tmp/home-x',
      CODEX_HOME: '/tmp/codex-y',
      SAPILUME_DATA_DIR: '/tmp/data-z',
    });
    expect(layout.dataDir).toBe('/tmp/data-z');
    expect(layout.codexHome).toBe('/tmp/codex-y');
    expect(layout.coreServiceDefinitionPath).toBe(
      '/tmp/home-x/Library/LaunchAgents/com.sapilume.core.plist',
    );

    const defaults = resolveInstallLayout({ HOME: '/tmp/home-x' });
    expect(defaults.dataDir).toBe('/tmp/home-x/Library/Application Support/Sapilume');
    expect(defaults.codexHome).toBe('/tmp/home-x/.codex');
    // An explicit flag wins over the environment.
    expect(resolveInstallLayout({ HOME: '/tmp/home-x' }, '/tmp/flag-data').dataDir).toBe(
      '/tmp/flag-data',
    );
  });

  it('normalizes relative paths and rejects empty overrides', () => {
    const layout = resolveInstallLayout(
      { HOME: 'relative-home', CODEX_HOME: 'relative-codex' },
      'relative-data',
    );
    expect(layout.homeDir).toMatch(/^\//);
    expect(layout.dataDir).toMatch(/^\//);
    expect(layout.codexHome).toMatch(/^\//);
    expect(() => resolveInstallLayout({ HOME: '' })).toThrow(InstallLayoutInvalid);
    expect(() => resolveInstallLayout({ HOME: '/tmp/home', CODEX_HOME: '' })).toThrow(
      InstallLayoutInvalid,
    );
  });
});

describe('RuntimeFileCoreSupervision', () => {
  it('does not mistake an arbitrary local HTTP 200 for the managed core', async () => {
    const dir = makeDir();
    let payload: unknown = { status: 'ok', service: 'unrelated' };
    const server = createServer((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(payload));
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    try {
      const port = (server.address() as AddressInfo).port;
      new ControlCenterRuntimeFiles(dir).publish({
        runtimeId: 'runtime-reused-port',
        installationId: 'installation-reused-port',
        bootstrapCredentialAccount: 'bootstrap-account-reused-port',
        pid: process.pid,
        port,
        canonicalUrl: `http://sapilume-installation-reused-port-${port}.localhost:${port}/`,
        startedAtMs: Date.now(),
      });
      const supervision = new RuntimeFileCoreSupervision(dir);

      await expect(supervision.healthyCorePid()).resolves.toBeNull();
      payload = { status: 'ok', runtimeId: 'unrelated-runtime' };
      await expect(supervision.healthyCorePid()).resolves.toBeNull();
      payload = { status: 'ok', runtimeId: 'runtime-reused-port' };
      await expect(supervision.healthyCorePid()).resolves.toBe(process.pid);
    } finally {
      await new Promise<void>((resolveClose, rejectClose) =>
        server.close((error) => (error ? rejectClose(error) : resolveClose())),
      );
    }
  });

  it('treats a descriptor with a dead pid as down and clears the stale file', async () => {
    const dir = makeDir();
    const files = new ControlCenterRuntimeFiles(dir);
    // A pid that cannot exist: way beyond any live process.
    files.publish({
      runtimeId: 'runtime-dead',
      installationId: 'installation-dead',
      bootstrapCredentialAccount: 'bootstrap-account-dead',
      pid: 16_777_200,
      port: 1,
      canonicalUrl: 'http://sapilume-installation-dead-1.localhost:1/',
      startedAtMs: Date.now(),
    });
    const supervision = new RuntimeFileCoreSupervision(dir);
    await supervision.waitUntilDown(null);
    expect(files.read()).toBeNull();
  });

  it('does not call a live but unhealthy pid down', async () => {
    const dir = makeDir();
    const files = new ControlCenterRuntimeFiles(dir);
    // The current test process is alive but answers no Sapilume health probe.
    files.publish({
      runtimeId: 'runtime-hung',
      installationId: 'installation-hung',
      bootstrapCredentialAccount: 'bootstrap-account-hung',
      pid: process.pid,
      port: 1,
      canonicalUrl: 'http://sapilume-installation-hung-1.localhost:1/',
      startedAtMs: Date.now(),
    });
    const supervision = new RuntimeFileCoreSupervision(dir, {
      startTimeoutMs: 50,
      stopTimeoutMs: 50,
      pollIntervalMs: 5,
    });
    await expect(supervision.waitUntilDown(process.pid)).rejects.toThrow(/did not stop/);
    expect(files.read()).not.toBeNull();
  });
});

describe('rotateCoreLogs', () => {
  it('rotates oversized logs and keeps at most one .prev', async () => {
    const dir = makeDir();
    const logsDir = join(dir, 'logs');
    mkdirSync(logsDir, { recursive: true });
    const big = 'x'.repeat(11 * 1024 * 1024);
    writeFileSync(join(logsDir, 'core.stdout.log'), big);
    writeFileSync(join(logsDir, 'core.stderr.log'), 'small');
    rotateCoreLogs(dir);
    expect(existsSync(join(logsDir, 'core.stdout.log.prev'))).toBe(true);
    expect(existsSync(join(logsDir, 'core.stdout.log'))).toBe(false);
    expect(readFileSync(join(logsDir, 'core.stderr.log'), 'utf8')).toBe('small');
    // A second rotation replaces the previous .prev (bounded at 2 files).
    writeFileSync(join(logsDir, 'core.stdout.log'), big);
    rotateCoreLogs(dir);
    expect(readdirSync(logsDir).sort()).toEqual([
      'core.stderr.log',
      'core.stdout.log.prev',
    ]);
  });

  it('surfaces a rotation failure instead of pretending the bounded-log guarantee held', () => {
    const dir = makeDir();
    const logsDir = join(dir, 'logs');
    mkdirSync(logsDir, { recursive: true });
    const live = join(logsDir, 'core.stdout.log');
    writeFileSync(live, 'x'.repeat(11 * 1024 * 1024));
    // A directory at the exact rotation target makes rename fail reliably.
    mkdirSync(`${live}.prev`);

    expect(() => rotateCoreLogs(dir)).toThrow();
    expect(existsSync(live)).toBe(true);
    expect(existsSync(`${live}.prev`)).toBe(true);
  });
});

describe('SapilumeInstaller (real Codex CLI, isolated CODEX_HOME)', () => {
  it('installs, repairs and uninstalls the plugin side through the official command surface', { timeout: 120_000 }, async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const ports = makePorts(homeDir);
    const pluginInstaller = new CodexPluginInstaller(
      {
        templatesDir: codexPluginTemplatesDir,
        nodePath: layout.nodePath,
        bridgeMainPath: layout.bridgeMainPath,
        pluginVersion: '0.1.0',
      },
      new ProcessCodexCliRunner(30_000),
    );
    const installer = new SapilumeInstaller(layout, {
      ...ports,
      pluginInstaller,
      probePlugin: () =>
        new FileCodexPluginProbe(layout.codexHome, {
          nodePath: layout.nodePath,
          bridgeMainPath: layout.bridgeMainPath,
        }).probeCodexPlugin(),
    });
    const probe = new FileCodexPluginProbe(layout.codexHome, {
      nodePath: layout.nodePath,
      bridgeMainPath: layout.bridgeMainPath,
    });

    await installer.install();
    const installed = await probe.probeCodexPlugin();
    expect(installed).toMatchObject({
      marketplaceRegistered: true,
      pluginRegistered: true,
      cachePresent: true,
      pluginInstalled: true,
      installedVersion: '0.1.0',
    });
    expect(existsSync(join(layout.dataDir, 'codex-marketplace'))).toBe(true);

    // Upgrade/repair through the composition: plugin copy is reinstalled.
    await installer.repair();
    expect((await probe.probeCodexPlugin()).pluginInstalled).toBe(true);

    writeFileSync(join(layout.dataDir, 'sapilume.db'), 'user-data');
    for (const suffix of ['.previous', '.rendering']) {
      mkdirSync(join(layout.dataDir, `codex-marketplace${suffix}`), { recursive: true });
    }
    new ControlCenterRuntimeFiles(layout.dataDir).ensureInstallationIdentity(
      'plugin-only-installation',
    );
    await installer.uninstall();
    const removed = await probe.probeCodexPlugin();
    expect(removed.pluginInstalled).toBe(false);
    expect(removed.marketplaceRegistered).toBe(false);
    expect(existsSync(join(layout.dataDir, 'codex-marketplace'))).toBe(false);
    expect(
      readdirSync(layout.dataDir).some((entry) => entry.startsWith('codex-marketplace.')),
    ).toBe(false);
    expect(readFileSync(join(layout.dataDir, 'sapilume.db'), 'utf8')).toBe('user-data');
    expect(existsSync(join(layout.dataDir, 'external-change-inventory.json'))).toBe(false);
  });
});
