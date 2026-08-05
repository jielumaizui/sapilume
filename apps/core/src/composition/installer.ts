import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { CORE_LAUNCH_AGENT_LABEL } from '@sapilume/contracts/runtime-descriptor';
import { openDatabase } from '../adapters/sqlite/database.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { config } from '../config.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import type { CoreLaunchDescriptor, CoreLauncher } from '../platform/macos-launcher.js';
import {
  CODEX_MARKETPLACE_NAME,
  CODEX_PLUGIN_ID,
} from '../gateway/local-agent-gateway/codex-plugin-identity.js';
import type { CodexPluginStatus } from '../gateway/local-agent-gateway/local-agent-gateway.js';
import {
  codexPluginTemplatesDir,
  corePackageDir,
  defaultCodexBridgeMainPath,
} from './paths.js';
import { ControlCenterRuntimeFiles } from './control-center-runtime.js';
import {
  CONTROL_CENTER_BOOTSTRAP_SERVICE,
  CONNECTOR_BOOTSTRAP_SERVICE,
} from './control-center-credential.js';

/**
 * F0-11 installer / repair / uninstall orchestration. Every external
 * side effect (Codex marketplace + plugin registration, the current-user
 * LaunchAgent) is recorded in the external change inventory with its exact
 * object and recovery action, and every step has a repair/uninstall dual.
 * The data directory's user content (SourceEvidence, Projects, backups) is
 * never removed by uninstall.
 *
 * The first Control Center auto-open is owned by the core itself (the
 * settings-tracked first-start mechanism), so install, manual serve and
 * retry paths can never double-open or never-open.
 */

export interface InstallLayout {
  readonly homeDir: string;
  readonly dataDir: string;
  readonly codexHome: string;
  readonly nodePath: string;
  readonly coreMainPath: string;
  readonly bridgeMainPath: string;
  readonly templatesDir: string;
  readonly launcherLabel: string;
  readonly launcherPlistPath: string;
}

export const CORE_LAUNCHER_LABEL = CORE_LAUNCH_AGENT_LABEL;

/** Resolves the reference macOS install layout; env overrides keep tests isolated. */
export function resolveInstallLayout(
  env: NodeJS.ProcessEnv = process.env,
  dataDirOverride?: string,
): InstallLayout {
  const homeDir = env['HOME'] ?? homedir();
  const dataDir =
    dataDirOverride ??
    env['SAPILUME_DATA_DIR'] ??
    join(homeDir, 'Library', 'Application Support', 'Sapilume');
  const codexHome = env['CODEX_HOME'] ?? join(homeDir, '.codex');
  return {
    homeDir,
    dataDir,
    codexHome,
    nodePath: process.execPath,
    coreMainPath: join(corePackageDir, 'dist', 'main.js'),
    bridgeMainPath: defaultCodexBridgeMainPath,
    templatesDir: codexPluginTemplatesDir,
    launcherLabel: CORE_LAUNCHER_LABEL,
    launcherPlistPath: join(
      homeDir,
      'Library',
      'LaunchAgents',
      `${CORE_LAUNCHER_LABEL}.plist`,
    ),
  };
}

/** One runtime path check failed; the user gets a concrete recovery action. */
export class InstallerRuntimeInvalid extends Error {
  readonly code = 'INSTALLER_RUNTIME_INVALID';

  constructor(
    readonly missing: string[],
    readonly recoveryAction: string,
  ) {
    super(`Sapilume runtime is incomplete (${missing.join(', ')}). ${recoveryAction}`);
    this.name = 'InstallerRuntimeInvalid';
  }
}

/** A single install/repair step failed with its recovery action attached. */
export class InstallerStepFailed extends Error {
  readonly code = 'INSTALLER_STEP_FAILED';

  constructor(
    readonly step: string,
    readonly recoveryAction: string,
    cause: unknown,
  ) {
    super(
      `installer step "${step}" failed: ${cause instanceof Error ? cause.message : String(cause)}. ${recoveryAction}`,
      { cause },
    );
    this.name = 'InstallerStepFailed';
  }
}

export interface UninstallFailure {
  readonly step: string;
  readonly message: string;
  readonly recoveryAction: string;
}

/** Uninstall finished with leftovers; the inventory keeps the exact entries. */
export class InstallerUninstallIncomplete extends Error {
  readonly code = 'INSTALLER_UNINSTALL_INCOMPLETE';

