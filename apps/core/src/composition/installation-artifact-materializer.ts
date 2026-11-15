import type { ActivePair, InstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import type { InstallMaterializationParents } from './installation-owned-preparation-contract.js';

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
  readonly externalAssets: NonNullable<InstallationLifecyclePayload['coordinatorPayload']['externalAssets']>;
  readonly executableInventoryBytes: Uint8Array;
  readonly runtimeInventoryBytes: Uint8Array;
}

/** The single artifact producer contract consumed by lifecycle operations. */
export interface InstallationArtifactMaterializer {
  planStable(): Pick<PreparedFreshInstall, 'stableRuntime' | 'stableLauncher'>;
  prepare(input: {
    readonly preparedParents: InstallMaterializationParents;
    readonly installationId: string;
    readonly controlCenterPort: number;
    readonly pairId: string;
    readonly executableGenerationId: string;
    readonly dataGenerationId: string;
    readonly activePairBindingId: string;
  }): Promise<PreparedFreshInstall>;
  prepareFreshReinstall?(
    input: Parameters<InstallationArtifactMaterializer['prepare']>[0] & {
      readonly existingStableLauncher: PreparedFreshInstall['stableLauncher'];
    },
  ): Promise<PreparedFreshInstall>;
  prepareRetained(input: {
    readonly preparedParents: InstallMaterializationParents;
    readonly pairId: string;
    readonly executableGenerationId: string;
    readonly existingStableLauncher: PreparedFreshInstall['stableLauncher'];
    readonly retained: Extract<
      InstallationLifecyclePayload['launcherControl']['installationState'],
      { mode: 'UNINSTALLED_DATA_RETAINED' }
    >['retainedDataGeneration'];
  }): Promise<PreparedFreshInstall>;
  prepareBaseline?(input: {
    readonly pairId: string;
    readonly executableGenerationId: string;
    readonly data: Readonly<{
      dataGenerationId: string;
      activePairBindingId: string;
      dataDir: string;
      dataDirIdentity: PreparedFreshInstall['pair']['dataDirIdentity'];
      schemaFamily: string;
      schemaVersion: number;
      restoreEpoch: number;
    }>;
  }): Promise<PreparedFreshInstall>;
}
