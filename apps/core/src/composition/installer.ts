import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CORE_UNINSTALL_MARKER_FILENAME } from '@sapilume/contracts/runtime-descriptor';
import { config } from '../config.js';
import { verifyCoreLiveness } from '../support/core-liveness.js';
import { cleanupAndRethrow } from '../support/resource-cleanup.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import type { AgentTypeId } from '../modules/user-control/user-control-contract.js';
import type { CoreLaunchDescriptor, CoreLauncher } from '../platform/macos-launcher.js';
import {
  CODEX_MARKETPLACE_NAME,
  CODEX_PLUGIN_ID,
} from '../adapters/codex/codex-plugin-identity.js';
import type { CodexPluginStatus } from '../adapters/codex/codex-observation.js';
import { marketplaceRenderArtifactPaths } from '../adapters/codex/codex-plugin-installer.js';
import { ControlCenterRuntimeFiles } from './control-center-runtime.js';
import { acquireInstallerOperationLock } from './installer-operation-lock.js';
import {
  ExternalChangeInventory,
  INVENTORY_FILENAME,
  type ExternalChangeEntry,
} from './external-change-inventory.js';
import { deleteOwnedRuntimeCredentials } from './uninstall-credential-cleanup.js';
import type { InstallLayout } from './install-layout.js';
import {
  installOrRepairClaudeCodeHooks,
  uninstallClaudeCodeHooks,
  type ClaudeCodeHookInstallPort,
} from './claude-code-hook-lifecycle.js';
import {
  installOrRepairOpenCodePlugin,
  uninstallOpenCodePlugin,
  type OpenCodePluginInstallPort,
} from './opencode-plugin-lifecycle.js';
import {
  installOrRepairHermesPlugin,
  uninstallHermesPlugin,
  type HermesPluginInstallPort,
} from './hermes-plugin-lifecycle.js';
import {
  installOrRepairClinePlugin,
  uninstallClinePlugin,
  type ClinePluginInstallPort,
} from './cline-plugin-lifecycle.js';
import {
  installOrRepairOpenClawPlugin,
  uninstallOpenClawPlugin,
  type OpenClawPluginInstallPort,
} from './openclaw-plugin-lifecycle.js';

export type { ClaudeCodeHookInstallPort } from './claude-code-hook-lifecycle.js';
export type { OpenCodePluginInstallPort } from './opencode-plugin-lifecycle.js';
export type { HermesPluginInstallPort } from './hermes-plugin-lifecycle.js';
export type { ClinePluginInstallPort } from './cline-plugin-lifecycle.js';
export type { OpenClawPluginInstallPort } from './openclaw-plugin-lifecycle.js';

/**
 * Installer / repair / uninstall orchestration. Codex registration and the
 * current-user LaunchAgent are recorded in the external change inventory;
 * Keychain ownership is recorded separately in installation.identity.json.
 * Every step has a repair/uninstall dual.
 * The data directory's user content (SourceEvidence and backups) is
 * never removed by uninstall.
 *
 * The first Control Center auto-open is owned by the core itself (the
 * settings-tracked first-start mechanism), so install, manual serve and
 * retry paths can never double-open or never-open.
 */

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

/** How the installer observes the core it just started. */
export interface CoreSupervision {
  waitUntilHealthy(): Promise<void>;
  /** Waits for the exact managed pid; null means no managed pid was observed. */
  waitUntilDown(expectedPid: number | null): Promise<void>;
  /** The pid of the healthy core answering on the runtime descriptor. */
  healthyCorePid(): Promise<number | null>;
}

async function waitFor(
  condition: () => Promise<boolean>,
  timeoutMs: number,
  pollIntervalMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) {
      return true;
    }
    if (Date.now() > deadline) {
      return false;
    }
    await new Promise((resolveSleep) =>
      setTimeout(resolveSleep, pollIntervalMs),
    );
  }
}