  constructor(readonly failures: UninstallFailure[]) {
    super(
      `uninstall left ${failures.length} external change(s) behind: ${failures
        .map((failure) => `${failure.step} (${failure.recoveryAction})`)
        .join('; ')}`,
    );
    this.name = 'InstallerUninstallIncomplete';
  }
}

export interface ExternalChangeEntry {
  readonly kind: 'codex-marketplace' | 'codex-plugin' | 'core-launch-agent';
  /** The precise external object: absolute path, plugin id or launchd label. */
  readonly objectRef: string;
  /** What Sapilume did to it. */
  readonly action: string;
  /** The exact recovery action (command or instruction) that reverts it. */
  readonly revertAction: string;
}

interface InventoryFile {
  version: 1;
  updatedAtMs: number;
  entries: ExternalChangeEntry[];
}

const INVENTORY_FILENAME = 'external-change-inventory.json';

/**
 * The durable record of what Sapilume changed outside its own data
 * directory, with per-object recovery actions. Rewritten atomically after
 * every mutation step so a crash mid-install still leaves an accurate record.
 * A corrupt inventory is preserved aside (never silently trusted, never
 * silently discarded) and rebuilt as steps re-record themselves.
 */
export class ExternalChangeInventory {
  private entries: ExternalChangeEntry[] = [];

  private constructor(private readonly filePath: string) {}

  static load(dataDir: string): ExternalChangeInventory {
    const inventory = new ExternalChangeInventory(join(dataDir, INVENTORY_FILENAME));
    let raw: string;
    try {
      raw = readFileSync(inventory.filePath, 'utf8');
    } catch {
      return inventory;
    }
    try {
      const parsed = JSON.parse(raw) as InventoryFile;
      if (parsed.version === 1 && Array.isArray(parsed.entries)) {
        inventory.entries = parsed.entries;
      } else {
        throw new Error('unsupported inventory shape');
      }
    } catch {
      renameSync(inventory.filePath, `${inventory.filePath}.corrupt-${Date.now()}`);
    }
    return inventory;
  }

  list(): ExternalChangeEntry[] {
    return [...this.entries];
  }

  upsert(entry: ExternalChangeEntry): void {
    this.entries = [...this.entries.filter((existing) => existing.kind !== entry.kind), entry];
    this.persist();
  }

  remove(kind: ExternalChangeEntry['kind']): void {
    this.entries = this.entries.filter((entry) => entry.kind !== kind);
    this.persist();
  }

  /** Removes the inventory file itself (nothing external remains). */
  clear(): void {
    this.entries = [];
    rmSync(this.filePath, { force: true });
  }

  private persist(): void {
    const temporary = `${this.filePath}.tmp`;
    const payload: InventoryFile = {
      version: 1,
      updatedAtMs: Date.now(),
      entries: this.entries,
    };
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, this.filePath);
  }
}

/** How the installer observes the core it just started. */
export interface CoreSupervision {
  waitUntilHealthy(): Promise<void>;
  waitUntilDown(): Promise<void>;
  /** The pid of the healthy core answering on the runtime descriptor. */
  healthyCorePid(): Promise<number | null>;
}

async function waitFor(condition: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) {
      return true;
    }
    if (Date.now() > deadline) {
      return false;
    }
    await new Promise((resolveSleep) =>
      setTimeout(resolveSleep, config.installerPollIntervalMs.value),
    );
  }
}

/** Production supervision: runtime descriptor + /health/live. */
export class RuntimeFileCoreSupervision implements CoreSupervision {
  constructor(private readonly dataDir: string) {}

  async healthyCorePid(): Promise<number | null> {
    const runtime = new ControlCenterRuntimeFiles(this.dataDir).read();
    if (runtime === null) {
      return null;
    }
    // A descriptor naming a dead pid is stale even before the health probe.
    try {
      process.kill(runtime.pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        return null;
      }
    }
    const response = await fetch(`http://127.0.0.1:${runtime.port}/health/live`, {
      signal: AbortSignal.timeout(config.coreHealthProbeTimeoutMs.value),
    }).catch(() => null);
    return response !== null && response.ok ? runtime.pid : null;
  }

