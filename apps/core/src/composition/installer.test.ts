import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../adapters/sqlite/database.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { CodexPluginInstaller, ProcessCodexCliRunner } from '../gateway/local-agent-gateway/codex-plugin-installer.js';
import { MacosCodexPluginProbe } from '../platform/macos-codex-plugin-probe.js';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import type { CoreLaunchDescriptor, CoreLauncher } from '../platform/macos-launcher.js';
import {
  ExternalChangeInventory,
  InstallerRuntimeInvalid,
  InstallerStepFailed,
  InstallerUninstallIncomplete,
  RuntimeFileCoreSupervision,
  SapilumeInstaller,
  resolveInstallLayout,
  rotateCoreLogs,
  type CoreSupervision,
  type InstallLayout,
  type InstallerPorts,
  type PluginInstallPort,
} from './installer.js';
import { ControlCenterRuntimeFiles } from './control-center-runtime.js';
import { codexPluginTemplatesDir, defaultCodexBridgeMainPath, defaultMigrationsDir } from './paths.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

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
    nodePath: process.execPath,
    coreMainPath,
    bridgeMainPath,
    templatesDir: codexPluginTemplatesDir,
    launcherLabel: 'com.sapilume.core',
    launcherPlistPath: join(homeDir, 'Library', 'LaunchAgents', 'com.sapilume.core.plist'),
  };
}

class FakeLauncher implements CoreLauncher {
  readonly plistPath: string;
  readonly label = 'com.sapilume.core';
  calls: string[] = [];
  pid: number | null = null;
  private installed: string | null = null;
  private loaded = false;
  failOnInstall: Error | null = null;
  failOnUninstall: Error | null = null;

  constructor(homeDir: string) {
    this.plistPath = join(homeDir, 'Library', 'LaunchAgents', 'com.sapilume.core.plist');
  }

  renderPlist(descriptor: CoreLaunchDescriptor): string {
    return JSON.stringify(descriptor);
  }

  readInstalledPlist(): string | null {
    return this.installed;
  }

  install(descriptor: CoreLaunchDescriptor): Promise<void> {
    this.calls.push('install');
    if (this.failOnInstall !== null) {
      return Promise.reject(this.failOnInstall);
    }
    this.installed = this.renderPlist(descriptor);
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

  removePlist(): void {
    this.calls.push('removePlist');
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
  healthy = true;
  /** Pid reported by the healthy runtime descriptor; matches the launcher by default. */
  healthyPid: number | null = 4242;

  waitUntilHealthy(): Promise<void> {
    return this.healthy ? Promise.resolve() : Promise.reject(new Error('core never came up'));
  }

  waitUntilDown(): Promise<void> {
    this.downWaits += 1;
    return Promise.resolve();
  }

  healthyCorePid(): Promise<number | null> {
    return Promise.resolve(this.healthy ? this.healthyPid : null);
  }
}

class FakePluginInstaller implements PluginInstallPort {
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
        pluginInstalled: false,
        pluginEnabled: false,
        installedVersion: null,
        mcpServerConfigured: false,
        error: null,
      }),
  };
}

