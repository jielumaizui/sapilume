import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { type ArtifactMaterializerFile, type MaterializedArtifactRoot, materializeArtifactRoot } from './artifact-materializer.js';
import { canonicalArtifactSecurityPlatformPolicy } from './artifact-security-platform-policy.js';
import { parseArtifactPathV1 } from './fs-target-discipline.js';
import { inspectMacosRuntimeDependencies } from './runtime-dependency-inspector.js';
import { stableRuntimeContract } from './stable-runtime-contract.js';

export function attestStableRuntime(input: {
  readonly root: string;
  readonly entrypointRelative: string;
  readonly nodeVersion: string;
  readonly platform: 'darwin' | 'win32';
  readonly inventoryPaths: ReadonlySet<string>;
}): void {
  const executablePath = join(input.root, ...input.entrypointRelative.split('/'));
  if (input.platform === 'darwin') {
    inspectMacosRuntimeDependencies({ runtimeRoot: input.root, executablePath, inventoryPaths: input.inventoryPaths });
  }
  const environment = { HOME: input.root, PATH: '', NODE_PATH: '', TMPDIR: input.root };
  const version = spawnSync(executablePath, ['--version'], {
    cwd: input.root,
    env: environment,
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (version.error !== undefined || version.status !== 0 || version.stdout.trim() !== `v${input.nodeVersion}`) {
    throw new Error('RUNTIME_NODE_VERSION_ATTESTATION_FAILED');
  }
  const child = spawnSync(executablePath, ['-e', 'process.stdout.write("SAPILUME_RUNTIME_CHILD_V1")'], {
    cwd: input.root,
    env: environment,
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (child.error !== undefined || child.status !== 0 || child.stdout !== 'SAPILUME_RUNTIME_CHILD_V1') {
    throw new Error('RUNTIME_NODE_CHILD_ATTESTATION_FAILED');
  }
}

export function materializeStableRuntime(input: {
  readonly parentRoot: string;
  readonly destinationLeaf: string;
  readonly nodeVersion: string;
  readonly platform: 'darwin' | 'win32';
  readonly arch: 'x64' | 'arm64';
  readonly files: readonly ArtifactMaterializerFile[];
}): MaterializedArtifactRoot {
  const contract = stableRuntimeContract(input);
  const inventoryPaths = new Set(input.files.map(({ path }) => parseArtifactPathV1(path, (detail) => new Error(detail)).pathComparisonKey));
  const materialized = materializeArtifactRoot({
    parentRoot: input.parentRoot,
    destinationLeaf: input.destinationLeaf,
    files: input.files,
    inventorySchema: 'SAPILUME_RUNTIME_INVENTORY_V1',
    inventoryFields: {
      nodeVersion: input.nodeVersion,
      platform: input.platform,
      arch: input.arch,
      entrypointRelative: contract.entrypointRelative,
    },
    copySecurity: canonicalArtifactSecurityPlatformPolicy.artifactCopy,
    platform: input.platform,
    acceptExisting: true,
    validateStaging: (root) =>
      attestStableRuntime({
        root,
        entrypointRelative: contract.entrypointRelative,
        nodeVersion: input.nodeVersion,
        platform: input.platform,
        inventoryPaths,
      }),
  });
  if (materialized.inventoryDigest !== contract.inventoryDigest) {
    throw new Error('RUNTIME_INVENTORY_CONTRACT_DIVERGED');
  }
  return materialized;
}
