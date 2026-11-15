import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { walkArtifactFilesV1WithOpen } from './artifact-tree-base.js';
import { developmentExecutableContract, developmentExecutablePaths } from './development-executable-contract.js';
import { parseArtifactPathV1, rootIdentityV1, samePersistentRootIdentityV1, verifyRootIdentityV1 } from './fs-target-discipline.js';
import type { InstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import { type CoreAllocationPolicy, coreAllocationPolicy } from './stable-core-allocation-policy.js';
import { stableRuntimeContract } from './stable-runtime-contract.js';

type LauncherControl = InstallationLifecyclePayload['launcherControl'];
type ActivePair = Extract<LauncherControl['installationState'], { mode: 'ACTIVE' }>['activePair'];

export class StableLauncherArtifactInvalid extends Error {
  readonly code = 'STABLE_LAUNCHER_ARTIFACT_INVALID';
  constructor(detail: string) {
    super(`Sapilume stable launcher artifact is invalid: ${detail}`);
    this.name = 'StableLauncherArtifactInvalid';
  }
}

const invalid = (detail: string): StableLauncherArtifactInvalid => new StableLauncherArtifactInvalid(detail);

function openBootstrapRegularFile(path: string): number {
  return openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
}

function hashRegularFile(path: string): string {
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) throw invalid('artifact is not a single-link regular file');
  // Native code cannot be loaded until this initial executable-generation
  // attestation succeeds. Owner-only roots plus descriptor identity are the
  // bootstrap boundary; post-bootstrap Core opens use the native reparse guard.
  const hash = createHash('sha256');
  const descriptor = openBootstrapRegularFile(path);
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size || opened.mtimeNs !== before.mtimeNs) {
      throw invalid('artifact identity changed before hashing');
    }
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const bytes = readSync(descriptor, buffer);
      if (bytes === 0) break;
      hash.update(buffer.subarray(0, bytes));
    }
  } catch (error) {
    productionResourceCleanupPolicy.rethrow(error, 'launcher artifact hashing and close failed', [() => closeSync(descriptor)]);
  }
  closeSync(descriptor);
  const after = lstatSync(path, { bigint: true });
  if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.mtimeNs !== before.mtimeNs) {
    throw invalid('artifact identity changed during hashing');
  }
  return hash.digest('hex');
}

export function attestStableLaunchArtifacts(input: {
  readonly installationRoot: string;
  readonly launcherPath: string;
  readonly control: LauncherControl;
  readonly pair: ActivePair;
}): CoreAllocationPolicy {
  const controlRoot = join(input.installationRoot, 'control');
  const launcherPath = realpathSync.native(input.launcherPath);
  if (
    launcherPath !== realpathSync.native(input.control.stableLauncher.path) ||
    input.control.stableLauncher.path !== join(controlRoot, 'launcher', 'sapilume-stable-launcher.cjs') ||
    hashRegularFile(launcherPath) !== input.control.stableLauncher.digest
  ) {
    throw invalid('stable launcher path or digest does not match the store');
  }

  const runtime = input.control.stableRuntime;
  if (runtime.platform !== process.platform || runtime.arch !== process.arch || runtime.nodeVersion !== process.versions.node) {
    throw invalid('stable runtime process identity does not match the store');
  }
  if (runtime.root !== join(controlRoot, 'runtime', `node-${runtime.nodeVersion}-${runtime.platform}-${runtime.arch}`)) {
    throw invalid('stable runtime topology does not match the installation root');
  }
  const runtimeEntry = parseArtifactPathV1(runtime.entrypointRelative, invalid);
  const runtimeExecutable = join(runtime.root, ...runtimeEntry.components);
  if (realpathSync.native(process.execPath) !== realpathSync.native(runtimeExecutable)) {
    throw invalid('stable launcher is not running from the stored runtime');
  }
  const runtimeFiles = walkArtifactFilesV1WithOpen(
    {
      root: runtime.root,
      invalid,
      executablePaths: new Set([runtimeEntry.pathComparisonKey]),
    },
    openBootstrapRegularFile,
  );
  const runtimeContract = stableRuntimeContract({
    nodeVersion: runtime.nodeVersion,
    platform: runtime.platform,
    arch: runtime.arch,
    files: runtimeFiles,
  });
  if (runtimeContract.entrypointRelative !== runtime.entrypointRelative || runtimeContract.inventoryDigest !== runtime.inventoryDigest) {
    throw invalid('stable runtime inventory does not match the store');
  }

  if (
    input.pair.platform !== process.platform ||
    input.pair.arch !== process.arch ||
    basename(input.pair.executableRoot) !== input.pair.executableGenerationId ||
    basename(input.pair.dataDir) !== input.pair.dataGenerationId ||
    input.pair.executableRoot !== join(input.installationRoot, 'generations', 'executable', input.pair.executableGenerationId) ||
    input.pair.dataDir !== join(input.installationRoot, 'generations', 'data', input.pair.dataGenerationId)
  ) {
    throw invalid('active pair topology does not match the installation root');
  }
  verifyRootIdentityV1(input.pair.executableRoot, input.pair.executableRootIdentity, invalid, input.pair.platform);
  verifyRootIdentityV1(input.pair.dataDir, input.pair.dataDirIdentity, invalid, input.pair.platform);
  const entrypoint = parseArtifactPathV1(input.pair.entrypointRelative, invalid);
  const uiRoot = parseArtifactPathV1(input.pair.uiRootRelative, invalid);
  if (
    entrypoint.pathComparisonKey === uiRoot.pathComparisonKey ||
    entrypoint.pathComparisonKey.startsWith(`${uiRoot.pathComparisonKey}/`) ||
    uiRoot.pathComparisonKey.startsWith(`${entrypoint.pathComparisonKey}/`)
  ) {
    throw invalid('Core entrypoint and UI root collide');
  }
  const executableFiles = walkArtifactFilesV1WithOpen(
    { root: input.pair.executableRoot, invalid, executablePaths: developmentExecutablePaths() },
    openBootstrapRegularFile,
  );
  const executableContract = developmentExecutableContract({
    platform: input.pair.platform,
    arch: input.pair.arch,
    files: executableFiles,
  });
  const entry = executableFiles.find(({ path }) => path === input.pair.entrypointRelative);
  if (
    entry === undefined ||
    entry.sha256 !== input.pair.entrypointDigest ||
    executableContract.buildIdentity !== input.pair.buildIdentity ||
    executableContract.executableInventoryDigest !== input.pair.executableInventoryDigest
  ) {
    throw invalid('active executable inventory does not match the stored pair');
  }
  if (!samePersistentRootIdentityV1(rootIdentityV1(input.pair.executableRoot, invalid, input.pair.platform), input.pair.executableRootIdentity)) {
    throw invalid('active executable root changed during attestation');
  }
  if (!samePersistentRootIdentityV1(rootIdentityV1(input.pair.dataDir, invalid, input.pair.platform), input.pair.dataDirIdentity)) {
    throw invalid('active data root changed during attestation');
  }
  return coreAllocationPolicy(executableFiles, input.pair.platform);
}
