import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { createUtf8RegularFileIfMissingOrExact, readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { developmentExecutableContract, developmentExecutablePaths } from './development-executable-contract.js';
import { materializeArtifactRoot, type ArtifactMaterializerFile } from './artifact-materializer.js';
import { walkArtifactFilesV1 } from './artifact-tree.js';
import { fsyncDirectory, parseArtifactPathV1, rootIdentityV1 } from './fs-target-discipline.js';
import type { InstallLayout } from './install-layout.js';
import { attestStableRuntime, materializeStableRuntime } from './stable-runtime-materializer.js';
import { stableRuntimeContract, stableRuntimeExecutablePaths } from './stable-runtime-contract.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { materializeExternalAssets } from './external-asset-inventory.js';

const invalid = (detail: string): Error => new Error(`DEVELOPMENT_INSTALL_ARTIFACT_INVALID: ${detail}`);

function sourceFiles(root: string, executablePaths: ReadonlySet<string>): ArtifactMaterializerFile[] {
  return walkArtifactFilesV1({ root, invalid, executablePaths }).map((file) => ({
    ...file,
    sourcePath: join(root, ...parseArtifactPathV1(file.path, invalid).components),
  }));
}

/** Computes the stable control projection without creating any lifecycle-owned path. */
export function planDevelopmentStableArtifacts(input: {
  readonly layout: InstallLayout;
  readonly runtimeSourceRoot: string;
  readonly stableLauncherSourcePath: string;
  readonly nodeVersion: string;
  readonly platform: 'darwin' | 'win32';
  readonly arch: 'x64' | 'arm64';
}) {
  const runtime = stableRuntimeContract({
    nodeVersion: input.nodeVersion,
    platform: input.platform,
    arch: input.arch,
    files: sourceFiles(input.runtimeSourceRoot, stableRuntimeExecutablePaths(input.platform)),
  });
  const launcher = readUtf8RegularFileNoFollow(input.stableLauncherSourcePath, 192 * 1024);
  return Object.freeze({
    stableRuntime: {
      root: input.layout.stableRuntimeRoot,
      entrypointRelative: runtime.entrypointRelative,
      inventoryDigest: runtime.inventoryDigest,
      nodeVersion: input.nodeVersion,
      platform: input.platform,
      arch: input.arch,
    },
    stableLauncher: {
      path: input.layout.stableLauncherPath,
      digest: createHash('sha256').update(Buffer.from(launcher.content, 'utf8')).digest('hex'),
      contractVersion: 1 as const,
    },
  });
}

export function materializeDevelopmentInstallArtifacts(input: {
  readonly layout: InstallLayout;
  readonly executableGenerationId: string;
  readonly executableSourceRoot: string;
  readonly runtimeSourceRoot: string;
  readonly stableLauncherSourcePath: string;
  readonly nodeVersion: string;
  readonly platform: 'darwin' | 'win32';
  readonly arch: 'x64' | 'arm64';
  readonly existingStable?: boolean | undefined;
}) {
  const runtimeExecutablePaths = stableRuntimeExecutablePaths(input.platform);
  const runtimeFiles = sourceFiles(input.runtimeSourceRoot, runtimeExecutablePaths);
  const runtimeContract = stableRuntimeContract({
    nodeVersion: input.nodeVersion,
    platform: input.platform,
    arch: input.arch,
    files: runtimeFiles,
  });
  const runtime =
    input.existingStable === true
      ? (() => {
          const actual = walkArtifactFilesV1({
            root: input.layout.stableRuntimeRoot,
            invalid,
            executablePaths: runtimeExecutablePaths,
          });
          if (
            canonicalJsonScj1(actual, invalid) !==
            canonicalJsonScj1(
              runtimeFiles.map(({ sourcePath: _sourcePath, ...file }) => file),
              invalid,
            )
          ) {
            throw invalid('existing stable runtime inventory differs');
          }
          const inventoryPaths = new Set(actual.map(({ path }) => parseArtifactPathV1(path, invalid).pathComparisonKey));
          attestStableRuntime({
            root: input.layout.stableRuntimeRoot,
            entrypointRelative: runtimeContract.entrypointRelative,
            nodeVersion: input.nodeVersion,
            platform: input.platform,
            inventoryPaths,
          });
          return {
            root: input.layout.stableRuntimeRoot,
            rootIdentity: rootIdentityV1(input.layout.stableRuntimeRoot, invalid, input.platform),
            files: actual,
            inventoryDigest: runtimeContract.inventoryDigest,
          };
        })()
      : materializeStableRuntime({
          parentRoot: join(input.layout.controlRoot, 'runtime'),
          destinationLeaf: input.layout.stableRuntimeRoot.split(/[\\/]/u).at(-1)!,
          nodeVersion: input.nodeVersion,
          platform: input.platform,
          arch: input.arch,
          files: runtimeFiles,
        });
  if (runtime.root !== input.layout.stableRuntimeRoot || runtime.inventoryDigest !== runtimeContract.inventoryDigest) {
    throw invalid('stable runtime destination or inventory diverged');
  }

  const launcherSource = readUtf8RegularFileNoFollow(input.stableLauncherSourcePath, 192 * 1024);
  secureNativeFiles.ensureOwnerOnlyDirectory(join(input.layout.controlRoot, 'launcher'));
  createUtf8RegularFileIfMissingOrExact(input.layout.stableLauncherPath, launcherSource.content);
  fsyncDirectory(join(input.layout.controlRoot, 'launcher'));
  const launcher = readUtf8RegularFileNoFollow(input.layout.stableLauncherPath, 192 * 1024);
  const launcherDigest = createHash('sha256').update(Buffer.from(launcher.content, 'utf8')).digest('hex');

  const executableFiles = sourceFiles(input.executableSourceRoot, developmentExecutablePaths());
  const executableContract = developmentExecutableContract({
    platform: input.platform,
    arch: input.arch,
    files: executableFiles,
  });
  const executable = materializeArtifactRoot({
    parentRoot: join(input.layout.generationsRoot, 'executable'),
    destinationLeaf: input.executableGenerationId,
    files: executableFiles,
    inventorySchema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
    inventoryFields: {
      buildIdentity: executableContract.buildIdentity,
      platform: input.platform,
      arch: input.arch,
      entrypointRelative: 'core/main.mjs',
      uiRootRelative: 'control-center',
    },
    platform: input.platform,
    acceptExisting: true,
  });
  if (executable.inventoryDigest !== executableContract.executableInventoryDigest) {
    throw invalid('executable generation inventory diverged');
  }
  const entrypoint = executableFiles.find(({ path }) => path === 'core/main.mjs');
  if (entrypoint === undefined) throw invalid('executable entrypoint is absent');
  const externalAssets = materializeExternalAssets({
    layout: input.layout,
    sourceRoot: join(input.executableSourceRoot, 'agent-assets'),
    platform: input.platform,
  });
  return Object.freeze({
    stableRuntime: {
      root: runtime.root,
      entrypointRelative: runtimeContract.entrypointRelative,
      inventoryDigest: runtime.inventoryDigest,
      nodeVersion: input.nodeVersion,
      platform: input.platform,
      arch: input.arch,
    },
    stableLauncher: {
      path: input.layout.stableLauncherPath,
      digest: launcherDigest,
      contractVersion: 1 as const,
    },
    externalAssets,
    executable: {
      root: executable.root,
      rootIdentity: executable.rootIdentity,
      buildIdentity: executableContract.buildIdentity,
      inventory: executableContract.inventory,
      inventoryBytes: executableContract.inventoryBytes,
      inventoryDigest: executable.inventoryDigest,
      entrypointRelative: 'core/main.mjs' as const,
      entrypointDigest: entrypoint.sha256,
      uiRootRelative: 'control-center' as const,
    },
    runtimeInventory: runtimeContract.inventory,
    runtimeInventoryBytes: runtimeContract.inventoryBytes,
  });
}
