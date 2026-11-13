import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { createUtf8RegularFileIfMissingOrExact, readUtf8RegularFileNoFollow, removeUtf8RegularFileIfExact } from '@sapilume/agent-connector-bridge/safe-files';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { type ArtifactMaterializerFile, materializeArtifactRoot } from './artifact-materializer.js';
import { canonicalArtifactSecurityPlatformPolicy } from './artifact-security-platform-policy.js';
import { walkArtifactFilesV1 } from './artifact-tree.js';
import { developmentExecutableContract, developmentExecutablePaths } from './development-executable-contract.js';
import { materializeExternalAssets } from './external-asset-inventory.js';
import { fsyncDirectory, ownerOnlyDirectoryIdentity, parseArtifactPathV1, rootIdentityV1 } from './fs-target-discipline.js';
import type { InstallLayout } from './install-layout.js';
import type { InstallMaterializationParents } from './installation-owned-preparation-contract.js';
import { stableRuntimeContract, stableRuntimeExecutablePaths } from './stable-runtime-contract.js';
import { attestStableRuntime, materializeStableRuntime } from './stable-runtime-materializer.js';

const invalid = (detail: string): Error => new Error(`DEVELOPMENT_INSTALL_ARTIFACT_INVALID: ${detail}`);
const launcherDigest = (content: string): string => createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex');

function materializeStableLauncher(input: {
  readonly path: string;
  readonly content: string;
  readonly expectedParent?: Readonly<{ dev: bigint; ino: bigint }> | undefined;
  readonly existing: { readonly path: string; readonly digest: string; readonly contractVersion: 1 } | undefined;
}): void {
  if (input.existing === undefined) {
    createUtf8RegularFileIfMissingOrExact(input.path, input.content, input.expectedParent);
    return;
  }
  if (input.existing.path !== input.path || input.existing.contractVersion !== 1) {
    throw invalid('existing stable launcher descriptor differs');
  }
  let current: ReturnType<typeof readUtf8RegularFileNoFollow> | null = null;
  try {
    current = readUtf8RegularFileNoFollow(input.path, 192 * 1024);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const targetDigest = launcherDigest(input.content);
  if (current !== null) {
    const currentDigest = launcherDigest(current.content);
    if (currentDigest === targetDigest) {
      createUtf8RegularFileIfMissingOrExact(input.path, input.content, input.expectedParent);
      return;
    }
    if (currentDigest !== input.existing.digest) throw invalid('existing stable launcher differs from lifecycle owner');
    removeUtf8RegularFileIfExact(input.path, current.content, input.expectedParent);
  }
  createUtf8RegularFileIfMissingOrExact(input.path, input.content, input.expectedParent);
}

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
      digest: launcherDigest(launcher.content),
      contractVersion: 1 as const,
    },
  });
}

interface DevelopmentInstallArtifactsInput {
  readonly layout: InstallLayout;
  readonly executableGenerationId: string;
  readonly preparedParents?: InstallMaterializationParents | undefined;
  readonly executableSourceRoot: string;
  readonly runtimeSourceRoot: string;
  readonly stableLauncherSourcePath: string;
  readonly nodeVersion: string;
  readonly platform: 'darwin' | 'win32';
  readonly arch: 'x64' | 'arm64';
  readonly existingStableLauncher?: { readonly path: string; readonly digest: string; readonly contractVersion: 1 } | undefined;
}

