import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { materializeDataGeneration } from '../composition/data-generation-materializer.js';
import { developmentExecutableContract, developmentExecutablePaths } from '../composition/development-executable-contract.js';
import { materializeExternalAssets } from '../composition/external-asset-inventory.js';
import { rootIdentityV1 } from '../composition/fs-target-discipline.js';
import type { InstallationArtifactMaterializer } from '../composition/installation-artifact-materializer.js';
import type { resolveInstallLayout } from '../composition/install-layout.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { stableRuntimeContract, stableRuntimeEntrypoint, stableRuntimeExecutablePaths } from '../composition/stable-runtime-contract.js';
import { walkArtifactFilesV1 } from '../composition/artifact-tree.js';

const digest = (value: string): string => createHash('sha256').update(Buffer.from(value)).digest('hex');

/** Host-faithful lifecycle identity: tests must describe the platform they actually run on. */
const HOST_PLATFORM: 'darwin' | 'win32' = process.platform === 'win32' ? 'win32' : 'darwin';
const HOST_ARCH: 'x64' | 'arm64' = process.arch === 'x64' ? 'x64' : 'arm64';
const RUNTIME_ENTRYPOINT_CONTENT = HOST_PLATFORM === 'win32' ? 'MZ\n' : '#!/bin/sh\n';

/**
 * Windows cleanup owners verify the protected owner-only DACL on every
 * lifecycle-owned directory and file; POSIX keeps its mode-bit discipline, so
 * sealing is a no-op off Windows.
 */
const sealOwnerOnly = (path: string, directory: boolean): void => {
  if (process.platform === 'win32') secureNativeFiles.sealWindowsOwnerOnlyPath(path, directory);
};