/** Production supervision: runtime descriptor + /health/live. */
export class RuntimeFileCoreSupervision implements CoreSupervision {
  constructor(
    private readonly dataDir: string,
    private readonly timing: {
      startTimeoutMs: number;
      stopTimeoutMs: number;
      pollIntervalMs: number;
    } = {
      startTimeoutMs: config.installerCoreStartTimeoutMs.value,
      stopTimeoutMs: config.installerCoreStopTimeoutMs.value,
      pollIntervalMs: config.installerPollIntervalMs.value,
    },
  ) {}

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
    try {
      await verifyCoreLiveness({
        port: runtime.port,
        runtimeId: runtime.runtimeId,
        timeoutMs: config.coreHealthProbeTimeoutMs.value,
      });
    } catch {
      return null;
    }
    return runtime.pid;
  }

  async waitUntilHealthy(): Promise<void> {
    const healthy = await waitFor(
      async () => (await this.healthyCorePid()) !== null,
      this.timing.startTimeoutMs,
      this.timing.pollIntervalMs,
    );
    if (!healthy) {
      throw new Error(
        `core did not become healthy within ${this.timing.startTimeoutMs}ms`,
      );
    }
  }

  async waitUntilDown(expectedPid: number | null): Promise<void> {
    const down = await waitFor(async () => {
      const runtime = new ControlCenterRuntimeFiles(this.dataDir).read();
      const pid = expectedPid ?? runtime?.pid ?? null;
      if (pid === null) {
        return true;
      }
      // Only ESRCH proves process exit. A failed health request can mean a
      // hung or shutting-down process and must never be promoted to "down".
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
          return false;
        }
        if (runtime?.pid === pid) {
          new ControlCenterRuntimeFiles(this.dataDir).clear(runtime.runtimeId);
        }
        return true;
      }
      return false;
    }, this.timing.stopTimeoutMs, this.timing.pollIntervalMs);
    if (!down) {
      throw new Error(
        `core did not stop within ${this.timing.stopTimeoutMs}ms`,
      );
    }
  }
}

export interface InstallerPorts {
  launcher: CoreLauncher;
  pluginInstaller: PluginInstallPort;
  claudeCodeHooks?: ClaudeCodeHookInstallPort | undefined;
  openCodePlugin?: OpenCodePluginInstallPort | undefined;
  hermesPlugin?: HermesPluginInstallPort | undefined;
  clinePlugin?: ClinePluginInstallPort | undefined;
  openClawPlugin?: OpenClawPluginInstallPort | undefined;
  supervision: CoreSupervision;
  /** Read-only probe used to keep the inventory crash-accurate. */
  probePlugin(): Promise<CodexPluginStatus>;
  /** Keychain boundary: uninstall removes this installation's credentials. */
  credentials: SecureCredentialStore;
}

/** The plugin install/repair/remove seam (CodexPluginInstaller satisfies it). */
export interface PluginInstallPort {
  /** Agent whose external installation this port owns. */
  readonly agentType: AgentTypeId;
  install(codexHome: string, marketplaceDir: string): Promise<unknown>;
  uninstall(codexHome: string): Promise<void>;
}

export class SapilumeInstaller {
  constructor(
    private readonly layout: InstallLayout,
    private readonly ports: InstallerPorts,
  ) {}

  private marketplaceDir(): string {
    return join(this.layout.dataDir, 'codex-marketplace');
  }

