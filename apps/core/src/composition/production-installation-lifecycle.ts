import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CodexAppServerClient } from '../adapters/codex/codex-app-server-client.js';
import { ProcessCodexCliRunner } from '../adapters/codex/codex-cli-process.js';
import type { CodexMarketplaceConfiguration } from '../adapters/codex/codex-marketplace-configuration.js';
import { createCodexPlatformPolicy } from '../adapters/codex/codex-platform-policy.js';
import { ProcessHermesCliRunner } from '../adapters/hermes/hermes-cli.js';
import { config } from '../config.js';
import type { CoreLauncher, InstallLifecyclePlatformAdapter } from '../platform/platform-adapter.js';
import { controlCenterCandidatePorts, selectAvailableControlCenterPort } from './control-center-port-selection.js';
import { DevelopmentFreshInstallMaterializer } from './development-fresh-install-materializer.js';
import type { InstallLayout } from './install-layout.js';
import { InstallationLifecycleCoordinator } from './installation-lifecycle-coordinator.js';
import type { LifecycleDeleteDataPlan } from './installation-lifecycle-delete-data.js';
import { InstallationLifecycleDeleteData } from './installation-lifecycle-delete-data.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { previewInstallationUpgrade } from './installation-upgrade-preview.js';
import { isSupportedNodeVersion } from './node-runtime-policy.js';
import { corePackageDir, defaultMigrationsDir } from './paths.js';
import { createProductionLifecycleExternalEffects } from './production-lifecycle-external-effects.js';

const invalid = (detail: string): Error => new Error(`PRODUCTION_INSTALLATION_LIFECYCLE_INVALID: ${detail}`);