  async waitUntilHealthy(): Promise<void> {
    const healthy = await waitFor(
      async () => (await this.healthyCorePid()) !== null,
      config.installerCoreStartTimeoutMs.value,
    );
    if (!healthy) {
      throw new Error(
        `core did not become healthy within ${config.installerCoreStartTimeoutMs.value}ms`,
      );
    }
  }

  async waitUntilDown(): Promise<void> {
    const down = await waitFor(async () => {
      const runtime = new ControlCenterRuntimeFiles(this.dataDir).read();
      if (runtime === null) {
        return true;
      }
      // A descriptor whose process is dead and which no longer answers is a
      // leftover, not a running core: clear it and call it down, so uninstall
      // can never wedge on a stale file. Only ESRCH means dead (EPERM = alive).
      try {
        process.kill(runtime.pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
          return false;
        }
        new ControlCenterRuntimeFiles(this.dataDir).clear(runtime.runtimeId);
        return true;
      }
      if ((await this.healthyCorePid()) === null) {
        new ControlCenterRuntimeFiles(this.dataDir).clear(runtime.runtimeId);
        return true;
      }
      return false;
    }, config.installerCoreStopTimeoutMs.value);
    if (!down) {
      throw new Error(
        `core did not stop within ${config.installerCoreStopTimeoutMs.value}ms`,
      );
    }
  }
}

export interface InstallerPorts {
  launcher: CoreLauncher;
  pluginInstaller: PluginInstallPort;
  supervision: CoreSupervision;
  /** Read-only probe used to keep the inventory crash-accurate. */
  probePlugin(): Promise<CodexPluginStatus>;
  /** Keychain boundary: uninstall removes this installation's credentials. */
  credentials: SecureCredentialStore;
}

/** The plugin install/repair/remove seam (CodexPluginInstaller satisfies it). */
export interface PluginInstallPort {
  install(codexHome: string, marketplaceDir: string): Promise<unknown>;
  uninstall(codexHome: string): Promise<void>;
}

/**
 * Rotates launchd-captured core logs at process start, bounding their growth
 * even under a KeepAlive crash loop: at most one `.prev` plus the live file.
 */
export function rotateCoreLogs(dataDir: string): void {
  for (const name of ['core.stdout.log', 'core.stderr.log']) {
    const path = join(dataDir, 'logs', name);
    try {
      if (statSync(path).size > config.coreLogMaxBytes.value) {
        renameSync(path, `${path}.prev`);
      }
    } catch {
      // Missing or unreadable logs never block a core start.
    }
  }
}

export class SapilumeInstaller {
  constructor(
    private readonly layout: InstallLayout,
    private readonly ports: InstallerPorts,
  ) {}

  private marketplaceDir(): string {
    return join(this.layout.dataDir, 'codex-marketplace');
  }

  /** The launch descriptor: absolute runtime paths, plain serve. */
  launchDescriptor(): CoreLaunchDescriptor {
    return {
      programArguments: [
        this.layout.nodePath,
        this.layout.coreMainPath,
        'serve',
        '--data-dir',
        this.layout.dataDir,
      ],
      environment: {},
      stdoutPath: join(this.layout.dataDir, 'logs', 'core.stdout.log'),
      stderrPath: join(this.layout.dataDir, 'logs', 'core.stderr.log'),
    };
  }

  /** Runtime moved/upgraded detection: every absolute path must exist. */
  verifyRuntime(): void {
    const missing = [
      this.layout.nodePath,
      this.layout.coreMainPath,
      this.layout.bridgeMainPath,
      this.layout.templatesDir,
    ].filter((path) => !existsSync(path));
    if (missing.length > 0) {
      throw new InstallerRuntimeInvalid(
        missing,
        'Reinstall Sapilume or restore the runtime paths, then run `sapilume repair`.',
      );
    }
  }

  private pluginEntries(): ExternalChangeEntry[] {
    return [
      {
        kind: 'codex-marketplace',
        objectRef: this.marketplaceDir(),
        action: 'rendered and registered via `codex plugin marketplace add`',
        revertAction: `codex plugin marketplace remove ${CODEX_MARKETPLACE_NAME} (CODEX_HOME=${this.layout.codexHome})`,
      },
      {
        kind: 'codex-plugin',
        objectRef: CODEX_PLUGIN_ID,
        action: 'installed via `codex plugin add`',
        revertAction: `codex plugin remove ${CODEX_PLUGIN_ID} (CODEX_HOME=${this.layout.codexHome})`,
      },
    ];
  }

