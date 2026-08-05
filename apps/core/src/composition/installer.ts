import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  CORE_LAUNCH_AGENT_LABEL,
  CORE_UNINSTALL_MARKER_FILENAME,
} from '@sapilume/contracts/runtime-descriptor';
import { AGENT_BINDING_CREDENTIAL_SERVICE } from '@sapilume/contracts/connector-contract';
import {
  agentBindingCredentialAccount,
  bootstrapCredentialAccount,
} from '@sapilume/contracts/credential-account';
import { openDatabase } from '../adapters/sqlite/database.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { config } from '../config.js';
import { verifyCoreLiveness } from '../support/core-liveness.js';
import { cleanupAndRethrow } from '../support/resource-cleanup.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import type { CoreLaunchDescriptor, CoreLauncher } from '../platform/macos-launcher.js';
import {
  CODEX_MARKETPLACE_NAME,
  CODEX_PLUGIN_ID,
} from '../gateway/local-agent-gateway/codex-plugin-identity.js';
import type { CodexPluginStatus } from '../gateway/local-agent-gateway/local-agent-gateway.js';
import { SUPPORTED_AGENT_CATALOG } from '../gateway/local-agent-gateway/catalog.js';
import {
  codexPluginTemplatesDir,
  corePackageDir,
  defaultCodexBridgeMainPath,
} from './paths.js';
import { marketplaceRenderArtifactPaths } from '../gateway/local-agent-gateway/codex-plugin-installer.js';
import { ControlCenterRuntimeFiles } from './control-center-runtime.js';
import { acquireInstallerOperationLock } from './installer-operation-lock.js';
import {
  CONTROL_CENTER_BOOTSTRAP_SERVICE,
  CONNECTOR_BOOTSTRAP_SERVICE,
} from './control-center-credential.js';

