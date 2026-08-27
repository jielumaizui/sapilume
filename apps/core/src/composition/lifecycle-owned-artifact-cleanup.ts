import { existsSync, lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { removeUtf8RegularFileIfMissingOrExact, sealWindowsOwnerOnlyPath } from '@sapilume/agent-connector-bridge/safe-files';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { removeOwnedArtifactTree } from './artifact-materializer.js';
import { walkArtifactFilesV1 } from './artifact-tree.js';
import { developmentExecutableContract, developmentExecutablePaths } from './development-executable-contract.js';
import { directoryIdentity, ownerOnlyDirectoryIdentity, verifyRootIdentityV1, type RootIdentityV1 } from './fs-target-discipline.js';
import type { InstallLayout } from './install-layout.js';
import type { ActivePair, InstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import { cleanupEmptyPortableScratchRoot } from './portable-scratch-discipline.js';
import { stableRuntimeContract, stableRuntimeExecutablePaths } from './stable-runtime-contract.js';

const invalid = (detail: string): Error => new Error(`LIFECYCLE_OWNED_ARTIFACT_CLEANUP_INVALID: ${detail}`);

function removeRoot(path: string, parentPath: string): void {
  if (!existsSync(path)) return;
  removeOwnedArtifactTree(ownerOnlyDirectoryIdentity(path, invalid), directoryIdentity(parentPath, invalid));
}

export function removeLifecycleExecutable(pair: ActivePair, expectedInventory: Uint8Array, layout: Pick<InstallLayout, 'generationsRoot'>): void {
  if (!existsSync(pair.executableRoot)) return;
  verifyRootIdentityV1(pair.executableRoot, pair.executableRootIdentity, invalid);
  const actual = developmentExecutableContract({
    platform: pair.platform,
    arch: pair.arch,
    files: walkArtifactFilesV1({ root: pair.executableRoot, invalid, executablePaths: developmentExecutablePaths() }),
  }).inventoryBytes;
  if (!Buffer.from(expectedInventory).equals(actual)) throw invalid('executable inventory drifted before cleanup');
  removeRoot(pair.executableRoot, join(layout.generationsRoot, 'executable'));
}

export function removeLifecycleDataGeneration(pair: ActivePair, layout: Pick<InstallLayout, 'generationsRoot'>): void {
  if (!existsSync(pair.dataDir)) return;
  verifyRootIdentityV1(pair.dataDir, pair.dataDirIdentity, invalid);
  if (process.platform === 'win32') {
    // SQLite creates the -wal/-shm journals itself, so they never carry the
    // protected DACL that lifecycle cleanup requires on Windows. The parent
    // is already verified as the owned generation root above; adopt exactly
    // the two deterministic sidecars of the bound database before the tree
    // walk, so crash residue stays cleanable without weakening the guard for
    // any other member.
    for (const sidecar of ['sapilume.db-wal', 'sapilume.db-shm']) {
      const sidecarPath = join(pair.dataDir, sidecar);
      if (!existsSync(sidecarPath)) continue;
      // Only ever adopt the database's own single-link journals: a foreign
      // hard link under this name must fail closed instead of being sealed
      // (sealing would rewrite the DACL of a shared foreign inode).
      const sidecarStat = lstatSync(sidecarPath);
      if (!sidecarStat.isFile() || sidecarStat.nlink !== 1) throw invalid('SQLite sidecar is not a single-link regular file');
      sealWindowsOwnerOnlyPath(sidecarPath, false);
    }
  }
  cleanupEmptyPortableScratchRoot(pair.dataDir, invalid);
  removeRoot(pair.dataDir, join(layout.generationsRoot, 'data'));
}

export function removeLifecycleStableRuntime(stable: InstallationLifecyclePayload['launcherControl']['stableRuntime'], expectedInventory: Uint8Array): void {
  if (!existsSync(stable.root)) return;
  const actual = stableRuntimeContract({
    nodeVersion: stable.nodeVersion,
    platform: stable.platform,
    arch: stable.arch,
    files: walkArtifactFilesV1({ root: stable.root, invalid, executablePaths: stableRuntimeExecutablePaths(stable.platform) }),
  }).inventoryBytes;
  if (!Buffer.from(expectedInventory).equals(actual)) throw invalid('stable runtime inventory drifted before cleanup');
  removeRoot(stable.root, dirname(stable.root));
}

export function removeLifecycleStableLauncher(path: string, expectedBytes: Uint8Array): void {
  removeUtf8RegularFileIfMissingOrExact(path, Buffer.from(expectedBytes).toString('utf8'));
}

export function removeLifecycleManagedOutputs(layout: InstallLayout, expectedInventory: Uint8Array): void {
  if (!existsSync(layout.managedOutputRoot)) return;
  const parsed = parseCanonicalJsonScj1(Buffer.from(expectedInventory).toString('utf8'), invalid);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid('managed inventory is invalid');
  const value = parsed as Record<string, unknown>;
  if (
    value['schema'] !== 'LEGACY_MANAGED_OUTPUT_INVENTORY_V1' ||
    !Array.isArray(value['files']) ||
    canonicalJsonScj1(walkArtifactFilesV1({ root: layout.managedOutputRoot, invalid, maximumTotalBytes: 128 * 1024 ** 3 }), invalid) !==
      canonicalJsonScj1(value['files'], invalid)
  ) {
    throw invalid('managed output inventory drifted before cleanup');
  }
  removeRoot(layout.managedOutputRoot, layout.installationRoot);
}

export function assertRootIdentity(path: string, identity: RootIdentityV1): void {
  verifyRootIdentityV1(path, identity, invalid);
}
