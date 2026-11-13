import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createUtf8RegularFileIfMissingOrExact, readUtf8RegularFileNoFollow, removeUtf8RegularFileIfExact } from '@sapilume/agent-connector-bridge/safe-files';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import {
  type ArtifactMaterializerFile,
  materializeArtifactRoot,
  removeAuthorizedArtifactTree,
  type AuthorizedArtifactTreeDeletionProgress,
} from './artifact-materializer.js';
import { canonicalArtifactSecurityPlatformPolicy } from './artifact-security-platform-policy.js';
import { type ArtifactFileV1, walkArtifactFilesV1 } from './artifact-tree.js';
import {
  type RootIdentityV1,
  directoryIdentity,
  fsyncDirectory,
  ownerOnlyDirectoryIdentity,
  parseArtifactPathV1,
  verifyRootIdentityV1,
} from './fs-target-discipline.js';
import type { InstallLayout } from './install-layout.js';
import type { InstallationLifecyclePayload } from './installation-lifecycle-contract.js';

type ExternalAssets = NonNullable<InstallationLifecyclePayload['coordinatorPayload']['externalAssets']>;
const invalid = (detail: string): Error => new Error(`EXTERNAL_ASSET_INVENTORY_INVALID: ${detail}`);

function inventoryBytes(files: readonly { path: string; bytes: number; sha256: string; modeClass: string }[]): Buffer {
  return Buffer.from(canonicalJsonScj1({ schema: 'EXTERNAL_ASSET_INVENTORY_V1', files }, invalid), 'utf8');
}

function sourceFiles(root: string): ArtifactMaterializerFile[] {
  return walkArtifactFilesV1({ root, invalid, maximumFiles: 10_000, maximumTotalBytes: 1024 ** 3 }).map((file) => ({
    ...file,
    sourcePath: join(root, ...parseArtifactPathV1(file.path, invalid).components),
  }));
}

export async function materializeExternalAssets(input: {
  readonly layout: InstallLayout;
  readonly sourceRoot: string;
  readonly expectedParent?: RootIdentityV1 | undefined;
  readonly platform: 'darwin' | 'win32';
}): Promise<ExternalAssets> {
  const materialized = await materializeArtifactRoot({
    parentRoot: input.layout.controlRoot,
    expectedParent: input.expectedParent,
    destinationLeaf: 'agent-assets',
    files: sourceFiles(input.sourceRoot),
    inventorySchema: 'EXTERNAL_ASSET_INVENTORY_V1',
    inventoryFields: {},
    copySecurity: canonicalArtifactSecurityPlatformPolicy.artifactCopy,
    platform: input.platform,
    acceptExisting: true,
  });
  if (materialized.root !== input.layout.externalAssetsRoot) throw invalid('materialized root differs from the lifecycle layout');
  const bytes = inventoryBytes(materialized.files);
  const parent = input.expectedParent === undefined ? undefined : ownerOnlyDirectoryIdentity(input.layout.controlRoot, invalid, input.expectedParent);
  createUtf8RegularFileIfMissingOrExact(
    input.layout.externalAssetsInventoryPath,
    bytes.toString('utf8'),
    parent === undefined ? undefined : { dev: BigInt(parent.dev), ino: BigInt(parent.ino) },
  );
  fsyncDirectory(input.layout.controlRoot);
  const reopened = readUtf8RegularFileNoFollow(input.layout.externalAssetsInventoryPath, 64 * 1024 ** 2);
  if (!Buffer.from(reopened.content, 'utf8').equals(bytes)) throw invalid('inventory changed after publication');
  return Object.freeze({
    root: materialized.root,
    rootIdentity: materialized.rootIdentity,
    inventoryPath: input.layout.externalAssetsInventoryPath,
    inventoryBytes: bytes.length,
    inventoryDigest: createHash('sha256').update(bytes).digest('hex'),
  });
}

export function attestExternalAssets(descriptor: ExternalAssets, layout: InstallLayout): Buffer {
  if (descriptor.root !== layout.externalAssetsRoot || descriptor.inventoryPath !== layout.externalAssetsInventoryPath) {
    throw invalid('descriptor paths differ from the lifecycle layout');
  }
  verifyRootIdentityV1(descriptor.root, descriptor.rootIdentity, invalid);
  const files = walkArtifactFilesV1({
    root: descriptor.root,
    invalid,
    maximumFiles: 10_000,
    maximumTotalBytes: 1024 ** 3,
  });
  const expected = inventoryBytes(files);
  if (expected.length !== descriptor.inventoryBytes || createHash('sha256').update(expected).digest('hex') !== descriptor.inventoryDigest) {
    throw invalid('reconstructed inventory differs from the lifecycle descriptor');
  }
  const stored = readUtf8RegularFileNoFollow(descriptor.inventoryPath, descriptor.inventoryBytes);
  if (!Buffer.from(stored.content, 'utf8').equals(expected)) throw invalid('inventory file differs from the reconstructed tree');
  return expected;
}

/** Idempotent cleanup of the one store-bound asset root and its exact inventory. */
export function removeExternalAssets(
  descriptor: ExternalAssets,
  layout: InstallLayout,
  progress?: AuthorizedArtifactTreeDeletionProgress,
  expectedParent?: RootIdentityV1,
): void {
  const parent = expectedParent === undefined ? undefined : ownerOnlyDirectoryIdentity(layout.controlRoot, invalid, expectedParent);
  if (!existsSync(descriptor.root) && !existsSync(descriptor.inventoryPath)) return;
  if (descriptor.root !== layout.externalAssetsRoot || descriptor.inventoryPath !== layout.externalAssetsInventoryPath) {
    throw invalid('descriptor paths differ from the lifecycle layout');
  }
  const stored = readUtf8RegularFileNoFollow(descriptor.inventoryPath, descriptor.inventoryBytes);
  const expected = Buffer.from(stored.content, 'utf8');
  if (expected.length !== descriptor.inventoryBytes || createHash('sha256').update(expected).digest('hex') !== descriptor.inventoryDigest) {
    throw invalid('remaining inventory differs from the lifecycle descriptor');
  }
  const parsed = parseCanonicalJsonScj1(expected.toString('utf8'), invalid);
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    (parsed as Record<string, unknown>)['schema'] !== 'EXTERNAL_ASSET_INVENTORY_V1' ||
    !Array.isArray((parsed as Record<string, unknown>)['files'])
  ) {
    throw invalid('stored inventory is invalid');
  }
  const root = existsSync(descriptor.root)
    ? (verifyRootIdentityV1(descriptor.root, descriptor.rootIdentity, invalid), ownerOnlyDirectoryIdentity(descriptor.root, invalid))
    : { path: descriptor.root, dev: BigInt(descriptor.rootIdentity.deviceIdDecimal), ino: BigInt(descriptor.rootIdentity.inodeDecimal) };
  removeAuthorizedArtifactTree(
    root,
    parent ?? directoryIdentity(layout.controlRoot, invalid),
    (parsed as { files: ArtifactFileV1[] }).files,
    progress ?? { nextOrdinal: 0, checkpoint: () => undefined },
  );
  removeUtf8RegularFileIfExact(
    descriptor.inventoryPath,
    expected.toString('utf8'),
    parent === undefined ? undefined : { dev: BigInt(parent.dev), ino: BigInt(parent.ino) },
  );
  fsyncDirectory(layout.controlRoot);
  if (existsSync(descriptor.root) || existsSync(descriptor.inventoryPath)) throw invalid('external assets remained after cleanup');
}