/**
 * F0-11 installer / repair / uninstall orchestration. Codex registration and
 * the current-user LaunchAgent are recorded in the external change inventory;
 * Keychain ownership is recorded separately in installation.identity.json.
 * Every step has a repair/uninstall dual.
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

export class InstallLayoutInvalid extends Error {
  readonly code = 'INSTALL_LAYOUT_INVALID';

  constructor(readonly field: string) {
    super(`Sapilume install layout requires a non-empty ${field} path`);
    this.name = 'InstallLayoutInvalid';
  }
}

function absoluteLayoutPath(value: string, field: string): string {
  if (value.trim().length === 0) {
    throw new InstallLayoutInvalid(field);
  }
  return resolve(value);
}

/** Resolves the reference macOS install layout; env overrides keep tests isolated. */
export function resolveInstallLayout(
  env: NodeJS.ProcessEnv = process.env,
  dataDirOverride?: string,
): InstallLayout {
  const homeDir = absoluteLayoutPath(env['HOME'] ?? homedir(), 'HOME');
  const dataDir = absoluteLayoutPath(
    dataDirOverride ??
    env['SAPILUME_DATA_DIR'] ??
    join(homeDir, 'Library', 'Application Support', 'Sapilume'),
    'data directory',
  );
  const codexHome = absoluteLayoutPath(
    env['CODEX_HOME'] ?? join(homeDir, '.codex'),
    'CODEX_HOME',
  );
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
const EXTERNAL_CHANGE_KINDS = new Set<ExternalChangeEntry['kind']>([
  'codex-marketplace',
  'codex-plugin',
  'core-launch-agent',
]);

function isExternalChangeEntry(value: unknown): value is ExternalChangeEntry {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const entry = value as Record<string, unknown>;
  return (
    typeof entry['kind'] === 'string' &&
    EXTERNAL_CHANGE_KINDS.has(entry['kind'] as ExternalChangeEntry['kind']) &&
    typeof entry['objectRef'] === 'string' &&
    entry['objectRef'].length > 0 &&
    typeof entry['action'] === 'string' &&
    entry['action'].length > 0 &&
    typeof entry['revertAction'] === 'string' &&
    entry['revertAction'].length > 0
  );
}

/**
 * The durable record of non-secret registration/filesystem changes outside
 * the data directory, with per-object recovery actions. Keychain accounts
 * are tracked by ControlCenterRuntimeFiles instead. Rewritten atomically before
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
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return inventory;
      }
      throw error;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<InventoryFile>;
      if (
        parsed.version === 1 &&
        Array.isArray(parsed.entries) &&
        parsed.entries.every(isExternalChangeEntry) &&
        new Set(parsed.entries.map((entry) => entry.kind)).size === parsed.entries.length
      ) {
        inventory.entries = parsed.entries;
      } else {
        throw new Error('unsupported inventory shape');
      }
    } catch {
      renameSync(
        inventory.filePath,
        `${inventory.filePath}.corrupt-${Date.now()}-${randomUUID()}`,
      );
    }
    return inventory;
  }

  list(): ExternalChangeEntry[] {
    return [...this.entries];
  }

  upsert(entry: ExternalChangeEntry): void {
    const next = [...this.entries.filter((existing) => existing.kind !== entry.kind), entry];
    this.persist(next);
    this.entries = next;
  }

  remove(kind: ExternalChangeEntry['kind']): void {
    const next = this.entries.filter((entry) => entry.kind !== kind);
    this.persist(next);
    this.entries = next;
  }

  /** Removes the inventory file itself (nothing external remains). */
  clear(): void {
    rmSync(this.filePath, { force: true });
    this.entries = [];
  }

  private persist(entries: ExternalChangeEntry[]): void {
    const temporary = `${this.filePath}.tmp-${randomUUID()}`;
    const payload: InventoryFile = {
      version: 1,
      updatedAtMs: Date.now(),
      entries,
    };
    mkdirSync(dirname(this.filePath), { recursive: true });
    try {
      writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
      renameSync(temporary, this.filePath);
    } catch (error) {
      cleanupAndRethrow(error, 'external change inventory write failed and its temporary file remained', [
        () => rmSync(temporary, { force: true }),
      ]);
    }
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
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Rotation is the owner of the bounded-log guarantee. Permission,
        // type and rename failures must remain visible instead of starting a
        // crash-looping core with silently unbounded logs.
        throw error;
      }
      // A log that has never been created needs no rotation.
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

    // Every registered, non-backup credential leaves the Keychain. Account
    // references are durable outside SQLite, so database corruption cannot
    // silently turn cleanup into a no-op. The backup key deliberately stays:
    // archived backups restorability depends on it.
    const runtimeFiles = new ControlCenterRuntimeFiles(this.layout.dataDir);
    let retainedInstallationId: string | null = null;
    let registeredAccounts: Array<{ service: string; account: string }> = [];
    try {
      retainedInstallationId = runtimeFiles.readInstallationIdentity();
      registeredAccounts = runtimeFiles.listCredentialAccounts();
    } catch (error) {
      failures.push({
        step: 'installation-identity',
        message: error instanceof Error ? error.message : String(error),
        recoveryAction: `repair ${join(this.layout.dataDir, 'installation.identity.json')} before retrying uninstall`,
      });
    }

    let databaseInstallationId: string | null = null;
    let databaseBindingAccounts: string[] = [];
    let databaseUnreadable = false;
    const dbPath = join(this.layout.dataDir, 'sapilume.db');
    if (existsSync(dbPath)) {
      try {
        const db = openDatabase(dbPath, config.sqliteBusyTimeoutMs.value);
        try {
          databaseInstallationId =
            new SqliteInstallationRepository(db).get()?.installationId ?? null;
          databaseBindingAccounts = db
            .all<{ keychain_account: string }>(
              'SELECT DISTINCT keychain_account FROM uc_local_agent_bindings',
            )
            .map((row) => row.keychain_account);
        } finally {
          db.close();
        }
      } catch (error) {
        databaseUnreadable = true;
        if (retainedInstallationId === null) {
          failures.push({
            step: 'keychain-credentials',
            message: `database is unreadable and no retained installation identity is available: ${error instanceof Error ? error.message : String(error)}`,
            recoveryAction: 'restore installation.identity.json or the database, then re-run uninstall',
          });
        }
      }
    }

    const identityMismatch =
      retainedInstallationId !== null &&
      databaseInstallationId !== null &&
      retainedInstallationId !== databaseInstallationId;
    if (identityMismatch) {
      failures.push({
        step: 'installation-identity',
        message: `identity file names ${retainedInstallationId}, database names ${databaseInstallationId}`,
        recoveryAction: 'resolve the installation identity mismatch before retrying uninstall',
      });
    }

    const credentialAccounts = new Map<string, { service: string; account: string }>();
    const addCredential = (service: string, account: string): void => {
      credentialAccounts.set(`${service}\u0000${account}`, { service, account });
    };
    // These accounts are recoverable from the requested data-directory path,
    // even if that directory and its identity/database files were manually
    // removed before uninstall.
    const scopedAccount = bootstrapCredentialAccount(this.layout.dataDir);
    const scopedBindingAccounts = new Set(
      SUPPORTED_AGENT_CATALOG.map((descriptor) =>
        agentBindingCredentialAccount(this.layout.dataDir, descriptor.agentType),
      ),
    );
    addCredential(CONTROL_CENTER_BOOTSTRAP_SERVICE, scopedAccount);
    addCredential(CONNECTOR_BOOTSTRAP_SERVICE, scopedAccount);
    for (const account of scopedBindingAccounts) {
      addCredential(AGENT_BINDING_CREDENTIAL_SERVICE, account);
    }
    for (const entry of registeredAccounts) {
      const ownedBootstrap =
        (entry.service === CONTROL_CENTER_BOOTSTRAP_SERVICE ||
          entry.service === CONNECTOR_BOOTSTRAP_SERVICE) &&
        (entry.account === scopedAccount ||
          (retainedInstallationId !== null && entry.account === retainedInstallationId));
      const ownedBinding =
        entry.service === AGENT_BINDING_CREDENTIAL_SERVICE &&
        (entry.account.startsWith('binding-') || scopedBindingAccounts.has(entry.account));
      if (ownedBootstrap || ownedBinding) {
        addCredential(entry.service, entry.account);
      } else {
        failures.push({
          step: 'installation-identity',
          message: `unrecognized credential account ${entry.service}/${entry.account}`,
          recoveryAction: 'repair the installation identity credential registry before retrying uninstall',
        });
      }
    }
    const trustedInstallationId =
      identityMismatch ? null : retainedInstallationId ?? databaseInstallationId;
    if (trustedInstallationId !== null) {
      addCredential(CONTROL_CENTER_BOOTSTRAP_SERVICE, trustedInstallationId);
      addCredential(CONNECTOR_BOOTSTRAP_SERVICE, trustedInstallationId);
    }
    if (!identityMismatch && !databaseUnreadable) {
      for (const account of databaseBindingAccounts) {
        addCredential(AGENT_BINDING_CREDENTIAL_SERVICE, account);
      }
    }

    for (const { service, account } of credentialAccounts.values()) {
      try {
        await this.ports.credentials.delete(service, account);
        runtimeFiles.forgetCredentialAccount(service, account);
      } catch (error) {
        failures.push({
          step: 'keychain-credentials',
          message: error instanceof Error ? error.message : String(error),
          recoveryAction: `security delete-generic-password -s ${service} -a ${account}`,
        });
      }
    }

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