  private uninstallMarkerPath(): string {
    return join(this.layout.dataDir, CORE_UNINSTALL_MARKER_FILENAME);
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
    const required = [
      { path: this.layout.nodePath, kind: 'file' as const },
      { path: this.layout.coreMainPath, kind: 'file' as const },
      { path: this.layout.bridgeMainPath, kind: 'file' as const },
      { path: this.layout.templatesDir, kind: 'directory' as const },
    ];
    if (this.ports.claudeCodeHooks !== undefined) {
      required.push({ path: this.ports.claudeCodeHooks.bridgeMainPath, kind: 'file' as const });
    }
    if (this.ports.openCodePlugin !== undefined) {
      required.push({ path: this.ports.openCodePlugin.bridgePluginPath, kind: 'file' as const });
    }
    if (this.ports.hermesPlugin !== undefined) {
      required.push({ path: this.ports.hermesPlugin.bridgeMainPath, kind: 'file' as const });
    }
    if (this.ports.clinePlugin !== undefined) {
      required.push({ path: this.ports.clinePlugin.bridgePluginPath, kind: 'file' as const });
    }
    if (this.ports.openClawPlugin !== undefined) {
      required.push({ path: this.ports.openClawPlugin.bridgePluginPath, kind: 'file' as const });
    }
    const missing = required.flatMap((entry) => {
      try {
        const stat = statSync(entry.path);
        const correctType = entry.kind === 'file' ? stat.isFile() : stat.isDirectory();
        return correctType ? [] : [entry.path];
      } catch {
        return [entry.path];
      }
    });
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

  /** Write-ahead ownership: a crash after a CLI mutation can never lose its recovery dual. */
  private journalPluginMutation(inventory: ExternalChangeInventory): void {
    for (const entry of this.pluginEntries()) {
      inventory.upsert({
        ...entry,
        action: 'Codex plugin mutation started; the object may already exist',
      });
    }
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
    if (status === null || status.error !== null) {
      // Keep the write-ahead entries: absence is not proven.
      return;
    }
    const [marketplace, plugin] = this.pluginEntries();
    if (status.marketplaceRegistered) {
      inventory.upsert(marketplace as ExternalChangeEntry);
    } else {
      inventory.remove('codex-marketplace');
    }
    if (status.pluginRegistered || status.cachePresent) {
      inventory.upsert(plugin as ExternalChangeEntry);
    } else {
      inventory.remove('codex-plugin');
    }
  }

  private installOrRepairClaudeCodeHooks(inventory: ExternalChangeInventory): Promise<void> {
    const hooks = this.ports.claudeCodeHooks;
    if (hooks === undefined) return Promise.resolve();
    return this.step(
      'claude-code-hooks',
      'Resolve the reported Claude Code settings error, then re-run `sapilume repair`.',
      () => installOrRepairClaudeCodeHooks(hooks, inventory),
    );
  }

  private installOrRepairOpenCodePlugin(inventory: ExternalChangeInventory): Promise<void> {
    const plugin = this.ports.openCodePlugin;
    if (plugin === undefined) return Promise.resolve();
    return this.step(
      'opencode-plugin',
      'Resolve the reported OpenCode plugin directory error, then re-run `sapilume repair`.',
      () => installOrRepairOpenCodePlugin(plugin, inventory),
    );
  }

  private installOrRepairHermesPlugin(inventory: ExternalChangeInventory): Promise<void> {
    const plugin = this.ports.hermesPlugin;
    if (plugin === undefined) return Promise.resolve();
    return this.step(
      'hermes-plugin',
      'Resolve the reported Hermes plugin directory or CLI error, then re-run `sapilume repair`.',
      () => installOrRepairHermesPlugin(plugin, inventory),
    );
  }

  private installOrRepairClinePlugin(inventory: ExternalChangeInventory): Promise<void> {
    const plugin = this.ports.clinePlugin;
    if (plugin === undefined) return Promise.resolve();
    return this.step(
      'cline-plugin',
      'Resolve the reported Cline plugin or SessionShutdown hook directory error, then re-run `sapilume repair`.',
      () => installOrRepairClinePlugin(plugin, inventory),
    );
  }

  private installOrRepairOpenClawPlugin(inventory: ExternalChangeInventory): Promise<void> {
    const plugin = this.ports.openClawPlugin;
    return plugin === undefined ? Promise.resolve() : this.step('openclaw-plugin', 'Resolve the reported OpenClaw plugin or CLI error, then re-run `sapilume repair`.', () => installOrRepairOpenClawPlugin(plugin, inventory));
  }

  async install(): Promise<void> {
    const lock = acquireInstallerOperationLock(this.layout.dataDir);
    try {
      await this.installOwned();
    } catch (error) {
      cleanupAndRethrow(error, 'install failed and its lifecycle lock could not release', [
        () => lock.release(),
      ]);
    }
    lock.release();
  }

  private async installOwned(): Promise<void> {
    this.verifyRuntime();
    rmSync(this.uninstallMarkerPath(), { force: true });
    mkdirSync(join(this.layout.dataDir, 'logs'), { recursive: true });
    const inventory = ExternalChangeInventory.load(this.layout.dataDir);

    this.journalPluginMutation(inventory);
    try {
      await this.ports.pluginInstaller.install(this.layout.codexHome, this.marketplaceDir());
      for (const entry of this.pluginEntries()) {
        inventory.upsert(entry);
      }
    } catch (error) {
      let cause: unknown = error;
      try {
        await this.recordPluginState(inventory);
      } catch (recordError) {
        cause = new AggregateError(
          [error, recordError],
          'plugin installation failed and its observed inventory state could not be recorded',
        );
      }
      throw new InstallerStepFailed(
        'codex-plugin',
        'Run `sapilume repair` to retry the plugin installation.',
        cause,
      );
    }
    await this.installOrRepairClaudeCodeHooks(inventory);
    await this.installOrRepairOpenCodePlugin(inventory);
    await this.installOrRepairHermesPlugin(inventory);
    await this.installOrRepairClinePlugin(inventory);
    await this.installOrRepairOpenClawPlugin(inventory);

    inventory.upsert(this.launchAgentEntry('LaunchAgent installation started; the object may already exist'));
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
    const lock = acquireInstallerOperationLock(this.layout.dataDir);
    try {
      await this.repairOwned();
    } catch (error) {
      cleanupAndRethrow(error, 'repair failed and its lifecycle lock could not release', [
        () => lock.release(),
      ]);
    }
    lock.release();
  }

  private async repairOwned(): Promise<void> {
    this.verifyRuntime();
    rmSync(this.uninstallMarkerPath(), { force: true });
    const inventory = ExternalChangeInventory.load(this.layout.dataDir);
    this.journalPluginMutation(inventory);
    try {
      await this.ports.pluginInstaller.install(this.layout.codexHome, this.marketplaceDir());
      for (const entry of this.pluginEntries()) {
        inventory.upsert(entry);
      }
    } catch (error) {
      let cause: unknown = error;
      try {
        await this.recordPluginState(inventory);
      } catch (recordError) {
        cause = new AggregateError(
          [error, recordError],
          'plugin repair failed and its observed inventory state could not be recorded',
        );
      }
      throw new InstallerStepFailed(
        'codex-plugin',
        'Resolve the reported Codex CLI error, then re-run `sapilume repair`.',
        cause,
      );
    }
    await this.installOrRepairClaudeCodeHooks(inventory);
    await this.installOrRepairOpenCodePlugin(inventory);
    await this.installOrRepairHermesPlugin(inventory);
    await this.installOrRepairClinePlugin(inventory);
    await this.installOrRepairOpenClawPlugin(inventory);
    inventory.upsert(this.launchAgentEntry('LaunchAgent repair started; the object may already exist'));
    let launcherReinstalled = false;
    await this.step('core-launch-agent', 'Resolve the reported launchctl error, then re-run `sapilume repair`.', async () => {
      const rendered = this.ports.launcher.renderPlist(this.launchDescriptor());
      const installed = this.ports.launcher.readInstalledPlist();
      if (installed !== rendered || !(await this.ports.launcher.isLoaded())) {
        await this.ports.launcher.install(this.launchDescriptor());
        launcherReinstalled = true;
      }
      inventory.upsert(
        this.launchAgentEntry(
          `plist verified or rewritten; service loaded via launchctl (label ${this.layout.launcherLabel})`,
        ),
      );
    });
    if (!launcherReinstalled) {
      await this.step(
        'core-restart',
        `If another core owns ${this.layout.dataDir}, stop it first; otherwise check ${join(this.layout.dataDir, 'logs')} and re-run \`sapilume repair\`.`,
        async () => {
          // Never use kickstart to hide a manually served core. When a
          // healthy runtime exists it must already belong to this LaunchAgent.
          if ((await this.ports.supervision.healthyCorePid()) !== null) {
            await this.assertLauncherOwnsCore();
          }
          await this.ports.launcher.kickstart();
        },
      );
    }
    await this.step(
      'core-start',
      `Check ${join(this.layout.dataDir, 'logs')} and run \`sapilume doctor\`. If a core is running outside the LaunchAgent, stop it first.`,
      async () => {
        await this.ports.supervision.waitUntilHealthy();
        await this.assertLauncherOwnsCore();
        inventory.upsert(
          this.launchAgentEntry(
            `plist verified or rewritten; repaired runtime activated and healthy under launchctl (label ${this.layout.launcherLabel})`,
          ),
        );
      },
    );
  }

  /** Revertible uninstall: every step has a recorded dual; user data stays. */
  async uninstall(): Promise<void> {
    const lock = acquireInstallerOperationLock(this.layout.dataDir);
    try {
      await this.uninstallOwned();
    } catch (error) {
      cleanupAndRethrow(error, 'uninstall failed and its lifecycle lock could not release', [
        () => lock.release(),
      ]);
    }
    lock.release();
  }

  private async uninstallOwned(): Promise<void> {
    try {
      mkdirSync(this.layout.dataDir, { recursive: true });
      writeFileSync(this.uninstallMarkerPath(), 'uninstalling\n', { mode: 0o600 });
    } catch (error) {
      throw new InstallerUninstallIncomplete([
        {
          step: 'uninstall-marker',
          message: error instanceof Error ? error.message : String(error),
          recoveryAction: `make ${this.layout.dataDir} writable, then retry uninstall`,
        },
      ]);
    }
    const inventory = ExternalChangeInventory.load(this.layout.dataDir);
    const failures: UninstallFailure[] = [];
    let managedPid: number | null = null;

    try {
      // Unload first and keep the plist until the process is down. The bridge
      // never spawns an unmanaged core, and the uninstall marker also forbids
      // a LaunchAgent kickstart during this shutdown window.
      managedPid = await this.ports.launcher.loadedPid();
      await this.ports.launcher.unload();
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
        await this.ports.supervision.waitUntilDown(managedPid);
      } catch (error) {
        failures.push({
          step: 'core-stop',
          message: error instanceof Error ? error.message : String(error),
          recoveryAction: `stop the running core process, then re-run \`sapilume uninstall\``,
        });
      }
      if (!failures.some((failure) => failure.step === 'core-stop')) {
        try {
          if (await this.ports.launcher.isLoaded()) {
            throw new Error(`launchd still reports ${this.layout.launcherLabel} as loaded`);
          }
          this.ports.launcher.removePlist();
          if (this.ports.launcher.readInstalledPlist() !== null) {
            throw new Error(`LaunchAgent plist still exists at ${this.layout.launcherPlistPath}`);
          }
          // The inventory entry is removed only after all three facts hold:
          // launchd unloaded, exact pid exited, and plist absent.
          inventory.remove('core-launch-agent');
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
      for (const artifact of marketplaceRenderArtifactPaths(this.marketplaceDir())) {
        try {
          rmSync(artifact, { recursive: true, force: true });
        } catch (error) {
          failures.push({
            step: 'marketplace-render-dir',
            message: error instanceof Error ? error.message : String(error),
            recoveryAction: `remove the exact render artifact ${artifact}`,
          });
        }
      }
    }

    const claudeCodeHooks = this.ports.claudeCodeHooks;
    if (claudeCodeHooks !== undefined) {
      try {
        uninstallClaudeCodeHooks(claudeCodeHooks, inventory);
      } catch (error) {
        failures.push({
          step: 'claude-code-hooks',
          message: error instanceof Error ? error.message : String(error),
          recoveryAction: 'remove only Sapilume-owned Claude Code Hook entries and the Sapilume installation identity, then re-run `sapilume uninstall`',
        });
      }
    }

    const openCodePlugin = this.ports.openCodePlugin;
    if (openCodePlugin !== undefined) {
      try {
        uninstallOpenCodePlugin(openCodePlugin, inventory);
      } catch (error) {
        failures.push({
          step: 'opencode-plugin',
          message: error instanceof Error ? error.message : String(error),
          recoveryAction: 'remove only the Sapilume-owned OpenCode global plugin entry and installation identity, then re-run `sapilume uninstall`',
        });
      }
    }

    const hermesPlugin = this.ports.hermesPlugin;
    if (hermesPlugin !== undefined) {
      try {
        await uninstallHermesPlugin(hermesPlugin, inventory);
      } catch (error) {
        failures.push({
          step: 'hermes-plugin',
          message: error instanceof Error ? error.message : String(error),
          recoveryAction: 'disable Hermes plugin sapilume and remove only the Sapilume-owned plugin files, then re-run `sapilume uninstall`',
        });
      }
    }

    const clinePlugin = this.ports.clinePlugin;
    if (clinePlugin !== undefined) {
      try {
        uninstallClinePlugin(clinePlugin, inventory);
      } catch (error) {
        failures.push({
          step: 'cline-plugin',
          message: error instanceof Error ? error.message : String(error),
          recoveryAction: 'remove only the Sapilume-owned Cline plugin, SessionShutdown hook and installation identity, then re-run `sapilume uninstall`',
        });
      }
    }

    const openClawPlugin = this.ports.openClawPlugin;
    if (openClawPlugin !== undefined) try { await uninstallOpenClawPlugin(openClawPlugin, inventory); }
    catch (error) { failures.push({ step: 'openclaw-plugin', message: error instanceof Error ? error.message : String(error), recoveryAction: 'uninstall only the Sapilume-owned linked OpenClaw plugin, then re-run `sapilume uninstall`' }); }

    // The backup key deliberately stays: archived backup restorability depends
    // on it. The credential component removes only installation-owned accounts.
    await deleteOwnedRuntimeCredentials(
      this.layout,
      this.ports.credentials,
      [
        this.ports.pluginInstaller.agentType,
        ...(claudeCodeHooks === undefined ? [] : [claudeCodeHooks.agentType]),
        ...(openCodePlugin === undefined ? [] : [openCodePlugin.agentType]),
        ...(hermesPlugin === undefined ? [] : [hermesPlugin.agentType]),
        ...(clinePlugin === undefined ? [] : [clinePlugin.agentType]),
        ...(openClawPlugin === undefined ? [] : [openClawPlugin.agentType]),
      ],
      failures,
    );

    if (failures.length === 0) {
      try {
        rmSync(this.uninstallMarkerPath(), { force: true });
      } catch (error) {
        failures.push({
          step: 'uninstall-marker',
          message: error instanceof Error ? error.message : String(error),
          recoveryAction: `rm ${this.uninstallMarkerPath()}`,
        });
      }
    }
    if (failures.length === 0) {
      try {
        inventory.clear();
      } catch (error) {
        failures.push({
          step: 'external-change-inventory',
          message: error instanceof Error ? error.message : String(error),
          recoveryAction: `remove ${join(this.layout.dataDir, INVENTORY_FILENAME)} after verifying every external object is absent`,
        });
      }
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
