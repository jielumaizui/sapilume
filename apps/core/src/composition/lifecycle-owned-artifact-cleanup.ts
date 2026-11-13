import { existsSync, lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { removeUtf8RegularFileIfMissingOrExact, sealWindowsOwnerOnlyPath } from '@sapilume/agent-connector-bridge/safe-files';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { WINDOWS_SQLITE_SIDECAR_SUFFIXES } from '../adapters/sqlite/windows-sqlite-physical-files.js';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { removeAuthorizedArtifactTree, removeOwnedArtifactTree, type AuthorizedArtifactTreeDeletionProgress } from './artifact-materializer.js';
import type { ArtifactFileV1 } from './artifact-tree.js';
import { developmentExecutableContract } from './development-executable-contract.js';
import {
  type DirectoryIdentity,
  directoryIdentity,
  ownerOnlyDirectoryIdentity,
  samePersistentRootIdentityV1,
  verifyRootIdentityV1,
} from './fs-target-discipline.js';
import { installContainerPath, installLogPath, type InstallLayout } from './install-layout.js';
import { type InstallContainerKey, type InstallContainerState, type InstallInitialLogState } from './installation-owned-preparation-contract.js';
import type { ActivePair, InstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import { cleanupEmptyPortableScratchRoot } from './portable-scratch-discipline.js';
import { stableRuntimeContract } from './stable-runtime-contract.js';

const invalid = (detail: string): Error => new Error(`LIFECYCLE_OWNED_ARTIFACT_CLEANUP_INVALID: ${detail}`);

function probeContainer(path: string) {
  try {
    return secureNativeFiles.describeDirectory(path, true);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** A missing parent is accepted only for the caller's verified owned container. */
function cleanupParent(path: string, owned?: InstallContainerState): DirectoryIdentity | null {
  if (owned === undefined) return directoryIdentity(path, invalid);
  return probeContainer(path) === null ? null : ownerOnlyDirectoryIdentity(path, invalid, owned.identity);
}

/** Proves existing identities and the bounded missing-ancestor chain before INSTALL cleanup. */
export function inspectInstallOwnedContainers(layout: InstallLayout, containers: readonly InstallContainerState[]): void {
  const missing = new Set<InstallContainerKey>();
  for (const container of containers) {
    const path = installContainerPath(layout, container.key);
    const parentPath = dirname(path);
    const generation = containers.find(({ key }) => key === 'GENERATIONS');
    if ((container.key === 'EXECUTABLE_PARENT' || container.key === 'DATA_PARENT') && missing.has('GENERATIONS')) {
      if (generation === undefined || !samePersistentRootIdentityV1(generation.identity, container.parentIdentity) || probeContainer(path) !== null) {
        throw invalid('missing INSTALL ancestor is not owned');
      }
    } else {
      verifyRootIdentityV1(parentPath, container.parentIdentity, invalid);
    }
    if (probeContainer(path) === null) missing.add(container.key);
    else ownerOnlyDirectoryIdentity(path, invalid, container.identity);
  }
}

/** Fixed containers have empty-only, identity-bound deletion rights. */
export function removeInstallOwnedContainer(layout: InstallLayout, container: InstallContainerState): void {
  const path = installContainerPath(layout, container.key);
  if (probeContainer(path) === null) return;
  const child = ownerOnlyDirectoryIdentity(path, invalid, container.identity);
  const expectedParent = verifyRootIdentityV1(dirname(path), container.parentIdentity, invalid);
  if (secureNativeFiles.ownerOnlyDirectoryEntries(path, 1).length !== 0) throw invalid(`owned ${container.key} container is not empty`);
  secureNativeFiles.removeOwnerOnlyDirectory(
    path,
    BigInt(child.dev),
    BigInt(child.ino),
    BigInt(expectedParent.deviceIdDecimal),
    BigInt(expectedParent.inodeDecimal),
  );
}

/** Only the initial inode may be removed at current or prev; a later log is retained. */
export function removeInstallInitialLog(layout: InstallLayout, log: InstallInitialLogState, ownedLogsParent: InstallContainerState | undefined): void {
  const parentPath = installContainerPath(layout, 'LOGS_PARENT');
  if (probeContainer(parentPath) === null) {
    if (ownedLogsParent === undefined || !samePersistentRootIdentityV1(ownedLogsParent.identity, log.logsRootIdentity)) {
      throw invalid('initial log parent disappeared without ownership');
    }
    return;
  }
  ownerOnlyDirectoryIdentity(parentPath, invalid, log.logsRootIdentity);
  let unknown = false;
  for (const path of [installLogPath(layout, log.stream), `${installLogPath(layout, log.stream)}.prev`]) {
    let file: ReturnType<typeof secureNativeFiles.describeOwnerOnlyRegularFile>;
    try {
      file = secureNativeFiles.describeOwnerOnlyRegularFile(path, true);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (file.ino.toString() !== log.fileIdentity.inodeDecimal) {
      unknown = true;
      continue;
    }
    ownerOnlyDirectoryIdentity(parentPath, invalid, log.logsRootIdentity);
    secureNativeFiles.removeOwnerOnlyArtifactRegularFile(path, file.dev, file.ino, file.size, file.mtimeNs, file.changeNs, false);
  }
  secureNativeFiles.syncDirectory(parentPath);
  if (unknown) throw invalid('later log content remains outside INSTALL ownership');
}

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
  ownedParent?: InstallContainerState,
): void {
  if (ownedParent !== undefined && ownedParent.key !== 'EXECUTABLE_PARENT') throw invalid('executable parent ownership kind differs');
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
  const parent = cleanupParent(join(layout.generationsRoot, 'executable'), ownedParent);
  if (parent === null) {
    if (existsSync(pair.executableRoot)) throw invalid('executable exists under a removed owned parent');
    return;
  }
  removeAuthorizedArtifactTree(root, parent, files, transientProgress(progress));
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
  ownedParent?: InstallContainerState,
): void {
  if (ownedParent !== undefined && ownedParent.key !== 'RUNTIME_PARENT') throw invalid('runtime parent ownership kind differs');
  const files = inventoryFiles(expectedInventory, 'SAPILUME_RUNTIME_INVENTORY_V1');
  const authorized = stableRuntimeContract({
    nodeVersion: stable.nodeVersion,
    platform: stable.platform,
    arch: stable.arch,
    files,
  }).inventoryBytes;
  if (!Buffer.from(expectedInventory).equals(authorized)) throw invalid('stable runtime deletion inventory is invalid');
  const root = existsSync(stable.root) ? ownerOnlyDirectoryIdentity(stable.root, invalid) : { path: stable.root, dev: 0n, ino: 0n };
  const parent = cleanupParent(dirname(stable.root), ownedParent);
  if (parent === null) {
    if (existsSync(stable.root)) throw invalid('runtime exists under a removed owned parent');
    return;
  }
  removeAuthorizedArtifactTree(root, parent, files, transientProgress(progress));
}

export function removeLifecycleStableLauncher(path: string, expectedBytes: Uint8Array, ownedParent?: InstallContainerState): void {
  if (ownedParent !== undefined && ownedParent.key !== 'LAUNCHER_PARENT') throw invalid('launcher parent ownership kind differs');
  const parent = ownedParent === undefined ? undefined : cleanupParent(dirname(path), ownedParent);
  if (parent === null) {
    if (existsSync(path)) throw invalid('launcher exists under a removed owned parent');
    return;
  }
  removeUtf8RegularFileIfMissingOrExact(
    path,
    Buffer.from(expectedBytes).toString('utf8'),
    parent === undefined ? undefined : { dev: BigInt(parent.dev), ino: BigInt(parent.ino) },
  );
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
