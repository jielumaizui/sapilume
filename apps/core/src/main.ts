#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { dirname, join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import { pendingDatabaseChildren } from './adapters/sqlite/database-integrity.js';
import { artifactMaterializationRetirements } from './composition/artifact-materialization-retirement.js';
import { type OpenedControlCenter, openControlCenter } from './composition/control-center-launcher.js';
import { coreRuntimePlatformPolicyFor } from './composition/core-runtime-platform-policy.js';
import { formatDoctorReport, runDoctor } from './composition/doctor.js';
import { type InstallLayout, stableCoreServiceDescriptor } from './composition/install-layout.js';
import { pendingBaselineMaterializationRetirements } from './composition/installation-lifecycle-baseline-preparation.js';
import type { ActivePair, InstallationLifecyclePayload } from './composition/installation-lifecycle-contract.js';
import { InstallationLifecycleInProgress, type InstallationLifecycleLockBaton } from './composition/installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './composition/installation-lifecycle-store.js';
import { executeInstallationReset, planInstallationReset } from './composition/installation-reset.js';
import type { InstallationResetOwners } from './composition/installation-reset-contract.js';
import { attestStableCoreActivation } from './composition/lifecycle-activation.js';
import { lifecycleMutationSettlement } from './composition/lifecycle-external-effects.js';
import { type OfflineRestoreResult, restoreOfflineBackup } from './composition/offline-restore.js';
import { createProductionLifecycleExternalEffectRegistries, ProductionInstallationLifecycle } from './composition/production-installation-lifecycle.js';
import { type RunningCore, type StartCoreOptions, startCore } from './composition/root.js';
import { acknowledgeStableRollbackBootstrap } from './composition/stable-core-bootstrap.js';
import { readStableLauncherStoreFile } from './composition/stable-launcher-files.js';
import { createDefaultPlatformAdapter } from './platform/default-platform.js';
import { type InstallLifecyclePlatformAdapter, isInstallLifecyclePlatformAdapter, type PlatformAdapter } from './platform/platform-adapter.js';
import { canonicalJsonScj1 } from './support/canonical-json.js';

export { openControlCenter } from './composition/control-center-launcher.js';

export interface StableCoreLaunchInput {
  readonly pair: ActivePair;
  readonly applicationBarrier: InstallationLifecyclePayload['launcherControl']['applicationBarrier'];
  readonly operationToken: string | null;
  readonly launchAttemptToken: string | null;
}