/** Shared owner-faithful materializer for isolated lifecycle composition tests. */
export function lifecycleTestMaterializer(layout: ReturnType<typeof resolveInstallLayout>): InstallationArtifactMaterializer {
  const stableLauncher = () => {
    mkdirSync(join(layout.controlRoot, 'launcher'), { recursive: true, mode: 0o700 });
    const content = 'module.exports = {};\n';
    if (!existsSync(layout.stableLauncherPath)) writeFileSync(layout.stableLauncherPath, content, { mode: 0o600 });
    sealOwnerOnly(layout.stableLauncherPath, false);
    sealOwnerOnly(join(layout.controlRoot, 'launcher'), true);
    sealOwnerOnly(layout.controlRoot, true);
    return { path: layout.stableLauncherPath, digest: digest(content), contractVersion: 1 as const };
  };
  const stableRuntime = () => {
    const entrypointRelative = stableRuntimeEntrypoint(HOST_PLATFORM);
    if (HOST_PLATFORM === 'win32') {
      mkdirSync(layout.stableRuntimeRoot, { recursive: true, mode: 0o700 });
    } else {
      mkdirSync(join(layout.stableRuntimeRoot, 'bin'), { recursive: true, mode: 0o700 });
    }
    const node = join(layout.stableRuntimeRoot, ...entrypointRelative.split('/'));
    const license = join(layout.stableRuntimeRoot, 'LICENSE');
    if (!existsSync(node)) writeFileSync(node, RUNTIME_ENTRYPOINT_CONTENT, { mode: 0o700 });
    if (!existsSync(license)) writeFileSync(license, 'test\n', { mode: 0o600 });
    sealOwnerOnly(node, false);
    sealOwnerOnly(license, false);
    if (HOST_PLATFORM === 'win32') sealOwnerOnly(layout.stableRuntimeRoot, true);
    else sealOwnerOnly(join(layout.stableRuntimeRoot, 'bin'), true);
    const contract = stableRuntimeContract({
      nodeVersion: '24.19.0',
      platform: HOST_PLATFORM,
      arch: HOST_ARCH,
      files: walkArtifactFilesV1({
        root: layout.stableRuntimeRoot,
        invalid: Error,
        executablePaths: stableRuntimeExecutablePaths(HOST_PLATFORM),
      }),
    });
    return {
      descriptor: {
        root: layout.stableRuntimeRoot,
        entrypointRelative: contract.entrypointRelative,
        inventoryDigest: contract.inventoryDigest,
        nodeVersion: '24.19.0',
        platform: HOST_PLATFORM,
        arch: HOST_ARCH,
      },
      inventoryBytes: contract.inventoryBytes,
    };
  };
  const executable = (generationId: string) => {
    const root = join(layout.generationsRoot, 'executable', generationId);
    mkdirSync(join(root, 'core'), { recursive: true, mode: 0o700 });
    mkdirSync(join(root, 'control-center'), { recursive: true, mode: 0o700 });
    const main = join(root, 'core', 'main.mjs');
    const index = join(root, 'control-center', 'index.html');
    if (!existsSync(main)) writeFileSync(main, 'export {};\n', { mode: 0o700 });
    if (!existsSync(index)) writeFileSync(index, '<main></main>\n', { mode: 0o600 });
    sealOwnerOnly(main, false);
    sealOwnerOnly(index, false);
    sealOwnerOnly(join(root, 'core'), true);
    sealOwnerOnly(join(root, 'control-center'), true);
    sealOwnerOnly(root, true);
    sealOwnerOnly(join(layout.generationsRoot, 'executable'), true);
    sealOwnerOnly(layout.generationsRoot, true);
    const contract = developmentExecutableContract({
      platform: HOST_PLATFORM,
      arch: HOST_ARCH,
      files: walkArtifactFilesV1({ root, invalid: Error, executablePaths: developmentExecutablePaths() }),
    });
    return { root, contract };
  };
  const externalAssets = () => {
    const sourceRoot = join(layout.homeDir, 'external-assets-source');
    if (!existsSync(sourceRoot)) {
      mkdirSync(sourceRoot, { recursive: true, mode: 0o700 });
      writeFileSync(join(sourceRoot, 'bridge.js'), 'export {};', { mode: 0o600 });
      chmodSync(sourceRoot, 0o700);
    }
    return materializeExternalAssets({ layout, sourceRoot, platform: HOST_PLATFORM });
  };
  const prepare: InstallationArtifactMaterializer['prepare'] = (input) => {
    const executableArtifact = executable(input.executableGenerationId);
    const runtime = stableRuntime();
    const data = materializeDataGeneration({
      generationsRoot: layout.generationsRoot,
      dataGenerationId: input.dataGenerationId,
      activePairBindingId: input.activePairBindingId,
      installationId: input.installationId,
      controlCenterPort: input.controlCenterPort,
      migrationsDir: defaultMigrationsDir,
      platform: HOST_PLATFORM,
    });
    return {
      pair: {
        pairId: input.pairId,
        executableGenerationId: input.executableGenerationId,
        dataGenerationId: input.dataGenerationId,
        activePairBindingId: input.activePairBindingId,
        executableRoot: executableArtifact.root,
        executableRootIdentity: rootIdentityV1(executableArtifact.root, Error, HOST_PLATFORM),
        dataDir: data.dataDir,
        dataDirIdentity: data.dataDirIdentity,
        entrypointRelative: 'core/main.mjs',
        entrypointDigest: digest('export {};\n'),
        uiRootRelative: 'control-center',
        executableInventoryDigest: executableArtifact.contract.executableInventoryDigest,
        buildIdentity: executableArtifact.contract.buildIdentity,
        provenance: 'DEVELOPMENT_LOCAL' as const,
        platform: HOST_PLATFORM,
        arch: HOST_ARCH,
        schemaFamily: 'sapilume-global-v1',
        schemaVersion: 34,
        restoreEpoch: 0,
      },
      stableRuntime: runtime.descriptor,
      stableLauncher: stableLauncher(),
      externalAssets: externalAssets(),
      executableInventoryBytes: executableArtifact.contract.inventoryBytes,
      runtimeInventoryBytes: runtime.inventoryBytes,
    };
  };
  return {
    planStable: () => {
      const runtime = stableRuntimeContract({
        nodeVersion: '24.19.0',
        platform: HOST_PLATFORM,
        arch: HOST_ARCH,
        files: [
          { path: 'LICENSE', bytes: 5, sha256: digest('test\n'), modeClass: 'REGULAR_0644' },
          {
            path: stableRuntimeEntrypoint(HOST_PLATFORM),
            bytes: Buffer.byteLength(RUNTIME_ENTRYPOINT_CONTENT),
            sha256: digest(RUNTIME_ENTRYPOINT_CONTENT),
            modeClass: 'EXECUTABLE_0755',
          },
        ],
      });
      return {
        stableRuntime: {
          root: layout.stableRuntimeRoot,
          entrypointRelative: runtime.entrypointRelative,
          inventoryDigest: runtime.inventoryDigest,
          nodeVersion: '24.19.0',
          platform: HOST_PLATFORM,
          arch: HOST_ARCH,
        },
        stableLauncher: {
          path: layout.stableLauncherPath,
          digest: digest('module.exports = {};\n'),
          contractVersion: 1 as const,
        },
      };
    },
    prepare,
    prepareFreshReinstall: prepare,
    prepareRetained(input) {
      const executableArtifact = executable(input.executableGenerationId);
      const runtime = stableRuntime();
      return {
        pair: {
          pairId: input.pairId,
          executableGenerationId: input.executableGenerationId,
          dataGenerationId: input.retained.dataGenerationId,
          activePairBindingId: input.retained.activePairBindingId,
          executableRoot: executableArtifact.root,
          executableRootIdentity: rootIdentityV1(executableArtifact.root, Error, HOST_PLATFORM),
          dataDir: input.retained.dataDir,
          dataDirIdentity: input.retained.dataDirIdentity,
          entrypointRelative: 'core/main.mjs',
          entrypointDigest: digest('export {};\n'),
          uiRootRelative: 'control-center',
          executableInventoryDigest: executableArtifact.contract.executableInventoryDigest,
          buildIdentity: executableArtifact.contract.buildIdentity,
          provenance: input.retained.provenance,
          platform: input.retained.platform,
          arch: input.retained.arch,
          schemaFamily: input.retained.schemaFamily,
          schemaVersion: input.retained.schemaVersion,
          restoreEpoch: input.retained.restoreEpoch,
        },
        stableRuntime: runtime.descriptor,
        stableLauncher: stableLauncher(),
        externalAssets: externalAssets(),
        executableInventoryBytes: executableArtifact.contract.inventoryBytes,
        runtimeInventoryBytes: runtime.inventoryBytes,
      };
    },
    prepareBaseline(input) {
      const executableArtifact = executable(input.executableGenerationId);
      const runtime = stableRuntime();
      return {
        pair: {
          pairId: input.pairId,
          executableGenerationId: input.executableGenerationId,
          dataGenerationId: input.data.dataGenerationId,
          activePairBindingId: input.data.activePairBindingId,
          executableRoot: executableArtifact.root,
          executableRootIdentity: rootIdentityV1(executableArtifact.root, Error, HOST_PLATFORM),
          dataDir: input.data.dataDir,
          dataDirIdentity: input.data.dataDirIdentity,
          entrypointRelative: 'core/main.mjs',
          entrypointDigest: digest('export {};\n'),
          uiRootRelative: 'control-center',
          executableInventoryDigest: executableArtifact.contract.executableInventoryDigest,
          buildIdentity: executableArtifact.contract.buildIdentity,
          provenance: 'DEVELOPMENT_LOCAL' as const,
          platform: HOST_PLATFORM,
          arch: HOST_ARCH,
          schemaFamily: input.data.schemaFamily,
          schemaVersion: input.data.schemaVersion,
          restoreEpoch: input.data.restoreEpoch,
        },
        stableRuntime: runtime.descriptor,
        stableLauncher: stableLauncher(),
        externalAssets: externalAssets(),
        executableInventoryBytes: executableArtifact.contract.inventoryBytes,
        runtimeInventoryBytes: runtime.inventoryBytes,
      };
    },
  };
}
