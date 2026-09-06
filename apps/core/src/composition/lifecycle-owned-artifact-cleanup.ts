import { existsSync, lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { removeUtf8RegularFileIfMissingOrExact, sealWindowsOwnerOnlyPath } from '@sapilume/agent-connector-bridge/safe-files';
import { WINDOWS_SQLITE_SIDECAR_SUFFIXES } from '../adapters/sqlite/windows-sqlite-physical-files.js';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { removeAuthorizedArtifactTree, removeOwnedArtifactTree, type AuthorizedArtifactTreeDeletionProgress } from './artifact-materializer.js';
import type { ArtifactFileV1 } from './artifact-tree.js';
import { developmentExecutableContract } from './development-executable-contract.js';
import { directoryIdentity, ownerOnlyDirectoryIdentity, verifyRootIdentityV1, type RootIdentityV1 } from './fs-target-discipline.js';
import type { InstallLayout } from './install-layout.js';
import type { ActivePair, InstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import { cleanupEmptyPortableScratchRoot } from './portable-scratch-discipline.js';
import { stableRuntimeContract } from './stable-runtime-contract.js';

const invalid = (detail: string): Error => new Error(`LIFECYCLE_OWNED_ARTIFACT_CLEANUP_INVALID: ${detail}`);

function removeRoot(path: string, parentPath: string): void {
  if (!existsSync(path)) return;
  removeOwnedArtifactTree(ownerOnlyDirectoryIdentity(path, invalid), directoryIdentity(parentPath, invalid));
}

function transientProgress(progress?: AuthorizedArtifactTreeDeletionProgress): AuthorizedArtifactTreeDeletionProgress {
  return progress ?? { nextOrdinal: 0, checkpoint: () => undefined };
}

function inventoryFiles(expectedInventory: Uint8Array, expectedSchema: string): readonly ArtifactFileV1[] {
  const parsed = parseCanonicalJsonScj1(Buffer.from(expectedInventory).toString('utf8'), invalid);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid('artifact inventory is invalid');
  const value = parsed as Record<string, unknown>;
  if (value['schema'] !== expectedSchema || !Array.isArray(value['files'])) throw invalid('artifact inventory schema is invalid');
  return value['files'] as ArtifactFileV1[];
}

export function removeLifecycleExecutable(
  pair: ActivePair,
  expectedInventory: Uint8Array,
  layout: Pick<InstallLayout, 'generationsRoot'>,
  progress?: AuthorizedArtifactTreeDeletionProgress,
): void {
  const files = inventoryFiles(expectedInventory, 'SAPILUME_EXECUTABLE_GENERATION_V1');
  const authorized = developmentExecutableContract({
    platform: pair.platform,
    arch: pair.arch,
    files,
  }).inventoryBytes;
  if (!Buffer.from(expectedInventory).equals(authorized)) throw invalid('executable deletion inventory is invalid');
  const root = existsSync(pair.executableRoot)
    ? (verifyRootIdentityV1(pair.executableRoot, pair.executableRootIdentity, invalid), ownerOnlyDirectoryIdentity(pair.executableRoot, invalid))
    : {
        path: pair.executableRoot,
        dev: BigInt(pair.executableRootIdentity.deviceIdDecimal),
        ino: BigInt(pair.executableRootIdentity.inodeDecimal),
      };
  removeAuthorizedArtifactTree(root, directoryIdentity(join(layout.generationsRoot, 'executable'), invalid), files, transientProgress(progress));
}

export function removeLifecycleDataGeneration(pair: ActivePair, layout: Pick<InstallLayout, 'generationsRoot'>): void {
  if (!existsSync(pair.dataDir)) return;
  verifyRootIdentityV1(pair.dataDir, pair.dataDirIdentity, invalid);
  if (process.platform === 'win32') {
    // SQLite creates its journals after the protected generation root exists,
    // so adopt only the bound database's single-link sidecars before removal.
    const databasePath = join(pair.dataDir, 'sapilume.db');
    runAllCleanups(
      'Windows SQLite sidecar security cleanup failed',
      WINDOWS_SQLITE_SIDECAR_SUFFIXES.map((suffix) => () => {
        const sidecarPath = `${databasePath}${suffix}`;
        if (!existsSync(sidecarPath)) return;
        const sidecarStat = lstatSync(sidecarPath);
        if (!sidecarStat.isFile() || sidecarStat.nlink !== 1) throw invalid('SQLite sidecar is not a single-link regular file');
        sealWindowsOwnerOnlyPath(sidecarPath, false);
      }),
    );
  }
  cleanupEmptyPortableScratchRoot(pair.dataDir, invalid);
  removeRoot(pair.dataDir, join(layout.generationsRoot, 'data'));
}

export function removeLifecycleStableRuntime(
  stable: InstallationLifecyclePayload['launcherControl']['stableRuntime'],
  expectedInventory: Uint8Array,
  progress?: AuthorizedArtifactTreeDeletionProgress,
): void {
  const files = inventoryFiles(expectedInventory, 'SAPILUME_RUNTIME_INVENTORY_V1');
  const authorized = stableRuntimeContract({
    nodeVersion: stable.nodeVersion,
    platform: stable.platform,
    arch: stable.arch,
    files,
  }).inventoryBytes;
  if (!Buffer.from(expectedInventory).equals(authorized)) throw invalid('stable runtime deletion inventory is invalid');
  const root = existsSync(stable.root) ? ownerOnlyDirectoryIdentity(stable.root, invalid) : { path: stable.root, dev: 0n, ino: 0n };
  removeAuthorizedArtifactTree(root, directoryIdentity(dirname(stable.root), invalid), files, transientProgress(progress));
}

export function removeLifecycleStableLauncher(path: string, expectedBytes: Uint8Array): void {
  removeUtf8RegularFileIfMissingOrExact(path, Buffer.from(expectedBytes).toString('utf8'));
}

export function removeLifecycleManagedOutputs(layout: InstallLayout, expectedInventory: Uint8Array, progress?: AuthorizedArtifactTreeDeletionProgress): void {
  const parsed = parseCanonicalJsonScj1(Buffer.from(expectedInventory).toString('utf8'), invalid);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid('managed inventory is invalid');
  const value = parsed as Record<string, unknown>;
  if (value['schema'] !== 'LEGACY_MANAGED_OUTPUT_INVENTORY_V1' || !Array.isArray(value['files'])) throw invalid('managed output inventory is invalid');
  const files = value['files'] as ArtifactFileV1[];
  if (canonicalJsonScj1({ schema: 'LEGACY_MANAGED_OUTPUT_INVENTORY_V1', files }, invalid) !== Buffer.from(expectedInventory).toString('utf8')) {
    throw invalid('managed output deletion inventory is invalid');
  }
  const root = existsSync(layout.managedOutputRoot)
    ? ownerOnlyDirectoryIdentity(layout.managedOutputRoot, invalid)
    : { path: layout.managedOutputRoot, dev: 0n, ino: 0n };
  removeAuthorizedArtifactTree(root, directoryIdentity(layout.installationRoot, invalid), files, transientProgress(progress));
}

export function assertRootIdentity(path: string, identity: RootIdentityV1): void {
  verifyRootIdentityV1(path, identity, invalid);
}