function directDirectory(path: string): boolean {
  try {
    const value = lstatSync(path);
    return value.isDirectory() && !value.isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function directFile(path: string): boolean {
  try {
    const value = lstatSync(path);
    return value.isFile() && !value.isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function materializerSource(layout: InstallLayout): ConstructorParameters<typeof DevelopmentFreshInstallMaterializer>[1] {
  const store = new InstallationLifecycleStore(layout.lifecycleStorePath).read();
  const developmentExecutable = join(corePackageDir, 'dist', 'development-executable');
  const developmentRuntime = join(corePackageDir, 'dist', 'stable-runtime');
  const developmentLauncher = join(corePackageDir, 'dist', 'stable-launcher.cjs');
  const development =
    directDirectory(developmentExecutable) &&
    directDirectory(developmentRuntime) &&
    directFile(developmentLauncher) &&
    directFile(join(developmentRuntime, 'node-version'));
  const packaged =
    directFile(join(corePackageDir, 'core', 'main.mjs')) &&
    store !== null &&
    directDirectory(layout.stableRuntimeRoot) &&
    directFile(layout.stableLauncherPath);
  if (development === packaged) throw invalid('exactly one development or installed materializer source must exist');
  const nodeVersion = store !== null ? store.launcherControl.stableRuntime.nodeVersion : readFileSync(join(developmentRuntime, 'node-version'), 'utf8').trim();
  if (!isSupportedNodeVersion(nodeVersion)) throw invalid('materializer Node version is not a supported stable release');
  return {
    executableRoot: packaged ? corePackageDir : developmentExecutable,
    runtimeRoot: store !== null ? layout.stableRuntimeRoot : developmentRuntime,
    stableLauncherPath: packaged ? layout.stableLauncherPath : developmentLauncher,
    nodeVersion,
    platform: process.platform === 'win32' ? 'win32' : 'darwin',
    arch:
      process.arch === 'x64'
        ? 'x64'
        : process.arch === 'arm64'
          ? 'arm64'
          : (() => {
              throw invalid('host architecture is unsupported');
            })(),
    migrationsDir: defaultMigrationsDir,
  };
}

/** Builds the one managed/legacy registry pair shared by lifecycle and whole-installation reset. */
export function createProductionLifecycleExternalEffectRegistries(layout: InstallLayout): {
  readonly managed: ReturnType<typeof createProductionLifecycleExternalEffects>;
  readonly legacy: ReturnType<typeof createProductionLifecycleExternalEffects>;
} {
  const cliTimeoutMs = config.codexCliMutationTimeoutMs.value;
  const codexPlatformPolicy = createCodexPlatformPolicy();
  const shared = {
    layout,
    codexRunner: new ProcessCodexCliRunner(cliTimeoutMs),
    codexMarketplaceConfigurationRestorer: async (codexHome: string, value: CodexMarketplaceConfiguration): Promise<void> => {
      const deadlineAtMs = Date.now() + cliTimeoutMs;
      const client = new CodexAppServerClient({ codexHome, processLifecycle: codexPlatformPolicy.processLifecycle });
      await client.restoreMarketplaceConfiguration({ value, deadlineAtMs, signal: AbortSignal.timeout(cliTimeoutMs) });
    },
    codexPluginConfigurationRestorer: async (codexHome: string, value: { readonly enabled?: boolean } | null): Promise<void> => {
      const deadlineAtMs = Date.now() + cliTimeoutMs;
      const client = new CodexAppServerClient({ codexHome, processLifecycle: codexPlatformPolicy.processLifecycle });
      await client.restorePluginConfiguration({ value, deadlineAtMs, signal: AbortSignal.timeout(cliTimeoutMs) });
    },
    hermesRunner: new ProcessHermesCliRunner(),
    cliTimeoutMs,
  };
  return Object.freeze({
    managed: createProductionLifecycleExternalEffects(shared),
    legacy: createProductionLifecycleExternalEffects({ ...shared, surface: 'legacy' }),
  });
}

/** The sole production command surface for E's lifecycle owner. */
export class ProductionInstallationLifecycle {
  private readonly store: InstallationLifecycleStore;
  private readonly launcher: CoreLauncher;

  constructor(
    private readonly layout: InstallLayout,
    platform: InstallLifecyclePlatformAdapter,
  ) {
    this.store = new InstallationLifecycleStore(layout.lifecycleStorePath);
    this.launcher = platform.createCoreLauncher(layout);
    this.platform = platform;
  }

  private readonly platform: InstallLifecyclePlatformAdapter;

  planUpgrade(packagePath?: string) {
    return previewInstallationUpgrade(this.layout, defaultMigrationsDir, packagePath);
  }

  private coordinator(): InstallationLifecycleCoordinator {
    const effects = createProductionLifecycleExternalEffectRegistries(this.layout);
    return new InstallationLifecycleCoordinator(this.layout, {
      launcher: this.launcher,
      credentials: this.platform.installationCredentials(this.layout),
      materializer: new DevelopmentFreshInstallMaterializer(this.layout, materializerSource(this.layout)),
      externalEffects: effects.managed,
      legacyExternalEffects: effects.legacy,
      migrationsDir: defaultMigrationsDir,
      controlCenterPort: this.store.read()?.launcherControl.controlCenterPort ?? config.controlCenterDefaultPort.value,
      terminalTimeoutMs: config.lifecycleNativeTransitionTimeoutMs.value,
      terminalPollIntervalMs: config.lifecyclePollIntervalMs.value,
    });
  }

  private assertInstalled(): void {
    const current = this.store.read();
    if (
      current === null ||
      current.coordinatorPayload.currentOperation !== null ||
      current.launcherControl.installationState.mode !== 'ACTIVE' ||
      current.launcherControl.applicationBarrier.mode !== 'OPEN' ||
      current.launcherControl.operationalHealth !== 'HEALTHY'
    ) {
      throw invalid('install command ended without one healthy active installation');
    }
  }

  async install(): Promise<void> {
    const current = this.store.read();
    const operation = current?.coordinatorPayload.currentOperation;
    if (current === null) {
      if (existsSync(join(this.layout.dataDir, 'installation.identity.json'))) await this.coordinator().adoptLegacy();
      else
        await this.coordinator().install(
          await selectAvailableControlCenterPort(
            controlCenterCandidatePorts({
              explicitPort: undefined,
              existingPort: undefined,
              defaultPort: config.controlCenterDefaultPort.value,
              probeLimit: config.controlCenterPortProbeLimit.value,
            }),
          ),
        );
      this.assertInstalled();
      return;
    }
    if (operation?.kind === 'BASELINE_ADOPT') {
      await this.coordinator().adoptLegacy();
      this.assertInstalled();
      return;
    }
    if (operation?.kind === 'INSTALL') {
      if (
        current.launcherControl.operationControl?.status === 'FAILED' ||
        current.launcherControl.operationControl?.status === 'ROLLED_BACK' ||
        current.launcherControl.operationalHealth === 'REPAIR_REQUIRED'
      ) {
        await this.coordinator().rollbackInterruptedInstall();
        throw invalid('interrupted install rolled back; run install again to begin a new transaction');
      } else {
        await this.coordinator().resumeInterruptedInstall();
      }
      this.assertInstalled();
      return;
    }
    if (operation !== null && operation !== undefined) throw invalid(`INSTALL cannot take over ${operation.kind}`);
    if (current.launcherControl.installationState.mode === 'UNINSTALLED_DATA_RETAINED') {
      await this.coordinator().reinstallRetained();
    } else if (current.launcherControl.installationState.mode === 'UNINSTALLED_DATA_DELETED') {
      await this.coordinator().reinstallFresh();
    } else {
      await this.coordinator().repair();
    }
    this.assertInstalled();
  }

  async repair(): Promise<void> {
    const current = this.store.read();
    if (current?.coordinatorPayload.currentOperation?.kind === 'REPAIR') {
      await this.coordinator().repair();
      this.assertInstalled();
      return;
    }
    await this.install();
  }

  async uninstall(): Promise<void> {
    const current = this.store.read();
    if (current === null) {
      if (!existsSync(join(this.layout.dataDir, 'installation.identity.json'))) return;
      await this.coordinator().adoptLegacy();
    }
    const adopted = this.store.read();
    if (
      adopted?.coordinatorPayload.currentOperation?.kind === 'UNINSTALL' &&
      adopted.coordinatorPayload.currentOperation.phasePayload.uninstallMode === 'RETAIN_DATA'
    ) {
      await this.coordinator().uninstallRetainingData();
      return;
    }
    if (adopted?.coordinatorPayload.currentOperation !== null) throw invalid('UNINSTALL requires a stable lifecycle state');
    if (adopted?.launcherControl.installationState.mode === 'ACTIVE') {
      await this.coordinator().uninstallRetainingData();
    }
  }

  planDeleteData(): LifecycleDeleteDataPlan {
    return new InstallationLifecycleDeleteData(this.layout, this.launcher).plan();
  }

  deleteData(authorizationDigest: string): void {
    new InstallationLifecycleDeleteData(this.layout, this.launcher).execute(authorizationDigest);
  }
}