  private launchAgentEntry(action: string): ExternalChangeEntry {
    return {
      kind: 'core-launch-agent',
      objectRef: this.layout.launcherPlistPath,
      action,
      revertAction: `launchctl bootout gui/$UID/${this.layout.launcherLabel} && rm ${this.layout.launcherPlistPath}`,
    };
  }

  /** After a plugin-step failure, record whatever the probe still finds. */
  private async recordPluginState(inventory: ExternalChangeInventory): Promise<void> {
    const status = await this.ports.probePlugin().catch(() => null);
    if (status === null) {
      return;
    }
    const [marketplace, plugin] = this.pluginEntries();
    if (status.marketplaceRegistered) {
      inventory.upsert(marketplace as ExternalChangeEntry);
    }
    if (status.pluginInstalled) {
      inventory.upsert(plugin as ExternalChangeEntry);
    }
  }

  async install(): Promise<void> {
    this.verifyRuntime();
    mkdirSync(join(this.layout.dataDir, 'logs'), { recursive: true });
    const inventory = ExternalChangeInventory.load(this.layout.dataDir);

    try {
      await this.ports.pluginInstaller.install(this.layout.codexHome, this.marketplaceDir());
      for (const entry of this.pluginEntries()) {
        inventory.upsert(entry);
      }
    } catch (error) {
      await this.recordPluginState(inventory);
      throw new InstallerStepFailed(
        'codex-plugin',
        'Run `sapilume repair` to retry the plugin installation.',
        error,
      );
    }

    await this.step('core-launch-agent', 'Run `sapilume repair` to rewrite and reload the LaunchAgent.', async () => {
      await this.ports.launcher.install(this.launchDescriptor());
      inventory.upsert(
        this.launchAgentEntry(
          `plist written and loaded via launchctl bootstrap (label ${this.layout.launcherLabel})`,
        ),
      );
    });

    await this.step(
      'core-start',
      `Check ${join(this.layout.dataDir, 'logs')} and run \`sapilume doctor\`. If a manually started core is running, stop it first.`,
      async () => {
        await this.ports.supervision.waitUntilHealthy();
        await this.assertLauncherOwnsCore();
      },
    );
  }

  /** The healthy core must be the launchd one, or the LaunchAgent crash-loops on the instance lock. */
  private async assertLauncherOwnsCore(): Promise<void> {
    const healthyPid = await this.ports.supervision.healthyCorePid();
    const launcherPid = await this.ports.launcher.loadedPid();
    if (healthyPid === null || launcherPid === null || healthyPid !== launcherPid) {
      throw new Error(
        `the healthy core (pid ${healthyPid ?? 'unknown'}) is not the LaunchAgent's process (pid ${launcherPid ?? 'none'})`,
      );
    }
  }

  async repair(): Promise<void> {
    this.verifyRuntime();
    const inventory = ExternalChangeInventory.load(this.layout.dataDir);
    try {
      await this.ports.pluginInstaller.install(this.layout.codexHome, this.marketplaceDir());
      for (const entry of this.pluginEntries()) {
        inventory.upsert(entry);
      }
    } catch (error) {
      await this.recordPluginState(inventory);
      throw new InstallerStepFailed(
        'codex-plugin',
        'Resolve the reported Codex CLI error, then re-run `sapilume repair`.',
        error,
      );
    }
    await this.step('core-launch-agent', 'Resolve the reported launchctl error, then re-run `sapilume repair`.', async () => {
      const rendered = this.ports.launcher.renderPlist(this.launchDescriptor());
      const installed = this.ports.launcher.readInstalledPlist();
      if (installed !== rendered || !(await this.ports.launcher.isLoaded())) {
        await this.ports.launcher.install(this.launchDescriptor());
      }
      inventory.upsert(
        this.launchAgentEntry(
          `plist verified or rewritten; service loaded via launchctl (label ${this.layout.launcherLabel})`,
        ),
      );
    });
    const healthy = await this.ports.supervision.waitUntilHealthy().then(
      () => true,
      () => false,
    );
    if (!healthy) {
      await this.step(
        'core-start',
        `Check ${join(this.layout.dataDir, 'logs')} and run \`sapilume doctor\`.`,
        async () => {
          await this.ports.launcher.kickstart();
          await this.ports.supervision.waitUntilHealthy();
        },
      );
    }
    await this.step(
      'core-start',
      `A core is running outside the LaunchAgent; stop it first, then re-run \`sapilume repair\`.`,
      () => this.assertLauncherOwnsCore(),
    );
  }

