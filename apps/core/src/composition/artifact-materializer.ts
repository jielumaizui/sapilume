import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fchmodSync, fstatSync, fsyncSync, lstatSync, readSync, statfsSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { assertWindowsOwnerOnlyPath, sealWindowsOwnerOnlyPath } from '@sapilume/agent-connector-bridge/safe-files';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { openRegularFileNoFollowSync } from '../platform/open-regular-file-no-follow.js';
import { walkArtifactFilesV1, type ArtifactFileV1 } from './artifact-tree.js';
import {
  directoryIdentity,
  ownerOnlyDirectoryIdentity,
  parseArtifactPathV1,
  publishOwnerOnlyDirectory,
  rootIdentityV1,
  validateArtifactPathSetV1,
  type DirectoryIdentity,
  type RootIdentityV1,
} from './fs-target-discipline.js';

export interface ArtifactMaterializerFile extends ArtifactFileV1 {
  readonly sourcePath: string;
  readonly sourceOffset?: number | undefined;
  readonly sourceContainerBytes?: number | undefined;
}

export interface MaterializedArtifactRoot {
  readonly root: string;
  readonly rootIdentity: RootIdentityV1;
  readonly files: readonly ArtifactFileV1[];
  readonly inventoryDigest: string;
}

export class ArtifactMaterializationInvalid extends Error {
  readonly code = 'ARTIFACT_MATERIALIZATION_INVALID';
  constructor(detail: string) {
    super(`Sapilume artifact materialization is invalid: ${detail}`);
    this.name = 'ArtifactMaterializationInvalid';
  }
}

const invalid = (detail: string): ArtifactMaterializationInvalid => new ArtifactMaterializationInvalid(detail);

function sameFiles(left: readonly ArtifactFileV1[], right: readonly ArtifactFileV1[]): boolean {
  return canonicalJsonScj1(left, invalid) === canonicalJsonScj1(right, invalid);
}

function copyVerifiedFile(source: ArtifactMaterializerFile, stagingRoot: DirectoryIdentity): void {
  const parsed = parseArtifactPathV1(source.path, invalid);
  const parentComponents = parsed.components.slice(0, -1);
  const parentPath = join(stagingRoot.path, ...parentComponents);
  if (process.platform === 'win32') {
    // ensureOwnerOnlyDirectory only seals the leaf; intermediate levels of a
    // nested parent must each carry the protected Sapilume DACL for cleanup.
    for (let depth = 1; depth < parentComponents.length; depth += 1) {
      secureNativeFiles.ensureOwnerOnlyDirectory(join(stagingRoot.path, ...parentComponents.slice(0, depth)));
    }
  }
  secureNativeFiles.ensureOwnerOnlyDirectory(parentPath);
  const parent = directoryIdentity(parentPath, invalid);
  const targetFd = secureNativeFiles.createOwnerOnlyRegularFile(parent.path, BigInt(parent.dev), BigInt(parent.ino), parsed.components.at(-1)!);
  const sourceFd = openRegularFileNoFollowSync(source.sourcePath);
  try {
    const sourceBefore = lstatSync(source.sourcePath, { bigint: true });
    const sourceOpened = fstatSync(sourceFd, { bigint: true });
    const ranged = source.sourceOffset !== undefined || source.sourceContainerBytes !== undefined;
    if (
      ranged &&
      (source.sourceOffset === undefined ||
        source.sourceContainerBytes === undefined ||
        !Number.isSafeInteger(source.sourceOffset) ||
        source.sourceOffset < 0 ||
        !Number.isSafeInteger(source.sourceContainerBytes) ||
        source.sourceContainerBytes < 0 ||
        source.sourceOffset + source.bytes > source.sourceContainerBytes)
    )
      throw invalid(`source range is invalid for ${source.path}`);
    const expectedSourceBytes = source.sourceContainerBytes ?? source.bytes;
    const sourceOffset = source.sourceOffset ?? 0;
    if (
      !sourceBefore.isFile() ||
      sourceBefore.isSymbolicLink() ||
      sourceBefore.nlink !== 1n ||
      sourceBefore.dev !== sourceOpened.dev ||
      sourceBefore.ino !== sourceOpened.ino ||
      sourceBefore.size !== BigInt(expectedSourceBytes)
    ) {
      throw invalid(`source identity is invalid for ${source.path}`);
    }
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    for (let position = 0; position < source.bytes; ) {
      const read = readSync(sourceFd, chunk, 0, Math.min(chunk.length, source.bytes - position), sourceOffset + position);
      if (read <= 0) throw invalid(`source read stalled for ${source.path}`);
      hash.update(chunk.subarray(0, read));
      for (let offset = 0; offset < read; ) {
        const written = writeSync(targetFd, chunk, offset, read - offset);
        if (written <= 0) throw invalid(`target write stalled for ${source.path}`);
        offset += written;
      }
      position += read;
    }
    if (hash.digest('hex') !== source.sha256) throw invalid(`source digest differs for ${source.path}`);
    if (process.platform !== 'win32') fchmodSync(targetFd, source.modeClass === 'EXECUTABLE_0755' ? 0o700 : 0o600);
    fsyncSync(targetFd);
  } finally {
    closeSync(sourceFd);
    closeSync(targetFd);
  }
  const targetPath = join(stagingRoot.path, ...parsed.components);
  if (process.platform === 'win32') {
    sealWindowsOwnerOnlyPath(targetPath, false);
    assertWindowsOwnerOnlyPath(targetPath, false);
  }
}

