import type { ActivePair } from './installation-lifecycle-contract.js';
import type { InstallLayout } from './install-layout.js';
import { materializeDataGeneration } from './data-generation-materializer.js';
import { materializeDevelopmentInstallArtifacts, planDevelopmentStableArtifacts } from './development-install-artifacts.js';

export interface PreparedFreshInstall {
  readonly pair: ActivePair;
  readonly stableRuntime: {
    readonly root: string;
    readonly entrypointRelative: string;
    readonly inventoryDigest: string;
    readonly nodeVersion: string;
    readonly platform: 'darwin' | 'win32';
    readonly arch: 'x64' | 'arm64';
  };
  readonly stableLauncher: {
    readonly path: string;
    readonly digest: string;
    readonly contractVersion: 1;
  };
  readonly externalAssets: NonNullable<import('./installation-lifecycle-contract.js').InstallationLifecyclePayload['coordinatorPayload']['externalAssets']>;
  readonly executableInventoryBytes: Uint8Array;
  readonly runtimeInventoryBytes: Uint8Array;
}

interface FreshMaterializationInput {
  readonly installationId: string;
  readonly controlCenterPort: number;
  readonly pairId: string;
  readonly executableGenerationId: string;
  readonly dataGenerationId: string;
  readonly activePairBindingId: string;
}

/** Development-local producer for E's first real fresh-install consumer. */
export class DevelopmentFreshInstallMaterializer {
  constructor(
    private readonly layout: InstallLayout,
    private readonly source: {
      readonly executableRoot: string;
      readonly runtimeRoot: string;
      readonly stableLauncherPath: string;
      readonly nodeVersion: string;
      readonly platform: 'darwin' | 'win32';
      readonly arch: 'x64' | 'arm64';
      readonly migrationsDir: string;
    },
  ) {}

  planStable(): Pick<PreparedFreshInstall, 'stableRuntime' | 'stableLauncher'> {
    return planDevelopmentStableArtifacts({
      layout: this.layout,
      runtimeSourceRoot: this.source.runtimeRoot,
      stableLauncherSourcePath: this.source.stableLauncherPath,
      nodeVersion: this.source.nodeVersion,
      platform: this.source.platform,
      arch: this.source.arch,
    });
  }

  prepare(input: FreshMaterializationInput): PreparedFreshInstall {
    return this.prepareFresh(input, undefined);
  }

  prepareFreshReinstall(input: FreshMaterializationInput & { readonly existingStableLauncher: PreparedFreshInstall['stableLauncher'] }): PreparedFreshInstall {
    return this.prepareFresh(input, input.existingStableLauncher);
  }

  private prepareFresh(input: FreshMaterializationInput, existingStableLauncher: PreparedFreshInstall['stableLauncher'] | undefined): PreparedFreshInstall {
    const artifacts = materializeDevelopmentInstallArtifacts({
      layout: this.layout,
      executableGenerationId: input.executableGenerationId,
      executableSourceRoot: this.source.executableRoot,
      runtimeSourceRoot: this.source.runtimeRoot,
      stableLauncherSourcePath: this.source.stableLauncherPath,
      nodeVersion: this.source.nodeVersion,
      platform: this.source.platform,
      arch: this.source.arch,
      existingStableLauncher,
    });
    const data = materializeDataGeneration({
      generationsRoot: this.layout.generationsRoot,
      dataGenerationId: input.dataGenerationId,
      activePairBindingId: input.activePairBindingId,
      installationId: input.installationId,
      controlCenterPort: input.controlCenterPort,
      migrationsDir: this.source.migrationsDir,
      platform: this.source.platform,
    });
    const pair: ActivePair = {
      pairId: input.pairId,
      executableGenerationId: input.executableGenerationId,
      dataGenerationId: input.dataGenerationId,
      activePairBindingId: input.activePairBindingId,
      executableRoot: artifacts.executable.root,
      executableRootIdentity: artifacts.executable.rootIdentity,
      dataDir: data.dataDir,
      dataDirIdentity: data.dataDirIdentity,
      entrypointRelative: artifacts.executable.entrypointRelative,
      entrypointDigest: artifacts.executable.entrypointDigest,
      uiRootRelative: artifacts.executable.uiRootRelative,
      executableInventoryDigest: artifacts.executable.inventoryDigest,
      buildIdentity: artifacts.executable.buildIdentity,
      provenance: 'DEVELOPMENT_LOCAL',
      platform: this.source.platform,
      arch: this.source.arch,
      schemaFamily: data.schemaFamily,
      schemaVersion: data.schemaVersion,
      restoreEpoch: data.restoreEpoch,
    };
    return Object.freeze({
      pair,
      stableRuntime: artifacts.stableRuntime,
      stableLauncher: artifacts.stableLauncher,
      externalAssets: artifacts.externalAssets,
      executableInventoryBytes: artifacts.executable.inventoryBytes,
      runtimeInventoryBytes: artifacts.runtimeInventoryBytes,
    });
  }