/** Stable-launcher-only production bootstrap. The launcher retains the baton until this promise settles. */
export async function startStableCore(input: StableCoreLaunchInput, baton: InstallationLifecycleLockBaton): Promise<void> {
  if (!baton.isHeld()) throw new Error('INSTALLATION_LIFECYCLE_BATON_NOT_HELD');
  const controlRoot = baton.dataDir;
  const installationRoot = dirname(controlRoot);
  const storePath = join(controlRoot, 'installation-lifecycle.json');
  const stableStore = readStableLauncherStoreFile(storePath);
  if (stableStore.launcherControl.installationState.mode !== 'ACTIVE') {
    throw new Error('INSTALLATION_LIFECYCLE_ACTIVE_PAIR_ABSENT');
  }
  const invalid = (detail: string): Error => new Error(detail);
  const control = stableStore.launcherControl;
  const activePair = control.installationState.activePair;
  if (activePair === null) throw new Error('INSTALLATION_LIFECYCLE_ACTIVE_PAIR_ABSENT');
  if (
    canonicalJsonScj1(activePair, invalid) !== canonicalJsonScj1(input.pair, invalid) ||
    canonicalJsonScj1(control.applicationBarrier, invalid) !== canonicalJsonScj1(input.applicationBarrier, invalid) ||
    (control.operationControl?.operationId ?? null) !== input.operationToken ||
    (control.launcherView?.launchAttempt?.attemptId ?? null) !== input.launchAttemptToken
  ) {
    throw new Error('STABLE_CORE_LAUNCH_CONTEXT_STALE');
  }
  const platform = createDefaultPlatformAdapter();
  if (!isInstallLifecyclePlatformAdapter(platform)) throw new Error('INSTALL_LIFECYCLE_PLATFORM_UNAVAILABLE');
  const layout = platform.resolveInstallLayout(process.env, installationRoot);
  if (layout.installationRoot !== installationRoot || layout.controlRoot !== controlRoot || layout.lifecycleStorePath !== storePath)
    throw new Error('INSTALL_LIFECYCLE_LAYOUT_MISMATCH');
  coreRuntimePlatformPolicyFor(platform.kind).attestInitialInstallLogs({ layout, control, pair: input.pair, operationToken: input.operationToken });
  const service = platform.createCoreLauncher(layout);
  const serviceDescriptor = stableCoreServiceDescriptor(layout);
  const rollbackAttempt = control.launcherView?.launchAttempt?.phase === 'ROLLBACK_PREVIOUS';
  let baselineAttested = false;
  const core = await startCore({
    platform,
    managedInstallLayout: platform.kind === 'windows' ? layout : undefined,
    lifecycle: {
      installationRoot,
      controlRoot,
      storePath,
      installationId: control.installationId,
      controlCenterPort: control.controlCenterPort,
      pair: activePair,
      baton,
      activate: async ({ uiRoot }) => {
        if (rollbackAttempt) {
          if (input.launchAttemptToken === null) throw new Error('STABLE_CORE_ROLLBACK_ATTEMPT_TOKEN_ABSENT');
          await acknowledgeStableRollbackBootstrap({
            storePath,
            baton,
            pair: activePair,
            launchAttemptToken: input.launchAttemptToken,
            uiRoot,
            nowMs: Date.now(),
            service,
            serviceDescriptor,
          });
          return true;
        }
        const ready = await attestStableCoreActivation({
          storePath,
          generationsRoot: layout.generationsRoot,
          backupRoot: layout.managedBackupRoot,
          baton,
          pair: activePair,
          launchAttemptToken: input.launchAttemptToken,
          uiRoot,
          nowMs: Date.now(),
          service,
          serviceDescriptor,
        });
        baselineAttested = !ready && new InstallationLifecycleStore(storePath).read()?.coordinatorPayload.currentOperation?.kind === 'BASELINE_ADOPT';
        return ready;
      },
      queueServiceRestart:
        platform.kind === 'windows'
          ? () => {
              const queue = (service as typeof service & { queueRestartAfterCurrentExit?: (pid: number) => void }).queueRestartAfterCurrentExit;
              if (typeof queue !== 'function') throw new Error('WINDOWS_CORE_SERVICE_RESTART_OWNER_INVALID');
              queue.call(service, process.pid);
            }
          : undefined,
    },
    autoOpen: false,
  });
  if (baselineAttested) {
    await core.close();
    return;
  }
  process.stdout.write(`Sapilume Control Center: ${core.url}\n`);
  await coreRuntimePlatformPolicyFor(platform.kind).waitForShutdown(core);
}

export interface CliFlags {
  dataDir?: string | undefined;
  port?: number | undefined;
  noOpen: boolean;
  backupPath?: string | undefined;
  resetMode?: 'plan' | 'execute' | undefined;
  upgradeMode?: 'plan' | undefined;
  packagePath?: string | undefined;
  planDigest?: string | undefined;
  deleteData?: true | undefined;
  deleteMode?: 'plan' | 'execute' | undefined;
  diagnosticsJson?: true | undefined;
  diagnosticsDeep?: true | undefined;
}

export interface CliInvocation {
  command: 'serve' | 'open' | 'doctor' | 'restore' | 'install' | 'repair' | 'uninstall' | 'reset' | 'upgrade';
  flags: CliFlags;
}

function requiredValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.length === 0 || value.startsWith('-')) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function parseFlags(args: string[], command: CliInvocation['command']): CliFlags {
  const flags: CliFlags = { noOpen: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--data-dir') {
      if (command === 'reset') throw new Error('reset does not accept --data-dir');
      flags.dataDir = requiredValue(args, index, '--data-dir');
      index += 1;
    } else if (arg === '--port') {
      if (command !== 'serve') {
        throw new Error('--port is only valid with serve');
      }
      const rawValue = requiredValue(args, index, '--port');
      const value = Number(rawValue);
      if (!Number.isInteger(value) || value <= 0 || value > 65535) {
        throw new Error(`invalid --port value: ${rawValue}`);
      }
      flags.port = value;
      index += 1;
    } else if (arg === '--no-open') {
      if (command !== 'serve') {
        throw new Error('--no-open is only valid with serve');
      }
      flags.noOpen = true;
    } else if (arg === '--backup') {
      if (command !== 'restore') {
        throw new Error('--backup is only valid with restore');
      }
      flags.backupPath = requiredValue(args, index, '--backup');
      index += 1;
    } else if (arg === '--package') {
      if (command !== 'upgrade' || flags.packagePath !== undefined) throw new Error('--package is only valid once with upgrade');
      flags.packagePath = requiredValue(args, index, '--package');
      index += 1;
    } else if (arg === '--plan' || arg === '--execute') {
      if (command === 'upgrade') {
        if (arg !== '--plan') throw new Error('upgrade execution is unavailable: formal package trust and launcher transition are not established');
        if (flags.upgradeMode !== undefined) throw new Error('--plan is only valid once with upgrade');
        flags.upgradeMode = 'plan';
      } else if (command === 'reset') {
        if (flags.resetMode !== undefined) throw new Error(`${arg} is only valid once with reset`);
        flags.resetMode = arg === '--plan' ? 'plan' : 'execute';
      } else if (command === 'uninstall') {
        if (flags.deleteMode !== undefined) throw new Error(`${arg} is only valid once with uninstall --delete-data`);
        flags.deleteMode = arg === '--plan' ? 'plan' : 'execute';
      } else {
        throw new Error(`${arg} is only valid with reset or uninstall --delete-data`);
      }
    } else if (arg === '--plan-digest') {
      if (command !== 'reset' && command !== 'uninstall') {
        throw new Error('--plan-digest is only valid with reset or uninstall --delete-data');
      }
      flags.planDigest = requiredValue(args, index, '--plan-digest');
      index += 1;
    } else if (arg === '--delete-data') {
      if (command !== 'uninstall' || flags.deleteData === true) {
        throw new Error('--delete-data is only valid once with uninstall');
      }
      flags.deleteData = true;
    } else if (arg === '--json' || arg === '--deep') {
      if (command !== 'doctor') throw new Error(`${arg} is only valid with doctor`);
      if (arg === '--json') {
        if (flags.diagnosticsJson === true) throw new Error('--json is only valid once with doctor');
        flags.diagnosticsJson = true;
      } else {
        if (flags.diagnosticsDeep === true) throw new Error('--deep is only valid once with doctor');
        flags.diagnosticsDeep = true;
      }
    } else {
      throw new Error(`unknown argument: ${arg ?? ''}`);
    }
  }
  if (command === 'restore' && flags.backupPath === undefined) {
    throw new Error('restore requires --backup FILE');
  }
  if (command === 'upgrade' && flags.upgradeMode !== 'plan') throw new Error('upgrade requires --plan; execution is unavailable');
  if (command === 'reset') {
    if (flags.resetMode === undefined) {
      throw new Error('reset requires exactly one of --plan/--execute');
    }
    if (flags.resetMode === 'execute' && flags.planDigest === undefined) {
      throw new Error('reset --execute requires --plan-digest');
    }
    if (flags.resetMode === 'execute' && !/^sha256:[0-9a-f]{64}$/u.test(flags.planDigest ?? '')) {
      throw new Error('reset --execute requires one canonical sha256:<64 lowercase hex> plan digest');
    }
    if (flags.resetMode === 'plan' && flags.planDigest !== undefined) {
      throw new Error('--plan-digest is not valid with --plan');
    }
  }
  if (command === 'uninstall') {
    if (flags.deleteData === true && flags.deleteMode === undefined) {
      throw new Error('uninstall --delete-data requires exactly one of --plan/--execute');
    }
    if (flags.deleteData !== true && (flags.deleteMode !== undefined || flags.planDigest !== undefined)) {
      throw new Error('--plan, --execute and --plan-digest require uninstall --delete-data');
    }
    if (flags.deleteMode === 'execute' && flags.planDigest === undefined) {
      throw new Error('uninstall --delete-data --execute requires --plan-digest');
    }
    if (flags.deleteMode === 'plan' && flags.planDigest !== undefined) {
      throw new Error('--plan-digest is not valid with uninstall --delete-data --plan');
    }
  }
  return flags;
}

