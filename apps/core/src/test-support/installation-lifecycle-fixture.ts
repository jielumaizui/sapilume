import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { InstallationLifecyclePayload } from '../composition/installation-lifecycle-contract.js';

export function lifecyclePayloadFixture(
  root: string,
  mode: 'ACTIVE' | 'RETAINED' = 'RETAINED',
  host: { readonly platform: 'darwin' | 'win32'; readonly arch: 'x64' | 'arm64' } = { platform: 'darwin', arch: 'arm64' },
): InstallationLifecyclePayload {
  const installationId = randomUUID();
  const dataGenerationId = randomUUID();
  const identity = {
    schema: 'ROOT_IDENTITY_V1' as const,
    platform: host.platform,
    canonicalPathSha256: 'a'.repeat(64),
    deviceIdDecimal: '1',
    inodeDecimal: '2',
  };
  const activePair = {
    pairId: randomUUID(),
    executableGenerationId: randomUUID(),
    dataGenerationId,
    activePairBindingId: 'binding',
    executableRoot: '',
    executableRootIdentity: identity,
    dataDir: join(root, 'generations', 'data', dataGenerationId),
    dataDirIdentity: identity,
    entrypointRelative: 'core/main.mjs',
    entrypointDigest: 'd'.repeat(64),
    uiRootRelative: 'control-center',
    executableInventoryDigest: 'e'.repeat(64),
    buildIdentity: 'development-build',
    provenance: 'DEVELOPMENT_LOCAL' as const,
    platform: host.platform,
    arch: host.arch,
    schemaFamily: 'sapilume-global-v1',
    schemaVersion: 32,
    restoreEpoch: 0,
  };
  activePair.executableRoot = join(root, 'generations', 'executable', activePair.executableGenerationId);
  return {
    schema: 'INSTALLATION_LIFECYCLE_STORE',
    storeVersion: 2,
    launcherControl: {
      schema: 'STABLE_LAUNCHER_STORE_PROJECTION_V1',
      storeRevision: 0,
      installationId,
      operationalHealth: 'HEALTHY',
      applicationBarrier: {
        mode: mode === 'ACTIVE' ? 'OPEN' : 'CLOSED',
        revision: 0,
        reason: mode === 'ACTIVE' ? 'installed' : 'retained data',
        sinceMs: 1,
      },
      activePairRevision: 0,
      controlCenterPort: 43119,
      stableRuntime: {
        root: join(root, 'control', 'runtime'),
        entrypointRelative: host.platform === 'win32' ? 'node.exe' : 'bin/node',
        inventoryDigest: 'b'.repeat(64),
        nodeVersion: '24.19.0',
        platform: host.platform,
        arch: host.arch,
      },
      stableLauncher: {
        path: join(root, 'control', 'launcher', 'sapilume-stable-launcher.cjs'),
        digest: 'c'.repeat(64),
        contractVersion: 1,
      },
      installationState:
        mode === 'ACTIVE'
          ? { mode: 'ACTIVE', activePair, retainedDataGeneration: null }
          : {
              mode: 'UNINSTALLED_DATA_RETAINED',
              activePair: null,
              retainedDataGeneration: {
                dataGenerationId,
                activePairBindingId: 'binding',
                dataDir: activePair.dataDir,
                dataDirIdentity: identity,
                lastBuildIdentity: activePair.buildIdentity,
                provenance: 'DEVELOPMENT_LOCAL',
                platform: host.platform,
                arch: host.arch,
                schemaFamily: 'sapilume-global-v1',
                schemaVersion: 32,
                restoreEpoch: 0,
              },
            },
      launcherView: null,
      operationControl: null,
    },
    coordinatorPayload: {
      schema: 'INSTALLATION_LIFECYCLE_COORDINATOR_V2',
      createdAtMs: 1,
      roots: {
        installationRoot: root,
        controlRoot: join(root, 'control'),
        managedOutputRoot: join(root, 'managed'),
        generationsRoot: join(root, 'generations'),
        operationsRoot: join(root, 'control', 'operations'),
      },
      serviceRef: null,
      credentialRefs: [],
      externalAssets: null,
      externalEffects: [],
      currentOperation: null,
      terminalReceipts: [],
    },
  };
}