describe('SapilumeInstaller (fake ports)', () => {
  it('installs fresh: plugin, launcher, health wait with pid match, full inventory', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const ports = makePorts(homeDir);
    await new SapilumeInstaller(layout, ports).install();

    const descriptor = JSON.parse(ports.launcher.readInstalledPlist() as string) as CoreLaunchDescriptor;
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
      layout.launcherPlistPath,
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
    expect(ports.launcher.readInstalledPlist()).toBe(ports.launcher.renderPlist(installer.launchDescriptor()));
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

  it('repair bootstraps when the service was unloaded externally, and kickstarts an unhealthy core', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const ports = makePorts(homeDir);
    const installer = new SapilumeInstaller(layout, ports);
    await installer.install();

    // Unchanged plist + loaded + healthy: no launcher writes at all.
    ports.launcher.calls = [];
    await installer.repair();
    expect(ports.launcher.calls).toEqual([]);

    // Unloaded externally: re-install.
    ports.launcher.forceUnloaded();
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
        pluginInstalled: false,
        pluginEnabled: false,
        installedVersion: null,
        mcpServerConfigured: false,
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

  it('uninstall reverts every external change but keeps user data', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const ports = makePorts(homeDir);
    const installer = new SapilumeInstaller(layout, ports);
    await installer.install();
    // User data marker: SourceEvidence/Projects live in this file family.
    writeFileSync(join(layout.dataDir, 'sapilume.db'), 'user-data');

    await installer.uninstall();
    expect(ports.launcher.calls).toContain('unload');
    expect(ports.launcher.calls).toContain('removePlist');
    expect(ports.pluginInstaller.calls.some((call) => call.startsWith('uninstall:'))).toBe(true);
    expect(ports.supervision.downWaits).toBe(1);
    expect(existsSync(join(layout.dataDir, 'external-change-inventory.json'))).toBe(false);
    expect(readFileSync(join(layout.dataDir, 'sapilume.db'), 'utf8')).toBe('user-data');
  });

  it('uninstall removes this installation’s bootstrap credentials from the Keychain', async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    mkdirSync(layout.dataDir, { recursive: true });
    // A real database carrying this installation's identity.
    const db = openDatabase(join(layout.dataDir, 'sapilume.db'), 1000);
    runMigrations(db, defaultMigrationsDir);
    new SqliteInstallationRepository(db).create(23117, 'installation-to-remove');
    db.close();
    const ports = makePorts(homeDir);
    await ports.credentials.create(
      'com.sapilume.control-center.bootstrap',
      'installation-to-remove',
      'x'.repeat(43),
    );
    await ports.credentials.create(
      'com.sapilume.connector.bootstrap',
      'installation-to-remove',
      'y'.repeat(43),
    );

    await new SapilumeInstaller(layout, ports).uninstall();

    await expect(
      ports.credentials.read('com.sapilume.control-center.bootstrap', 'installation-to-remove'),
    ).resolves.toBeNull();
    await expect(
      ports.credentials.read('com.sapilume.connector.bootstrap', 'installation-to-remove'),
    ).resolves.toBeNull();
    // User data still untouched.
    expect(existsSync(join(layout.dataDir, 'sapilume.db'))).toBe(true);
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
    expect(layout.launcherPlistPath).toBe(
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
});

describe('RuntimeFileCoreSupervision', () => {
  it('treats a descriptor with a dead pid as down and clears the stale file', async () => {
    const dir = makeDir();
    const files = new ControlCenterRuntimeFiles(dir);
    // A pid that cannot exist: way beyond any live process.
    files.publish({
      installationId: 'installation-dead',
      pid: 16_777_200,
      port: 1,
      canonicalUrl: 'http://sapilume-installation-dead-1.localhost:1/',
      startedAtMs: Date.now(),
    });
    const supervision = new RuntimeFileCoreSupervision(dir);
    await supervision.waitUntilDown();
    expect(files.read()).toBeNull();
  });

  it('clears a descriptor whose live pid does not answer health (reused or hung)', async () => {
    const dir = makeDir();
    const files = new ControlCenterRuntimeFiles(dir);
    // The current test process is alive but answers no Sapilume health probe.
    files.publish({
      installationId: 'installation-hung',
      pid: process.pid,
      port: 1,
      canonicalUrl: 'http://sapilume-installation-hung-1.localhost:1/',
      startedAtMs: Date.now(),
    });
    const supervision = new RuntimeFileCoreSupervision(dir);
    await supervision.waitUntilDown();
    expect(files.read()).toBeNull();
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
});

describe('SapilumeInstaller (real Codex CLI, isolated CODEX_HOME)', () => {
  it('installs, repairs and uninstalls the plugin side through the official command surface', { timeout: 120_000 }, async () => {
    const homeDir = makeDir();
    const layout = makeLayout(homeDir);
    const ports = makePorts(homeDir);
    const pluginInstaller = new CodexPluginInstaller(
      {
        templatesDir: codexPluginTemplatesDir,
        nodePath: process.execPath,
        bridgeMainPath: defaultCodexBridgeMainPath,
        pluginVersion: '0.1.0',
      },
      new ProcessCodexCliRunner(30_000),
    );
    const installer = new SapilumeInstaller(layout, {
      ...ports,
      pluginInstaller,
      probePlugin: () => new MacosCodexPluginProbe(layout.codexHome).probeCodexPlugin(),
    });
    const probe = new MacosCodexPluginProbe(layout.codexHome);

    await installer.install();
    const installed = await probe.probeCodexPlugin();
    expect(installed).toMatchObject({
      marketplaceRegistered: true,
      pluginInstalled: true,
      installedVersion: '0.1.0',
    });
    expect(existsSync(join(layout.dataDir, 'codex-marketplace'))).toBe(true);

    // Upgrade/repair through the composition: plugin copy is reinstalled.
    await installer.repair();
    expect((await probe.probeCodexPlugin()).pluginInstalled).toBe(true);

    writeFileSync(join(layout.dataDir, 'sapilume.db'), 'user-data');
    await installer.uninstall();
    const removed = await probe.probeCodexPlugin();
    expect(removed.pluginInstalled).toBe(false);
    expect(removed.marketplaceRegistered).toBe(false);
    expect(existsSync(join(layout.dataDir, 'codex-marketplace'))).toBe(false);
    expect(readFileSync(join(layout.dataDir, 'sapilume.db'), 'utf8')).toBe('user-data');
    expect(existsSync(join(layout.dataDir, 'external-change-inventory.json'))).toBe(false);
  });
});