export function parseCliArguments(args: string[]): CliInvocation {
  const first = args[0];
  const commands = ['open', 'doctor', 'restore', 'install', 'repair', 'uninstall', 'reset', 'upgrade'] as const;
  let command: CliInvocation['command'];
  let flagArgs: string[];
  if (first === 'dev' && args[1] === 'serve') {
    command = 'serve';
    flagArgs = args.slice(2);
  } else if (first === undefined || first.startsWith('-')) {
    command = 'open';
    flagArgs = args;
  } else if ((commands as readonly string[]).includes(first)) {
    command = first as CliInvocation['command'];
    flagArgs = args.slice(1);
  } else {
    throw new Error(`unknown command: ${first}`);
  }
  return { command, flags: parseFlags(flagArgs, command) };
}

export function toStartCoreOptions(flags: CliFlags): StartCoreOptions {
  const options: StartCoreOptions = {};
  if (flags.dataDir !== undefined) {
    options.dataDir = flags.dataDir;
  }
  if (flags.port !== undefined) {
    options.port = flags.port;
  }
  if (flags.noOpen) {
    options.autoOpen = false;
  }
  return options;
}

function usage(): string {
  return [
    'Usage:',
    '  sapilume dev serve [--data-dir DIR] [--port N] [--no-open]',
    '  sapilume open   [--data-dir DIR]',
    '  sapilume doctor [--data-dir DIR] [--json] [--deep]',
    '  sapilume restore --backup FILE [--data-dir DIR]',
    '  sapilume install [--data-dir DIR]    (supported host platform)',
    '  sapilume repair [--data-dir DIR]     (supported host platform)',
    '  sapilume upgrade --plan [--package FILE] [--data-dir DIR]  (read-only package and migration preview)',
    '  sapilume uninstall [--data-dir DIR]  (supported host platform)',
    '  sapilume uninstall --delete-data --plan [--data-dir DIR]',
    '  sapilume uninstall --delete-data --execute --plan-digest SHA256 [--data-dir DIR]',
    '  sapilume reset --plan',
    '  sapilume reset --execute --plan-digest SHA256',
  ].join('\n');
}

export function executeServeCommand(flags: CliFlags, platform: PlatformAdapter): Promise<RunningCore> {
  return startCore({ ...toStartCoreOptions(flags), platform });
}

