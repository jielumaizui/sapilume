import { join } from 'node:path';
import { type ArtifactMaterializerFile, type MaterializedArtifactRoot, materializeArtifactRoot } from './artifact-materializer.js';
import { ArtifactMaterializationRetirementPending } from './artifact-materialization-retirement.js';
import { canonicalArtifactSecurityPlatformPolicy } from './artifact-security-platform-policy.js';
import { runBoundedChildProcess } from './bounded-child-process.js';
import { type RootIdentityV1, parseArtifactPathV1 } from './fs-target-discipline.js';
import { inspectMacosRuntimeDependencies } from './runtime-dependency-inspector.js';
import { stableRuntimeContract } from './stable-runtime-contract.js';

export async function attestStableRuntime(input: {
  readonly root: string;
  readonly entrypointRelative: string;
  readonly nodeVersion: string;
  readonly platform: 'darwin' | 'win32';
  readonly inventoryPaths: ReadonlySet<string>;
}): Promise<void> {
  const executablePath = join(input.root, ...input.entrypointRelative.split('/'));
  if (input.platform === 'darwin') {
    inspectMacosRuntimeDependencies({ runtimeRoot: input.root, executablePath, inventoryPaths: input.inventoryPaths });
  }
  const environment = { HOME: input.root, PATH: '', NODE_PATH: '', TMPDIR: input.root };
  const probe = async (args: readonly string[], failureCode: string): Promise<string> => {
    const result = await runBoundedChildProcess({
      command: executablePath,
      arguments: args,
      cwd: input.root,
      environment,
      stdin: null,
      deadlineMs: 10_000,
      stdoutLimitBytes: 1024 * 1024,
      stderrLimitBytes: 1024 * 1024,
      terminationConfirmationMs: 5_000,
      retainOnUnconfirmedTermination: true,
    });
    if (result.status === 'TERMINATION_UNCONFIRMED') {
      throw new ArtifactMaterializationRetirementPending(result.settlement, new Error(failureCode, { cause: result.terminationRequestFailure }));
    }
    if (result.status !== 'COMPLETED' || result.exitCode !== 0 || result.signal !== null) throw new Error(failureCode);
    return result.stdout.toString('utf8');
  };
  const version = await probe(['--version'], 'RUNTIME_NODE_VERSION_ATTESTATION_FAILED');
  if (version.trim() !== `v${input.nodeVersion}`) throw new Error('RUNTIME_NODE_VERSION_ATTESTATION_FAILED');
  const child = await probe(['-e', 'process.stdout.write("SAPILUME_RUNTIME_CHILD_V1")'], 'RUNTIME_NODE_CHILD_ATTESTATION_FAILED');
  if (child !== 'SAPILUME_RUNTIME_CHILD_V1') throw new Error('RUNTIME_NODE_CHILD_ATTESTATION_FAILED');
}

export async function materializeStableRuntime(input: {
  readonly parentRoot: string;
  readonly expectedParent?: RootIdentityV1 | undefined;
  readonly destinationLeaf: string;
  readonly nodeVersion: string;
  readonly platform: 'darwin' | 'win32';
  readonly arch: 'x64' | 'arm64';
  readonly files: readonly ArtifactMaterializerFile[];
}): Promise<MaterializedArtifactRoot> {
  const contract = stableRuntimeContract(input);
  const inventoryPaths = new Set(input.files.map(({ path }) => parseArtifactPathV1(path, (detail) => new Error(detail)).pathComparisonKey));
  const materialized = await materializeArtifactRoot({
    parentRoot: input.parentRoot,
    expectedParent: input.expectedParent,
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