  /** Revertible uninstall: every step has a recorded dual; user data stays. */
  async uninstall(): Promise<void> {
    const inventory = ExternalChangeInventory.load(this.layout.dataDir);
    const failures: UninstallFailure[] = [];

    try {
      // Unload first and keep the plist until the process is down: while the
      // plist exists, a firing bridge hook kickstarts the MANAGED agent
      // instead of spawning an unmanaged core that would fight the lock.
      await this.ports.launcher.unload();
      inventory.remove('core-launch-agent');
    } catch (error) {
      failures.push({
        step: 'core-launch-agent',
        message: error instanceof Error ? error.message : String(error),
        recoveryAction: `launchctl bootout gui/$UID/${this.layout.launcherLabel} && rm ${this.layout.launcherPlistPath}`,
      });
    }
    // Only when the LaunchAgent is actually gone do we wait for the process
    // to die; a lingering core is its own failure with its own recovery.
    if (!failures.some((failure) => failure.step === 'core-launch-agent')) {
      try {
        await this.ports.supervision.waitUntilDown();
      } catch (error) {
        failures.push({
          step: 'core-stop',
          message: error instanceof Error ? error.message : String(error),
          recoveryAction: `stop the running core process, then re-run \`sapilume uninstall\``,
        });
      }
      if (!failures.some((failure) => failure.step === 'core-stop')) {
        try {
          this.ports.launcher.removePlist();
        } catch (error) {
          failures.push({
            step: 'core-launch-agent',
            message: error instanceof Error ? error.message : String(error),
            recoveryAction: `rm ${this.layout.launcherPlistPath}`,
          });
        }
      }
    }

    let pluginRemoved = false;
    try {
      await this.ports.pluginInstaller.uninstall(this.layout.codexHome);
      pluginRemoved = true;
      inventory.remove('codex-plugin');
      inventory.remove('codex-marketplace');
    } catch (error) {
      failures.push({
        step: 'codex-plugin',
        message: error instanceof Error ? error.message : String(error),
        recoveryAction: `codex plugin remove ${CODEX_PLUGIN_ID} && codex plugin marketplace remove ${CODEX_MARKETPLACE_NAME} (CODEX_HOME=${this.layout.codexHome})`,
      });
    }
    // Only a fully deregistered marketplace render directory may be removed.
    if (pluginRemoved) {
      try {
        rmSync(this.marketplaceDir(), { recursive: true, force: true });
      } catch (error) {
        failures.push({
          step: 'marketplace-render-dir',
          message: error instanceof Error ? error.message : String(error),
          recoveryAction: `rm -rf ${this.marketplaceDir()}`,
        });
      }
    }

    // This installation's bootstrap credentials leave the Keychain as well.
    // The backup key deliberately stays: archived backups restorability
    // depends on it.
    let installationId: string | null = null;
    const dbPath = join(this.layout.dataDir, 'sapilume.db');
    if (existsSync(dbPath)) {
      try {
        const db = openDatabase(dbPath, config.sqliteBusyTimeoutMs.value);
        try {
          installationId = new SqliteInstallationRepository(db).get()?.installationId ?? null;
        } finally {
          db.close();
        }
      } catch {
        installationId = null;
      }
    }
    if (installationId !== null) {
      try {
        await this.ports.credentials.delete(CONTROL_CENTER_BOOTSTRAP_SERVICE, installationId);
        await this.ports.credentials.delete(CONNECTOR_BOOTSTRAP_SERVICE, installationId);
      } catch (error) {
        failures.push({
          step: 'keychain-credentials',
          message: error instanceof Error ? error.message : String(error),
          recoveryAction: `security delete-generic-password -s ${CONTROL_CENTER_BOOTSTRAP_SERVICE} -a ${installationId} && security delete-generic-password -s ${CONNECTOR_BOOTSTRAP_SERVICE} -a ${installationId}`,
        });
      }
    }

    if (failures.length === 0) {
      inventory.clear();
    }
    if (failures.length > 0) {
      throw new InstallerUninstallIncomplete(failures);
    }
  }

  private async step(name: string, recoveryAction: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      throw new InstallerStepFailed(name, recoveryAction, error);
    }
  }
}