/** Identity-pinned cleanup shared by immutable artifact publishers. */
export function removeOwnedArtifactTree(staging: DirectoryIdentity, parent: DirectoryIdentity): void {
  if (secureNativeFiles.ownerOnlyLeafIsAbsent(staging.path, BigInt(parent.dev), BigInt(parent.ino))) return;

  const removeTree = (expected: DirectoryIdentity, expectedParent: DirectoryIdentity): void => {
    const directory = ownerOnlyDirectoryIdentity(expected.path, invalid);
    if (directory.dev !== expected.dev || directory.ino !== expected.ino) {
      throw invalid('artifact staging directory identity changed before cleanup');
    }
    for (const name of secureNativeFiles.ownerOnlyDirectoryEntries(directory.path, 100_000)) {
      parseArtifactPathV1(name, invalid);
      const path = join(directory.path, name);
      const metadata = lstatSync(path, { bigint: true });
      if (metadata.isSymbolicLink()) throw invalid('artifact staging cleanup found a link or reparse point');
      if (metadata.isDirectory()) {
        removeTree({ path, dev: metadata.dev, ino: metadata.ino }, directory);
        continue;
      }
      if (!metadata.isFile() || metadata.nlink !== 1n || !Number.isSafeInteger(Number(metadata.size))) {
        throw invalid('artifact staging cleanup found an unsupported object');
      }
      const mode = Number(metadata.mode & 0o7777n);
      if (process.platform !== 'win32' && mode !== 0o600 && mode !== 0o700) {
        throw invalid('artifact staging cleanup found a non-owner-only file');
      }
      secureNativeFiles.removeOwnerOnlyArtifactRegularFile(
        path,
        metadata.dev,
        metadata.ino,
        Number(metadata.size),
        metadata.mtimeNs,
        metadata.ctimeNs,
        process.platform !== 'win32' && mode === 0o700,
      );
    }
    secureNativeFiles.removeOwnerOnlyDirectory(
      directory.path,
      BigInt(directory.dev),
      BigInt(directory.ino),
      BigInt(expectedParent.dev),
      BigInt(expectedParent.ino),
    );
  };

  removeTree(staging, parent);
}