async function commandServe(flags: CliFlags): Promise<void> {
  const core = await executeServeCommand(flags, createDefaultPlatformAdapter());
  console.log(`Sapilume Control Center: ${core.url}`);
  const shutdown = createCoreShutdownHandler(core);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

/**
 * One signal starts one shutdown. Cleanup rejection is consumed, reported and
 * converted to a non-zero exit instead of becoming an unhandled promise.
 */
export function createCoreShutdownHandler(
  core: Pick<RunningCore, 'close'>,
  ports: {
    exit(code: number): void;
    reportError(message: string): void;
  } = {
    exit: (code) => process.exit(code),
    reportError: (message) => console.error(message),
  },
): () => void {
  let shutdownStarted = false;
  return () => {
    if (shutdownStarted) {
      return;
    }
    shutdownStarted = true;
    void core.close().then(
      () => ports.exit(0),
      (error: unknown) => {
        ports.reportError(`Sapilume core shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
        const readers = pendingDatabaseChildren(error);
        if (readers.length > 0) {
          void Promise.all(readers.map((reader) => reader.settlement))
            .then(() => core.close())
            .then(
              () => ports.exit(1),
              (retryError: unknown) => {
                ports.reportError(
                  `Sapilume core retirement after reader close failed: ${retryError instanceof Error ? retryError.message : String(retryError)}`,
                );
                ports.exit(1);
              },
            );
          return;
        }
        ports.exit(1);
      },
    );
  };
}

export function executeOpenCommand(flags: CliFlags, platform: PlatformAdapter): Promise<OpenedControlCenter> {
  const lifecyclePlatform = requireInstallLifecyclePlatform(platform);
  const layout = lifecyclePlatform.resolveInstallLayout(process.env, flags.dataDir);
  return openControlCenter({ runtimeRoot: join(layout.controlRoot, 'runtime') }, platform);
}

async function commandOpen(flags: CliFlags): Promise<void> {
  try {
    const opened = await executeOpenCommand(flags, createDefaultPlatformAdapter());
    console.log(`Opened ${opened.canonicalUrl}`);
  } catch (error) {
    // Opening needs a running core; when it fails, give the offline
    // diagnostics immediately instead of a bare error line.
    console.error(error instanceof Error ? error.message : String(error));
    console.log(await executeDoctorCommand(flags, createDefaultPlatformAdapter()));
    process.exit(1);
  }
}

export async function executeDoctorCommand(flags: CliFlags, platform: PlatformAdapter): Promise<string> {
  const dataDir = flags.dataDir ?? process.env['SAPILUME_DATA_DIR'] ?? platform.defaultDataDir();
  const lifecycle = isInstallLifecyclePlatformAdapter(platform)
    ? (() => {
        const layout = platform.resolveInstallLayout(process.env, flags.dataDir);
        const launcher = platform.createCoreLauncher(layout);
        return {
          storePath: layout.lifecycleStorePath,
          runtimeDescriptorPath: layout.runtimeDescriptorPath,
          service: {
            expectedDefinition: launcher.renderDefinition(stableCoreServiceDescriptor(layout)),
            readInstalledDefinition: () => launcher.readInstalledDefinition(),
            isLoaded: () => launcher.isLoaded(),
            loadedPid: () => launcher.loadedPid(),
          },
        };
      })()
    : undefined;
  const report = await runDoctor(dataDir, { deep: flags.diagnosticsDeep, lifecycle });
  return flags.diagnosticsJson === true
    ? canonicalJsonScj1(report, (detail) => new Error(`OFFLINE_DIAGNOSTIC_REPORT_INVALID: ${detail}`))
    : formatDoctorReport(report);
}

async function commandDoctor(flags: CliFlags): Promise<void> {
  console.log(await executeDoctorCommand(flags, createDefaultPlatformAdapter()));
}

export async function executeRestoreCommand(flags: CliFlags, platform: PlatformAdapter): Promise<OfflineRestoreResult> {
  if (flags.backupPath === undefined) {
    throw new Error('restore requires --backup FILE');
  }
  const lifecyclePlatform = requireInstallLifecyclePlatform(platform);
  const cancellation = new AbortController();
  const cancel = (): void => cancellation.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  let failure: unknown;
  try {
    return await restoreOfflineBackup({
      layout: lifecyclePlatform.resolveInstallLayout(process.env, flags.dataDir),
      backupPath: flags.backupPath,
      platform: lifecyclePlatform,
      signal: cancellation.signal,
    });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const removeSignals = (): void => {
      process.off('SIGINT', cancel);
      process.off('SIGTERM', cancel);
    };
    const readers = pendingDatabaseChildren(failure);
    if (readers.length === 0) removeSignals();
    else void Promise.all(readers.map((reader) => reader.settlement)).then(removeSignals);
  }
}

/**
 * Reject before resolving any layout or constructing the lifecycle owner so an
 * unsupported host cannot mutate an Agent configuration and then fail in a
 * platform-specific startup command.
 */
export function requireInstallLifecyclePlatform(platform: PlatformAdapter): InstallLifecyclePlatformAdapter {
  if (!isInstallLifecyclePlatformAdapter(platform)) {
    throw new Error(
      [
        'SAPILUME_INSTALL_LIFECYCLE_UNSUPPORTED_PLATFORM:',
        `install, repair, and uninstall are unavailable on ${platform.kind}; no Agent configuration was changed.`,
      ].join(' '),
    );
  }
  return platform;
}

/** Builds the production installation lifecycle owner for the resolved layout. */
function buildInstallationLifecycle(layout: InstallLayout, platform: InstallLifecyclePlatformAdapter): ProductionInstallationLifecycle {
  return new ProductionInstallationLifecycle(layout, platform);
}

export function executeInstallCommand(flags: CliFlags, platform: PlatformAdapter): Promise<void> {
  const lifecyclePlatform = requireInstallLifecyclePlatform(platform);
  return buildInstallationLifecycle(lifecyclePlatform.resolveInstallLayout(process.env, flags.dataDir), lifecyclePlatform).install();
}

export function executeRepairCommand(flags: CliFlags, platform: PlatformAdapter): Promise<void> {
  const lifecyclePlatform = requireInstallLifecyclePlatform(platform);
  return buildInstallationLifecycle(lifecyclePlatform.resolveInstallLayout(process.env, flags.dataDir), lifecyclePlatform).repair();
}

export function planUpgradeCommand(flags: CliFlags, platform: PlatformAdapter) {
  const lifecyclePlatform = requireInstallLifecyclePlatform(platform);
  return buildInstallationLifecycle(lifecyclePlatform.resolveInstallLayout(process.env, flags.dataDir), lifecyclePlatform).planUpgrade(flags.packagePath);
}

export function executeUninstallCommand(flags: CliFlags, platform: PlatformAdapter): Promise<void> {
  const lifecyclePlatform = requireInstallLifecyclePlatform(platform);
  return buildInstallationLifecycle(lifecyclePlatform.resolveInstallLayout(process.env, flags.dataDir), lifecyclePlatform).uninstall();
}

export function planDeleteDataCommand(flags: CliFlags, platform: PlatformAdapter) {
  const lifecyclePlatform = requireInstallLifecyclePlatform(platform);
  return buildInstallationLifecycle(lifecyclePlatform.resolveInstallLayout(process.env, flags.dataDir), lifecyclePlatform).planDeleteData();
}

export function executeDeleteDataCommand(flags: CliFlags, platform: PlatformAdapter): void {
  const lifecyclePlatform = requireInstallLifecyclePlatform(platform);
  if (flags.planDigest === undefined) throw new Error('delete-data authorization digest is absent');
  buildInstallationLifecycle(lifecyclePlatform.resolveInstallLayout(process.env, flags.dataDir), lifecyclePlatform).deleteData(flags.planDigest);
}

async function commandRestore(flags: CliFlags): Promise<void> {
  try {
    const result = await executeRestoreCommand(flags, createDefaultPlatformAdapter());
    const when = new Date(result.backup.createdAtMs).toISOString();
    const inventory = result.backup.inventory;
    console.log(
      `Restored global backup from ${when} (sources: ${inventory.sources}, revisions: ${inventory.sourceRevisions}, cognitions: ${inventory.cognitions}).`,
    );
    if (!result.mergedCurrentState) {
      console.log('The previous database was unreadable or absent: restored permissions stay off (default deny).');
    }
    if (result.cleanupPending) {
      console.log('Restore completed. Previous database cleanup is pending and will be retried when Sapilume next starts.');
    }
  } catch (error) {
    if (error instanceof InstallationLifecycleInProgress) {
      console.error('Sapilume core is running. Restore from the Control Center (Data & privacy → Backup & restore), or stop the core first.');
      process.exit(1);
    }
    throw error;
  }
}

async function main(): Promise<void> {
  const { command, flags } = parseCliArguments(process.argv.slice(2));
  if (command === 'serve') {
    await commandServe(flags);
  } else if (command === 'open') {
    await commandOpen(flags);
  } else if (command === 'doctor') {
    await commandDoctor(flags);
  } else if (command === 'restore') {
    await commandRestore(flags);
  } else if (command === 'reset') {
    await commandInstallationReset(flags);
  } else if (command === 'upgrade') {
    console.log(JSON.stringify(planUpgradeCommand(flags, createDefaultPlatformAdapter()), null, 2));
    process.exitCode = 2;
  } else if (command === 'install' || command === 'repair' || command === 'uninstall') {
    await commandInstallLifecycle(command, flags);
  } else {
    console.error(usage());
    process.exit(1);
  }
}

function buildInstallationResetOwners(platform: PlatformAdapter): InstallationResetOwners {
  const lifecyclePlatform = requireInstallLifecyclePlatform(platform);
  const defaultDataDir = lifecyclePlatform.defaultDataDir();
  const layout = lifecyclePlatform.resolveInstallLayout(process.env, defaultDataDir);
  const effects = createProductionLifecycleExternalEffectRegistries(layout);
  return {
    layout,
    defaultDataDir,
    launcher: lifecyclePlatform.createCoreLauncher(layout),
    credentials: lifecyclePlatform.installationCredentials(layout),
    legacyExternalEffects: effects.legacy,
    managedExternalEffects: effects.managed,
  };
}

export function planInstallationResetCommand(platform: PlatformAdapter) {
  return planInstallationReset(buildInstallationResetOwners(platform));
}

export function executeInstallationResetCommand(planDigest: string, platform: PlatformAdapter) {
  return executeInstallationReset({ ...buildInstallationResetOwners(platform), planDigest });
}

async function commandInstallationReset(flags: CliFlags): Promise<void> {
  if (flags.resetMode === undefined) throw new Error('reset flags were not validated');
  const platform = createDefaultPlatformAdapter();
  if (flags.resetMode === 'plan') {
    console.log(JSON.stringify(await planInstallationResetCommand(platform), null, 2));
    return;
  }
  if (flags.planDigest === undefined) throw new Error('reset authorization digest is absent');
  console.log(JSON.stringify(await executeInstallationResetCommand(flags.planDigest, platform), null, 2));
}

async function commandInstallLifecycle(command: 'install' | 'repair' | 'uninstall', flags: CliFlags): Promise<void> {
  const platform = requireInstallLifecyclePlatform(createDefaultPlatformAdapter());
  const layout = platform.resolveInstallLayout(process.env, flags.dataDir);
  if (command === 'uninstall' && flags.deleteData === true && flags.deleteMode === 'plan') {
    console.log(JSON.stringify(planDeleteDataCommand(flags, platform), null, 2));
    return;
  }
  console.log(formatInstallLifecycleTargets(command, layout, platform));
  if (command === 'install') {
    await executeInstallCommand(flags, platform);
    console.log(
      'Sapilume installation lifecycle completed: native Agent adapters are configured and the stable Core service is loaded. ' +
        'The Control Center opens once automatically on the first core start; binding trust completes in each Agent itself.',
    );
  } else if (command === 'repair') {
    await executeRepairCommand(flags, platform);
    console.log('Sapilume lifecycle repair complete: the active pair, Agent effects, credentials, assets, and native Core service were verified or restored.');
  } else {
    if (flags.deleteData === true) {
      executeDeleteDataCommand(flags, platform);
      console.log('Sapilume retained data was deleted under the exact authorized plan; lifecycle control remains for a fresh reinstall.');
    } else {
      await executeUninstallCommand(flags, platform);
      console.log('Sapilume uninstalled with data retained: the native Core service, lifecycle credentials, assets, and Agent effects were removed.');
    }
  }
}

/** Exact mutation boundary printed before install, repair or uninstall starts. */
export function formatInstallLifecycleTargets(
  command: 'install' | 'repair' | 'uninstall',
  layout: InstallLayout,
  platform: InstallLifecyclePlatformAdapter,
): string {
  const coreDiagnostics =
    platform.kind === 'windows'
      ? `- Task Scheduler diagnostics: ${layout.coreServiceDefinitionPath} (Last Run Result and History; P2-06B does not redirect stdout/stderr to files)`
      : `- Core service logs: ${layout.stdoutPath} · ${layout.stderrPath}`;
  return [
    `Planned ${command} targets (reported before mutation):`,
    `- Installation root: ${layout.installationRoot}`,
    `- Lifecycle control: ${layout.lifecycleStorePath} · ${layout.controlRoot}`,
    `- Executable/data generations: ${layout.generationsRoot}`,
    `- Managed backups/exports: ${layout.managedOutputRoot} (retained uninstall keeps the active data generation)`,
    coreDiagnostics,
    `- Codex profile: ${layout.codexHome}`,
    `- Claude Code profile: ${layout.claudeCodeHome}`,
    `- OpenCode profile: ${layout.openCodeConfigDir}`,
    `- Hermes profile: ${layout.hermesHome}`,
    `- Cline profile: ${layout.clineHome}`,
    `- OpenClaw state/config: ${layout.openClawStateDir} · ${layout.openClawConfigPath}`,
    `- WorkBuddy profile: ${(platform.kind === 'windows' ? win32.join : join)(layout.homeDir, '.workbuddy')}`,
    `- Native Core service: ${layout.coreServiceId} -> ${layout.coreServiceDefinitionPath}`,
    `- ${platform.credentialStoreLabel}: exactly the lifecycle store credentialRefs; uninstall deletes them before retaining data`,
  ].join('\n');
}

/** Detect direct script invocation while keeping module imports side-effect free. */
export function isInvokedAsScript(metaUrl: string, argv1: string | undefined): boolean {
  if (!argv1) {
    return false;
  }
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

export function handleCliFailure(error: unknown): void {
  console.error(error instanceof Error ? error.message : error);
  const readers = pendingDatabaseChildren(error);
  const baseline = pendingBaselineMaterializationRetirements(error);
  const artifacts = artifactMaterializationRetirements(error);
  const mutation = lifecycleMutationSettlement(error);
  const inspectionIncomplete = baseline.inspectionIncomplete || artifacts.inspectionIncomplete;
  const retirements = [
    ...readers.map((reader) => reader.settlement),
    ...baseline.retirements.map((item) => item.retirement),
    ...artifacts.retirements.map((item) => item.retirement),
  ];
  const ownerLifetime = mutation === null ? null : new MessageChannel();
  ownerLifetime?.port1.ref();
  if (mutation !== null) {
    console.error('Waiting for the native operation to settle. Do not start another installation command.');
    retirements.push(
      mutation.catch((cause: unknown) => {
        console.error('Native operation retirement could not be confirmed. Preserve the recovery files and do not force cleanup.');
        throw cause;
      }),
    );
  }
  if (retirements.length === 0 && !inspectionIncomplete) {
    process.exit(1);
    return;
  }
  // Preserve the original lock owner while its reader or native mutation is
  // awaiting retirement. Normal repeated signals cannot bypass settlement.
  const retainOwner = (): void => undefined;
  process.on('SIGINT', retainOwner);
  process.on('SIGTERM', retainOwner);
  process.exitCode = 1;
  if (baseline.inspectionIncomplete) console.error('BASELINE_RETIREMENT_ERROR_INSPECTION_INCOMPLETE');
  if (artifacts.inspectionIncomplete) console.error('ARTIFACT_RETIREMENT_ERROR_INSPECTION_INCOMPLETE');
  void Promise.allSettled(retirements).then((outcomes) => {
    ownerLifetime?.port1.close();
    ownerLifetime?.port2.close();
    for (const outcome of outcomes) if (outcome.status === 'rejected') console.error(outcome.reason);
    if (!inspectionIncomplete) {
      process.off('SIGINT', retainOwner);
      process.off('SIGTERM', retainOwner);
    }
  });
}

if (isInvokedAsScript(import.meta.url, process.argv[1])) {
  main().catch(handleCliFailure);
}
