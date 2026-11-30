import type { ActivePair } from './installation-lifecycle-contract.js';
import type { SapkgManifestV1 } from './package-format.js';

export function assertPackageUpgradeCompatibility(manifest: SapkgManifestV1, previousPair: ActivePair, launcherContractVersion: number): void {
  if (
    manifest.platform !== previousPair.platform ||
    manifest.arch !== previousPair.arch ||
    manifest.databaseSchema.family !== previousPair.schemaFamily ||
    previousPair.schemaVersion < manifest.databaseSchema.inputMin ||
    previousPair.schemaVersion > manifest.databaseSchema.inputMax ||
    manifest.lifecycleStoreSchema.min > 3 ||
    manifest.lifecycleStoreSchema.max < 3 ||
    manifest.stableLauncherContract.min > launcherContractVersion ||
    manifest.stableLauncherContract.max < launcherContractVersion
  ) {
    throw new Error('PACKAGE_UPGRADE_INVALID: authenticated package is incompatible with the active pair');
  }
}
