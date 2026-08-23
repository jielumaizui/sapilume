import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import { walkArtifactFilesV1 } from './artifact-tree.js';
import { parseArtifactPathV1, verifyRootIdentityV1 } from './fs-target-discipline.js';
import { developmentExecutableContract, developmentExecutablePaths } from './development-executable-contract.js';
import type { InstallLayout } from './install-layout.js';
import type { CurrentInstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import { stableRuntimeContract } from './stable-runtime-contract.js';

const invalid = (detail: string): Error => new Error(`INSTALLED_ARTIFACT_ATTESTATION_INVALID: ${detail}`);

/** Reconstructs every immutable runtime/executable fact without starting either binary. */
export function attestInstalledArtifacts(layout: InstallLayout, payload: CurrentInstallationLifecyclePayload): void {
  if (payload.launcherControl.installationState.mode !== 'ACTIVE') throw invalid('active installation is required');
  const pair = payload.launcherControl.installationState.activePair;
  const launcher = readUtf8RegularFileNoFollow(layout.stableLauncherPath, 1024 * 1024);
  if (
    payload.launcherControl.stableLauncher.path !== layout.stableLauncherPath ||
    createHash('sha256').update(Buffer.from(launcher.content, 'utf8')).digest('hex') !== payload.launcherControl.stableLauncher.digest
  ) {
    throw invalid('stable launcher bytes differ from the store');
  }

  const runtime = payload.launcherControl.stableRuntime;
  if (runtime.root !== layout.stableRuntimeRoot || runtime.entrypointRelative !== (runtime.platform === 'win32' ? 'node.exe' : 'bin/node')) {
    throw invalid('stable runtime topology differs from the layout');
  }
  const runtimeEntry = parseArtifactPathV1(runtime.entrypointRelative, invalid);
  const runtimeFiles = walkArtifactFilesV1({
    root: runtime.root,
    invalid,
    executablePaths: new Set([runtimeEntry.pathComparisonKey]),
  });
  const runtimeContract = stableRuntimeContract({
    nodeVersion: runtime.nodeVersion,
    platform: runtime.platform,
    arch: runtime.arch,
    files: runtimeFiles,
  });
  if (runtimeContract.inventoryDigest !== runtime.inventoryDigest) throw invalid('stable runtime inventory differs from the store');

  if (
    pair.executableRoot !== join(layout.generationsRoot, 'executable', pair.executableGenerationId) ||
    pair.dataDir !== join(layout.generationsRoot, 'data', pair.dataGenerationId) ||
    basename(pair.executableRoot) !== pair.executableGenerationId ||
    basename(pair.dataDir) !== pair.dataGenerationId
  ) {
    throw invalid('active pair topology differs from the lifecycle roots');
  }
  verifyRootIdentityV1(pair.executableRoot, pair.executableRootIdentity, invalid, pair.platform);
  verifyRootIdentityV1(pair.dataDir, pair.dataDirIdentity, invalid, pair.platform);
  parseArtifactPathV1(pair.entrypointRelative, invalid);
  parseArtifactPathV1(pair.uiRootRelative, invalid);
  const executableFiles = walkArtifactFilesV1({
    root: pair.executableRoot,
    invalid,
    executablePaths: developmentExecutablePaths(),
  });
  const executable = developmentExecutableContract({
    platform: pair.platform,
    arch: pair.arch,
    files: executableFiles,
  });
  const entry = executableFiles.find(({ path }) => path === pair.entrypointRelative);
  if (
    entry?.sha256 !== pair.entrypointDigest ||
    executable.buildIdentity !== pair.buildIdentity ||
    executable.executableInventoryDigest !== pair.executableInventoryDigest
  ) {
    throw invalid('active executable inventory differs from the stored pair');
  }
}