  prepareRetained(input: {
    readonly pairId: string;
    readonly executableGenerationId: string;
    readonly existingStableLauncher: PreparedFreshInstall['stableLauncher'];
    readonly retained: {
      readonly dataGenerationId: string;
      readonly activePairBindingId: string;
      readonly dataDir: string;
      readonly dataDirIdentity: ActivePair['dataDirIdentity'];
      readonly lastBuildIdentity: string;
      readonly provenance: 'DEVELOPMENT_LOCAL';
      readonly platform: 'darwin' | 'win32';
      readonly arch: 'x64' | 'arm64';
      readonly schemaFamily: string;
      readonly schemaVersion: number;
      readonly restoreEpoch: number;
    };
  }): PreparedFreshInstall {
    if (input.retained.platform !== this.source.platform || input.retained.arch !== this.source.arch) {
      throw new Error('RETAINED_INSTALL_PLATFORM_MISMATCH');
    }
    const artifacts = materializeDevelopmentInstallArtifacts({
      layout: this.layout,
      executableGenerationId: input.executableGenerationId,
      executableSourceRoot: this.source.executableRoot,
      runtimeSourceRoot: this.source.runtimeRoot,
      stableLauncherSourcePath: this.source.stableLauncherPath,
      nodeVersion: this.source.nodeVersion,
      platform: this.source.platform,
      arch: this.source.arch,
      existingStableLauncher: input.existingStableLauncher,
    });
    const pair: ActivePair = {
      pairId: input.pairId,
      executableGenerationId: input.executableGenerationId,
      dataGenerationId: input.retained.dataGenerationId,
      activePairBindingId: input.retained.activePairBindingId,
      executableRoot: artifacts.executable.root,
      executableRootIdentity: artifacts.executable.rootIdentity,
      dataDir: input.retained.dataDir,
      dataDirIdentity: input.retained.dataDirIdentity,
      entrypointRelative: artifacts.executable.entrypointRelative,
      entrypointDigest: artifacts.executable.entrypointDigest,
      uiRootRelative: artifacts.executable.uiRootRelative,
      executableInventoryDigest: artifacts.executable.inventoryDigest,
      buildIdentity: artifacts.executable.buildIdentity,
      provenance: input.retained.provenance,
      platform: input.retained.platform,
      arch: input.retained.arch,
      schemaFamily: input.retained.schemaFamily,
      schemaVersion: input.retained.schemaVersion,
      restoreEpoch: input.retained.restoreEpoch,
    };
    return Object.freeze({
      pair,
      stableRuntime: artifacts.stableRuntime,
      stableLauncher: artifacts.stableLauncher,
      externalAssets: artifacts.externalAssets,
      executableInventoryBytes: artifacts.executable.inventoryBytes,
      runtimeInventoryBytes: artifacts.runtimeInventoryBytes,
    });
  }

  prepareBaseline(input: {
    readonly pairId: string;
    readonly executableGenerationId: string;
    readonly data: Readonly<{
      dataGenerationId: string;
      activePairBindingId: string;
      dataDir: string;
      dataDirIdentity: ActivePair['dataDirIdentity'];
      schemaFamily: string;
      schemaVersion: number;
      restoreEpoch: number;
    }>;
  }): PreparedFreshInstall {
    const artifacts = materializeDevelopmentInstallArtifacts({
      layout: this.layout,
      executableGenerationId: input.executableGenerationId,
      executableSourceRoot: this.source.executableRoot,
      runtimeSourceRoot: this.source.runtimeRoot,
      stableLauncherSourcePath: this.source.stableLauncherPath,
      nodeVersion: this.source.nodeVersion,
      platform: this.source.platform,
      arch: this.source.arch,
    });
    return Object.freeze({
      pair: {
        pairId: input.pairId,
        executableGenerationId: input.executableGenerationId,
        dataGenerationId: input.data.dataGenerationId,
        activePairBindingId: input.data.activePairBindingId,
        executableRoot: artifacts.executable.root,
        executableRootIdentity: artifacts.executable.rootIdentity,
        dataDir: input.data.dataDir,
        dataDirIdentity: input.data.dataDirIdentity,
        entrypointRelative: artifacts.executable.entrypointRelative,
        entrypointDigest: artifacts.executable.entrypointDigest,
        uiRootRelative: artifacts.executable.uiRootRelative,
        executableInventoryDigest: artifacts.executable.inventoryDigest,
        buildIdentity: artifacts.executable.buildIdentity,
        provenance: 'DEVELOPMENT_LOCAL' as const,
        platform: this.source.platform,
        arch: this.source.arch,
        schemaFamily: input.data.schemaFamily,
        schemaVersion: input.data.schemaVersion,
        restoreEpoch: input.data.restoreEpoch,
      },
      stableRuntime: artifacts.stableRuntime,
      stableLauncher: artifacts.stableLauncher,
      externalAssets: artifacts.externalAssets,
      executableInventoryBytes: artifacts.executable.inventoryBytes,
      runtimeInventoryBytes: artifacts.runtimeInventoryBytes,
    });
  }
}
