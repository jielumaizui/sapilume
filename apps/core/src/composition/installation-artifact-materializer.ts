import type { PreparedFreshInstall } from './development-fresh-install-materializer.js';
import type { InstallationLifecyclePayload } from './installation-lifecycle-contract.js';

/** The single artifact producer contract consumed by lifecycle operations. */
export interface InstallationArtifactMaterializer {
  planStable(): Pick<PreparedFreshInstall, 'stableRuntime' | 'stableLauncher'>;
  prepare(input: {
    readonly installationId: string;
    readonly controlCenterPort: number;
    readonly pairId: string;
    readonly executableGenerationId: string;
    readonly dataGenerationId: string;
    readonly activePairBindingId: string;
  }): PreparedFreshInstall;
  prepareFreshReinstall?(
    input: Parameters<InstallationArtifactMaterializer['prepare']>[0] & {
      readonly existingStableLauncher: PreparedFreshInstall['stableLauncher'];
    },
  ): PreparedFreshInstall;
  prepareRetained(input: {
    readonly pairId: string;
    readonly executableGenerationId: string;
    readonly existingStableLauncher: PreparedFreshInstall['stableLauncher'];
    readonly retained: Extract<
      InstallationLifecyclePayload['launcherControl']['installationState'],
      { mode: 'UNINSTALLED_DATA_RETAINED' }
    >['retainedDataGeneration'];
  }): PreparedFreshInstall;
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
  }): PreparedFreshInstall;
}