export async function materializeDevelopmentInstallArtifacts(input: DevelopmentInstallArtifactsInput) {
  const preparedRuntimeParent =
    input.preparedParents === undefined
      ? undefined
      : ownerOnlyDirectoryIdentity(join(input.layout.controlRoot, 'runtime'), invalid, input.preparedParents.runtime);
  const runtimeExecutablePaths = stableRuntimeExecutablePaths(input.platform);
  const runtimeFiles = sourceFiles(input.runtimeSourceRoot, runtimeExecutablePaths);
  const runtimeContract = stableRuntimeContract({
    nodeVersion: input.nodeVersion,
    platform: input.platform,
    arch: input.arch,
    files: runtimeFiles,
  });
  const runtimePending =
    input.existingStableLauncher !== undefined
      ? (async () => {
          const parent = preparedRuntimeParent ?? ownerOnlyDirectoryIdentity(join(input.layout.controlRoot, 'runtime'), invalid);
          const identity = rootIdentityV1(input.layout.stableRuntimeRoot, invalid, input.platform);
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
          await attestStableRuntime({
            root: input.layout.stableRuntimeRoot,
            entrypointRelative: runtimeContract.entrypointRelative,
            nodeVersion: input.nodeVersion,
            platform: input.platform,
            inventoryPaths,
          });
          const afterParent = ownerOnlyDirectoryIdentity(parent.path, invalid, input.preparedParents?.runtime);
          if (afterParent.dev !== parent.dev || afterParent.ino !== parent.ino) throw invalid('existing stable runtime parent changed during attestation');
          const after = walkArtifactFilesV1({ root: input.layout.stableRuntimeRoot, invalid, executablePaths: runtimeExecutablePaths });
          const afterIdentity = rootIdentityV1(input.layout.stableRuntimeRoot, invalid, input.platform);
          if (
            canonicalJsonScj1(after, invalid) !== canonicalJsonScj1(actual, invalid) ||
            canonicalJsonScj1(afterIdentity, invalid) !== canonicalJsonScj1(identity, invalid)
          ) {
            throw invalid('existing stable runtime changed during attestation');
          }
          return {
            root: input.layout.stableRuntimeRoot,
            rootIdentity: identity,
            files: actual,
            inventoryDigest: runtimeContract.inventoryDigest,
          };
        })()
      : materializeStableRuntime({
          parentRoot: join(input.layout.controlRoot, 'runtime'),
          expectedParent: input.preparedParents?.runtime,
          destinationLeaf: input.layout.stableRuntimeRoot.split(/[\\/]/u).at(-1)!,
          nodeVersion: input.nodeVersion,
          platform: input.platform,
          arch: input.arch,
          files: runtimeFiles,
        });
  const [runtimeResult, outputsResult] = await Promise.allSettled([runtimePending, materializeDevelopmentOutputs(input)]);
  if (runtimeResult.status === 'rejected') {
    if (outputsResult.status === 'rejected')
      throw new AggregateError([runtimeResult.reason, outputsResult.reason], 'runtime and development output preparation failed');
    throw runtimeResult.reason;
  }
  if (outputsResult.status === 'rejected') throw outputsResult.reason;
  const runtime = runtimeResult.value;
  if (runtime.root !== input.layout.stableRuntimeRoot || runtime.inventoryDigest !== runtimeContract.inventoryDigest) {
    throw invalid('stable runtime destination or inventory diverged');
  }

  return Object.freeze({
    ...outputsResult.value,
    stableRuntime: {
      root: runtime.root,
      entrypointRelative: runtimeContract.entrypointRelative,
      inventoryDigest: runtime.inventoryDigest,
      nodeVersion: input.nodeVersion,
      platform: input.platform,
      arch: input.arch,
    },
    runtimeInventory: runtimeContract.inventory,
    runtimeInventoryBytes: runtimeContract.inventoryBytes,
  });
}

/** Independent files stay under the same INSTALL preparation and publication owners. */
async function materializeDevelopmentOutputs(input: DevelopmentInstallArtifactsInput) {
  const launcherSource = readUtf8RegularFileNoFollow(input.stableLauncherSourcePath, 192 * 1024);
  const launcherParentPath = join(input.layout.controlRoot, 'launcher');
  if (input.preparedParents === undefined) secureNativeFiles.ensureOwnerOnlyDirectory(launcherParentPath);
  const launcherParent =
    input.preparedParents === undefined ? undefined : ownerOnlyDirectoryIdentity(launcherParentPath, invalid, input.preparedParents.launcher);
  materializeStableLauncher({
    path: input.layout.stableLauncherPath,
    content: launcherSource.content,
    existing: input.existingStableLauncher,
    expectedParent: launcherParent === undefined ? undefined : { dev: BigInt(launcherParent.dev), ino: BigInt(launcherParent.ino) },
  });
  fsyncDirectory(join(input.layout.controlRoot, 'launcher'));
  const launcher = readUtf8RegularFileNoFollow(input.layout.stableLauncherPath, 192 * 1024);
  const materializedLauncherDigest = launcherDigest(launcher.content);

  const executableFiles = sourceFiles(input.executableSourceRoot, developmentExecutablePaths());
  const executableContract = developmentExecutableContract({
    platform: input.platform,
    arch: input.arch,
    files: executableFiles,
  });
  const executable = await materializeArtifactRoot({
    parentRoot: join(input.layout.generationsRoot, 'executable'),
    expectedParent: input.preparedParents?.executable,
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
    copySecurity: canonicalArtifactSecurityPlatformPolicy.artifactCopy,
    platform: input.platform,
    acceptExisting: true,
  });
  if (executable.inventoryDigest !== executableContract.executableInventoryDigest) {
    throw invalid('executable generation inventory diverged');
  }
  const entrypoint = executableFiles.find(({ path }) => path === 'core/main.mjs');
  if (entrypoint === undefined) throw invalid('executable entrypoint is absent');
  const externalAssets = await materializeExternalAssets({
    layout: input.layout,
    sourceRoot: join(input.executableSourceRoot, 'agent-assets'),
    expectedParent: input.preparedParents?.control,
    platform: input.platform,
  });
  return Object.freeze({
    stableLauncher: {
      path: input.layout.stableLauncherPath,
      digest: materializedLauncherDigest,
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
  });
}