/** One materializer for stable runtime, executable generations and F packages. */
export function materializeArtifactRoot(input: {
  readonly parentRoot: string;
  readonly destinationLeaf: string;
  readonly files: readonly ArtifactMaterializerFile[];
  readonly inventorySchema:
    | 'SAPILUME_RUNTIME_INVENTORY_V1'
    | 'SAPILUME_EXECUTABLE_GENERATION_V1'
    | 'EXTERNAL_ASSET_INVENTORY_V1'
    | 'LEGACY_MANAGED_OUTPUT_INVENTORY_V1';
  readonly inventoryFields: Readonly<Record<string, unknown>>;
  readonly platform?: 'darwin' | 'win32' | undefined;
  readonly maximumTotalBytes?: number | undefined;
  readonly prepareStaging?: ((root: string) => void) | undefined;
  readonly allowEmpty?: boolean | undefined;
  readonly acceptExisting?: boolean | undefined;
  readonly stagingLeaf?: string | undefined;
  readonly validateStaging?: ((root: string, files: readonly ArtifactFileV1[]) => void) | undefined;
}): MaterializedArtifactRoot {
  if ((input.files.length < 1 && input.allowEmpty !== true) || input.files.length > 100_000) throw invalid('artifact file denominator is empty or oversized');
  const destination = parseArtifactPathV1(input.destinationLeaf, invalid);
  if (destination.components.length !== 1) throw invalid('artifact destination must be one canonical leaf');
  const paths = validateArtifactPathSetV1(
    input.files.map(({ path }) => path),
    invalid,
  );
  const expected = [...input.files]
    .sort((left, right) => {
      const leftKey = parseArtifactPathV1(left.path, invalid).pathComparisonKey;
      const rightKey = parseArtifactPathV1(right.path, invalid).pathComparisonKey;
      return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
    })
    .map(({ sourcePath: _sourcePath, sourceOffset: _sourceOffset, sourceContainerBytes: _sourceContainerBytes, ...file }) => file);
  if (paths.length !== expected.length) throw invalid('artifact path denominator changed');
  const totalBytes = expected.reduce((sum, file) => {
    const next = sum + file.bytes;
    if (!Number.isSafeInteger(next) || next > (input.maximumTotalBytes ?? 4 * 1024 ** 3))
      throw invalid('artifact source denominator exceeds its aggregate byte bound');
    return next;
  }, 0);
  secureNativeFiles.ensureOwnerOnlyDirectory(input.parentRoot);
  const parent = directoryIdentity(input.parentRoot, invalid);
  const available = statfsSync(parent.path, { bigint: true });
  if (available.bavail * available.bsize < BigInt(totalBytes + Math.min(totalBytes, 64 * 1024 ** 2))) {
    throw invalid('artifact destination has insufficient available space');
  }
  const destinationPath = join(parent.path, destination.path);
  if (!secureNativeFiles.ownerOnlyLeafIsAbsent(destinationPath, BigInt(parent.dev), BigInt(parent.ino))) {
    if (input.acceptExisting !== true) throw invalid('artifact destination already exists');
    const existing = ownerOnlyDirectoryIdentity(destinationPath, invalid);
    const executablePaths = new Set(
      expected.filter(({ modeClass }) => modeClass === 'EXECUTABLE_0755').map(({ path }) => parseArtifactPathV1(path, invalid).pathComparisonKey),
    );
    const actual = walkArtifactFilesV1({
      root: existing.path,
      invalid,
      executablePaths,
      maximumTotalBytes: input.maximumTotalBytes,
    });
    if (!sameFiles(actual, expected)) throw invalid('existing artifact inventory differs from the authenticated denominator');
    input.validateStaging?.(existing.path, actual);
    const inventory = { schema: input.inventorySchema, ...input.inventoryFields, files: actual };
    return {
      root: existing.path,
      rootIdentity: rootIdentityV1(existing.path, invalid, input.platform),
      files: actual,
      inventoryDigest: createHash('sha256')
        .update(Buffer.from(canonicalJsonScj1(inventory, invalid), 'utf8'))
        .digest('hex'),
    };
  }
  const stagingLeaf = input.stagingLeaf ?? `staging-${randomUUID()}`;
  const parsedStaging = parseArtifactPathV1(stagingLeaf, invalid);
  if (parsedStaging.components.length !== 1 || stagingLeaf === destination.path) {
    throw invalid('artifact staging identity is not one disjoint leaf');
  }
  const created = secureNativeFiles.createOwnerOnlyDirectory(parent.path, BigInt(parent.dev), BigInt(parent.ino), stagingLeaf);
  const staging: DirectoryIdentity = { path: created.path, dev: created.dev, ino: created.ino };
  let published = false;
  try {
    input.prepareStaging?.(staging.path);
    for (const file of input.files) copyVerifiedFile(file, staging);
    const executablePaths = new Set(
      expected.filter(({ modeClass }) => modeClass === 'EXECUTABLE_0755').map(({ path }) => parseArtifactPathV1(path, invalid).pathComparisonKey),
    );
    const inventoryBounds = { maximumTotalBytes: input.maximumTotalBytes };
    const stagedFiles = walkArtifactFilesV1({ root: staging.path, invalid, executablePaths, ...inventoryBounds });
    if (!sameFiles(stagedFiles, expected)) throw invalid('staging inventory differs from the authenticated denominator');
    input.validateStaging?.(staging.path, stagedFiles);
    const attestedFiles = walkArtifactFilesV1({ root: staging.path, invalid, executablePaths, ...inventoryBounds });
    if (!sameFiles(attestedFiles, expected)) throw invalid('staging inventory changed during attestation');
    const publishedRoot = publishOwnerOnlyDirectory({ staging, destinationPath, parent, invalid });
    published = true;
    const publishedFiles = walkArtifactFilesV1({
      root: publishedRoot.path,
      invalid,
      executablePaths,
      ...inventoryBounds,
    });
    if (!sameFiles(publishedFiles, expected)) throw invalid('published inventory differs from staging');
    const inventory = { schema: input.inventorySchema, ...input.inventoryFields, files: publishedFiles };
    const inventoryDigest = createHash('sha256')
      .update(Buffer.from(canonicalJsonScj1(inventory, invalid), 'utf8'))
      .digest('hex');
    return {
      root: publishedRoot.path,
      rootIdentity: rootIdentityV1(publishedRoot.path, invalid, input.platform),
      files: publishedFiles,
      inventoryDigest,
    };
  } catch (error) {
    if (!published) {
      try {
        removeOwnedArtifactTree(staging, parent);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'artifact materialization and identity-pinned cleanup both failed');
      }
    }
    throw error;
  }
}
