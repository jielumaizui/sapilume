import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fchmodSync, fstatSync, fsyncSync, lstatSync, readSync, statfsSync, writeSync } from 'node:fs';
import { join, relative } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { openRegularFileNoFollowSync } from '../platform/open-regular-file-no-follow.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { baselineResourceCleanupPolicy, productionResourceCleanupPolicy, type ResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { type ArtifactFileV1, walkArtifactFilesV1 } from './artifact-tree.js';
import { deferArtifactMaterializationRetirement } from './artifact-materialization-retirement.js';
import {
  type DirectoryIdentity,
  directoryIdentity,
  ownerOnlyDirectoryIdentity,
  parseArtifactPathV1,
  publishOwnerOnlyDirectory,
  type RootIdentityV1,
  rootIdentityV1,
  sameDirectory,
  validateArtifactPathSetV1,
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
  readonly inventoryBytes: Uint8Array;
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

export interface ArtifactCopySecuritySession {
  parentIdentity(parentComponents: readonly string[]): DirectoryIdentity;
  createdFile(path: string, fd: number): void;
  assertOwnedTree(): void;
  copyChunk(fileBytes: number): Buffer;
  finalizeOpenFile(fd: number, modeClass: ArtifactFileV1['modeClass']): void;
  finalizeClosedFile(path: string): void;
  rebindPublishedRoot(root: DirectoryIdentity): void;
  attestTree(input: { readonly directories: readonly string[]; readonly files: readonly string[] }): void;
}

export interface ArtifactCopySecurityInput {
  readonly stagingRoot: DirectoryIdentity;
  readonly invalid: (detail: string) => Error;
}

export interface ArtifactCopySecurity {
  readonly cleanup: ResourceCleanupPolicy;
  readonly cleanupPublishedFailure: boolean;
  begin(input: ArtifactCopySecurityInput): ArtifactCopySecuritySession;
}

/** POSIX copy policy with a fresh file-sized buffer capped at 1 MiB. */
export const baselineArtifactCopySecurity: ArtifactCopySecurity = Object.freeze({
  cleanup: baselineResourceCleanupPolicy,
  cleanupPublishedFailure: false,
  begin: ({ stagingRoot, invalid: invalidArtifact }: ArtifactCopySecurityInput): ArtifactCopySecuritySession => {
    let root = stagingRoot;
    const directories = new Map<string, DirectoryIdentity>([['', root]]);
    const files = new Map<string, { readonly dev: bigint; readonly ino: bigint }>();
    const verify = (expected: DirectoryIdentity): DirectoryIdentity => {
      const current = ownerOnlyDirectoryIdentity(expected.path, invalidArtifact);
      if (!sameDirectory(current, expected)) throw invalidArtifact('artifact parent identity changed during materialization');
      return current;
    };
    return {
      parentIdentity(components) {
        let parent = verify(root);
        for (let depth = 1; depth <= components.length; depth += 1) {
          const key = components.slice(0, depth).join('/');
          const existing = directories.get(key);
          if (existing !== undefined) {
            parent = verify(existing);
          } else {
            const created = secureNativeFiles.createOwnerOnlyDirectory(parent.path, BigInt(parent.dev), BigInt(parent.ino), components[depth - 1]!);
            parent = { path: created.path, dev: created.dev, ino: created.ino };
            directories.set(key, parent);
          }
        }
        return parent;
      },
      createdFile(path, fd) {
        const opened = fstatSync(fd, { bigint: true });
        files.set(relative(root.path, path).replaceAll('\\', '/'), { dev: opened.dev, ino: opened.ino });
      },
      assertOwnedTree() {
        for (const expected of directories.values()) verify(expected);
        for (const [key, directory] of directories) {
          for (const name of secureNativeFiles.ownerOnlyDirectoryEntries(directory.path, 100_000)) {
            const path = join(directory.path, name);
            const metadata = lstatSync(path, { bigint: true });
            const childKey = key.length === 0 ? name : `${key}/${name}`;
            if (metadata.isSymbolicLink()) throw invalidArtifact('artifact cleanup found an unowned link');
            if (metadata.isDirectory()) {
              if (!directories.has(childKey)) throw invalidArtifact('artifact cleanup found an unowned directory');
            } else {
              const expected = files.get(childKey);
              if (expected === undefined || !metadata.isFile() || metadata.dev !== expected.dev || metadata.ino !== expected.ino) {
                throw invalidArtifact('artifact cleanup found an unowned file');
              }
            }
          }
        }
      },
      copyChunk: (fileBytes) => Buffer.allocUnsafe(Math.min(1024 * 1024, fileBytes)),
      finalizeOpenFile(fd, modeClass) {
        fchmodSync(fd, modeClass === 'EXECUTABLE_0755' ? 0o700 : 0o600);
      },
      finalizeClosedFile() {},
      rebindPublishedRoot(publishedRoot) {
        if (!sameDirectory(verify(publishedRoot), root)) throw invalidArtifact('artifact root identity changed during publication');
        root = publishedRoot;
        for (const [key, expected] of directories)
          directories.set(key, { ...expected, path: key.length === 0 ? root.path : join(root.path, ...key.split('/')) });
      },
      attestTree() {
        for (const expected of directories.values()) verify(expected);
        for (const [key, expected] of files) {
          const current = lstatSync(join(root.path, key), { bigint: true });
          if (!current.isFile() || current.dev !== expected.dev || current.ino !== expected.ino) {
            throw invalidArtifact('artifact file identity changed during materialization');
          }
        }
      },
    };
  },
});

function sameFiles(left: readonly ArtifactFileV1[], right: readonly ArtifactFileV1[]): boolean {
  return canonicalJsonScj1(left, invalid) === canonicalJsonScj1(right, invalid);
}

function artifactDirectoryDenominator(files: readonly ArtifactMaterializerFile[], explicitDirectories: readonly string[]): readonly string[] {
  const fileKeys = new Set(files.map(({ path }) => parseArtifactPathV1(path, invalid).pathComparisonKey));
  const directories = new Map<string, string>();
  const explicitKeys = new Set<string>();
  const addAncestors = (path: string, rejectDuplicate: boolean): void => {
    const parsed = parseArtifactPathV1(path, invalid);
    if (rejectDuplicate && explicitKeys.has(parsed.pathComparisonKey)) {
      throw invalid('artifact directory denominator contains a duplicate');
    }
    if (rejectDuplicate) explicitKeys.add(parsed.pathComparisonKey);
    for (let depth = 1; depth <= parsed.components.length; depth += 1) {
      const components = parsed.components.slice(0, depth);
      const key = components.map((component) => component.toLowerCase()).join('/');
      if (fileKeys.has(key)) throw invalid('artifact file and directory denominators collide');
      if (!directories.has(key)) directories.set(key, components.join('/'));
    }
  };
  for (const { path } of files) {
    const components = parseArtifactPathV1(path, invalid).components;
    if (components.length > 1) addAncestors(components.slice(0, -1).join('/'), false);
  }
  for (const path of explicitDirectories) addAncestors(path, true);
  return [...directories.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([, path]) => path);
}

function copyVerifiedFile(
  source: ArtifactMaterializerFile,
  stagingRoot: DirectoryIdentity,
  security: ArtifactCopySecuritySession,
  cleanup: ResourceCleanupPolicy,
): void {
  const parsed = parseArtifactPathV1(source.path, invalid);
  const parentComponents = parsed.components.slice(0, -1);
  const parent = security.parentIdentity(parentComponents);
  const targetFd = secureNativeFiles.createOwnerOnlyRegularFile(parent.path, BigInt(parent.dev), BigInt(parent.ino), parsed.components.at(-1)!);
  let sourceFd: number | null = null;
  const descriptorCleanups = (): Array<() => void> => {
    const openedSource = sourceFd;
    return [...(openedSource === null ? [] : [() => closeSync(openedSource)]), () => closeSync(targetFd)];
  };
  try {
    security.createdFile(join(parent.path, parsed.components.at(-1)!), targetFd);
    sourceFd = openRegularFileNoFollowSync(source.sourcePath);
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
    const chunk = security.copyChunk(source.bytes);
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
    security.finalizeOpenFile(targetFd, source.modeClass);
    fsyncSync(targetFd);
  } catch (error) {
    cleanup.rethrow(error, 'artifact copy and file-descriptor cleanup both failed', descriptorCleanups());
  }
  cleanup.run('artifact file-descriptor cleanup failed', descriptorCleanups());
  security.finalizeClosedFile(join(stagingRoot.path, ...parsed.components));
}

/** Identity-pinned cleanup shared by immutable artifact publishers. */
export function removeOwnedArtifactTree(
  staging: DirectoryIdentity,
  parent: DirectoryIdentity,
  cleanup: ResourceCleanupPolicy = productionResourceCleanupPolicy,
): void {
  if (secureNativeFiles.ownerOnlyLeafIsAbsent(staging.path, BigInt(parent.dev), BigInt(parent.ino))) return;

  const removeTree = (expected: DirectoryIdentity, expectedParent: DirectoryIdentity): void => {
    const directory = ownerOnlyDirectoryIdentity(expected.path, invalid);
    if (directory.dev !== expected.dev || directory.ino !== expected.ino) {
      throw invalid('artifact staging directory identity changed before cleanup');
    }
    const cleanups = secureNativeFiles.ownerOnlyDirectoryEntries(directory.path, 100_000).map((name) => () => {
      parseArtifactPathV1(name, invalid);
      const path = join(directory.path, name);
      const metadata = lstatSync(path, { bigint: true });
      if (metadata.isSymbolicLink()) throw invalid('artifact staging cleanup found a link or reparse point');
      if (metadata.isDirectory()) {
        removeTree({ path, dev: metadata.dev, ino: metadata.ino }, directory);
        return;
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
    });
    cleanups.push(() =>
      secureNativeFiles.removeOwnerOnlyDirectory(
        directory.path,
        BigInt(directory.dev),
        BigInt(directory.ino),
        BigInt(expectedParent.dev),
        BigInt(expectedParent.ino),
      ),
    );
    cleanup.run('artifact tree cleanup failed', cleanups);
  };

  removeTree(staging, parent);
}

export interface AuthorizedArtifactTreeDeletionProgress {
  readonly nextOrdinal: number;
  readonly checkpoint: (nextOrdinal: number) => void;
}

interface AuthorizedFileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: number;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly executable: boolean;
}

function sameArtifactFile(left: ArtifactFileV1, right: ArtifactFileV1): boolean {
  return left.path === right.path && left.bytes === right.bytes && left.sha256 === right.sha256 && left.modeClass === right.modeClass;
}

function authorizedDirectories(files: readonly ArtifactFileV1[]): ReadonlySet<string> {
  const directories = new Set<string>();
  for (const file of files) {
    const components = parseArtifactPathV1(file.path, invalid).components;
    for (let count = 1; count < components.length; count += 1) directories.add(components.slice(0, count).join('/'));
  }
  return directories;
}

function attestAuthorizedArtifactTreeSubset(input: {
  readonly root: DirectoryIdentity;
  readonly expectedFiles: readonly ArtifactFileV1[];
  readonly firstRemainingOrdinal: number;
}): {
  readonly files: ReadonlyMap<string, AuthorizedFileIdentity>;
  readonly directories: ReadonlyMap<string, DirectoryIdentity>;
} {
  const expectedByPath = new Map(input.expectedFiles.map((file, ordinal) => [file.path, { file, ordinal }]));
  const allowedDirectories = authorizedDirectories(input.expectedFiles);
  const files = new Map<string, AuthorizedFileIdentity>();
  const directories = new Map<string, DirectoryIdentity>();
  const visit = (directory: DirectoryIdentity, relativeComponents: readonly string[]): void => {
    for (const name of secureNativeFiles.ownerOnlyDirectoryEntries(directory.path, 100_000)) {
      const relativePath = [...relativeComponents, name].join('/');
      parseArtifactPathV1(relativePath, invalid);
      const path = join(directory.path, name);
      const metadata = lstatSync(path, { bigint: true });
      if (metadata.isSymbolicLink()) throw invalid('authorized artifact cleanup found a link or reparse point');
      if (metadata.isDirectory()) {
        const identity = ownerOnlyDirectoryIdentity(path, invalid);
        directories.set(relativePath, identity);
        visit(identity, [...relativeComponents, name]);
        if (!allowedDirectories.has(relativePath) && secureNativeFiles.ownerOnlyDirectoryEntries(identity.path, 1).length > 0) {
          throw invalid(`authorized artifact cleanup found an unowned non-empty directory: ${relativePath}`);
        }
        continue;
      }
      const expected = expectedByPath.get(relativePath);
      if (expected === undefined || expected.ordinal < input.firstRemainingOrdinal) {
        throw invalid(`authorized artifact cleanup found an unowned or completed file: ${relativePath}`);
      }
      if (!metadata.isFile() || metadata.nlink !== 1n || !Number.isSafeInteger(Number(metadata.size))) {
        throw invalid('authorized artifact cleanup found an unsupported object');
      }
      const mode = Number(metadata.mode & 0o7777n);
      const executable = expected.file.modeClass === 'EXECUTABLE_0755';
      if (process.platform !== 'win32' && mode !== (executable ? 0o700 : 0o600)) {
        throw invalid('authorized artifact cleanup found a non-owner-only file');
      }
      const descriptor = openRegularFileNoFollowSync(path);
      const hash = createHash('sha256');
      try {
        const opened = fstatSync(descriptor, { bigint: true });
        if (
          opened.dev !== metadata.dev ||
          opened.ino !== metadata.ino ||
          opened.size !== metadata.size ||
          opened.mtimeNs !== metadata.mtimeNs ||
          opened.ctimeNs !== metadata.ctimeNs
        ) {
          throw invalid(`authorized artifact identity changed while opening: ${relativePath}`);
        }
        const chunk = Buffer.allocUnsafe(1024 * 1024);
        for (let position = 0; position < Number(metadata.size); ) {
          const read = readSync(descriptor, chunk, 0, Math.min(chunk.length, Number(metadata.size) - position), position);
          if (read <= 0) throw invalid(`authorized artifact hashing stalled: ${relativePath}`);
          hash.update(chunk.subarray(0, read));
          position += read;
        }
      } finally {
        closeSync(descriptor);
      }
      const actual: ArtifactFileV1 = {
        path: relativePath,
        bytes: Number(metadata.size),
        sha256: hash.digest('hex'),
        modeClass: executable ? 'EXECUTABLE_0755' : 'REGULAR_0644',
      };
      if (!sameArtifactFile(actual, expected.file)) throw invalid(`authorized artifact file changed before cleanup: ${relativePath}`);
      files.set(relativePath, {
        dev: metadata.dev,
        ino: metadata.ino,
        size: Number(metadata.size),
        mtimeNs: metadata.mtimeNs,
        ctimeNs: metadata.ctimeNs,
        executable,
      });
    }
  };
  visit(input.root, []);
  return { files, directories };
}

/**
 * Deletes only the still-authorized suffix of an immutable inventory. The
 * checkpoint is persisted after every observed-missing or successfully
 * removed file, so a crash at either side of unlink resumes finitely.
 */
export function removeAuthorizedArtifactTree(
  root: DirectoryIdentity,
  parent: DirectoryIdentity,
  expectedFiles: readonly ArtifactFileV1[],
  progress: AuthorizedArtifactTreeDeletionProgress,
): void {
  if (!Number.isSafeInteger(progress.nextOrdinal) || progress.nextOrdinal < 0 || progress.nextOrdinal > expectedFiles.length) {
    throw invalid('authorized artifact deletion progress is invalid');
  }
  validateArtifactPathSetV1(
    expectedFiles.map(({ path }) => path),
    invalid,
  );
  const sorted = [...expectedFiles].sort((left, right) => {
    const leftKey = parseArtifactPathV1(left.path, invalid).pathComparisonKey;
    const rightKey = parseArtifactPathV1(right.path, invalid).pathComparisonKey;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  if (sorted.some((file, ordinal) => !sameArtifactFile(file, expectedFiles[ordinal]!))) {
    throw invalid('authorized artifact inventory is not in canonical order');
  }
  if (secureNativeFiles.ownerOnlyLeafIsAbsent(root.path, BigInt(parent.dev), BigInt(parent.ino))) {
    for (let ordinal = progress.nextOrdinal; ordinal < expectedFiles.length; ordinal += 1) progress.checkpoint(ordinal + 1);
    return;
  }
  const currentRoot = ownerOnlyDirectoryIdentity(root.path, invalid);
  if (currentRoot.dev !== root.dev || currentRoot.ino !== root.ino) throw invalid('authorized artifact root identity changed before cleanup');
  const observed = attestAuthorizedArtifactTreeSubset({ root: currentRoot, expectedFiles, firstRemainingOrdinal: progress.nextOrdinal });
  for (let ordinal = progress.nextOrdinal; ordinal < expectedFiles.length; ordinal += 1) {
    const expected = expectedFiles[ordinal]!;
    const identity = observed.files.get(expected.path);
    if (identity !== undefined) {
      secureNativeFiles.removeOwnerOnlyArtifactRegularFile(
        join(currentRoot.path, ...parseArtifactPathV1(expected.path, invalid).components),
        identity.dev,
        identity.ino,
        identity.size,
        identity.mtimeNs,
        identity.ctimeNs,
        identity.executable,
      );
    }
    progress.checkpoint(ordinal + 1);
  }
  const directoryPaths = [...observed.directories.keys()].sort((left, right) => right.split('/').length - left.split('/').length || (left < right ? 1 : -1));
  for (const relativePath of directoryPaths) {
    const identity = observed.directories.get(relativePath)!;
    const components = parseArtifactPathV1(relativePath, invalid).components;
    const parentRelative = components.slice(0, -1).join('/');
    const expectedParent = parentRelative.length === 0 ? currentRoot : observed.directories.get(parentRelative)!;
    secureNativeFiles.removeOwnerOnlyDirectory(
      identity.path,
      BigInt(identity.dev),
      BigInt(identity.ino),
      BigInt(expectedParent.dev),
      BigInt(expectedParent.ino),
    );
  }
  secureNativeFiles.removeOwnerOnlyDirectory(currentRoot.path, BigInt(currentRoot.dev), BigInt(currentRoot.ino), BigInt(parent.dev), BigInt(parent.ino));
}

function artifactCleanupRoot(input: {
  readonly staging: DirectoryIdentity;
  readonly published: DirectoryIdentity | null;
  readonly destinationPath: string;
  readonly parent: DirectoryIdentity;
}): DirectoryIdentity {
  if (input.published !== null) return input.published;
  if (!secureNativeFiles.ownerOnlyLeafIsAbsent(input.staging.path, BigInt(input.parent.dev), BigInt(input.parent.ino))) return input.staging;
  if (secureNativeFiles.ownerOnlyLeafIsAbsent(input.destinationPath, BigInt(input.parent.dev), BigInt(input.parent.ino))) return input.staging;
  const destination = ownerOnlyDirectoryIdentity(input.destinationPath, invalid);
  if (!sameDirectory(destination, input.staging)) throw invalid('artifact publication failed after a different destination appeared');
  return destination;
}

/** One materializer for stable runtime, executable generations and F packages. */
export async function materializeArtifactRoot(input: {
  readonly parentRoot: string;
  readonly expectedParent?: RootIdentityV1 | undefined;
  readonly destinationLeaf: string;
  readonly files: readonly ArtifactMaterializerFile[];
  readonly inventorySchema:
    | 'SAPILUME_RUNTIME_INVENTORY_V1'
    | 'SAPILUME_EXECUTABLE_GENERATION_V1'
    | 'EXTERNAL_ASSET_INVENTORY_V1'
    | 'LEGACY_MANAGED_OUTPUT_INVENTORY_V1';
  readonly inventoryFields: Readonly<Record<string, unknown>>;
  readonly copySecurity: ArtifactCopySecurity;
  readonly platform?: 'darwin' | 'win32' | undefined;
  readonly maximumTotalBytes?: number | undefined;
  readonly directories?: readonly string[] | undefined;
  readonly allowEmpty?: boolean | undefined;
  readonly acceptExisting?: boolean | undefined;
  readonly stagingLeaf?: string | undefined;
  readonly validateStaging?: ((root: string, files: readonly ArtifactFileV1[]) => void | Promise<void>) | undefined;
}): Promise<MaterializedArtifactRoot> {
  if ((input.files.length < 1 && input.allowEmpty !== true) || input.files.length > 100_000) throw invalid('artifact file denominator is empty or oversized');
  const files = input.files.map((file) => ({ ...file }));
  const destination = parseArtifactPathV1(input.destinationLeaf, invalid);
  if (destination.components.length !== 1) throw invalid('artifact destination must be one canonical leaf');
  const paths = validateArtifactPathSetV1(
    files.map(({ path }) => path),
    invalid,
  );
  const expectedDirectories = artifactDirectoryDenominator(files, input.directories ?? []);
  const expectedFilePaths = paths.map(({ path }) => path);
  const expected = [...files]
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
  if (input.expectedParent === undefined) secureNativeFiles.ensureOwnerOnlyDirectory(input.parentRoot);
  const parent =
    input.expectedParent === undefined
      ? directoryIdentity(input.parentRoot, invalid)
      : ownerOnlyDirectoryIdentity(input.parentRoot, invalid, input.expectedParent);
  const available = statfsSync(parent.path, { bigint: true });
  if (available.bavail * available.bsize < BigInt(totalBytes + Math.min(totalBytes, 64 * 1024 ** 2))) {
    throw invalid('artifact destination has insufficient available space');
  }
  const destinationPath = join(parent.path, destination.path);
  if (!secureNativeFiles.ownerOnlyLeafIsAbsent(destinationPath, BigInt(parent.dev), BigInt(parent.ino))) {
    if (input.acceptExisting !== true) throw invalid('artifact destination already exists');
    const existing = ownerOnlyDirectoryIdentity(destinationPath, invalid);
    const existingSecurity = input.copySecurity.begin({ stagingRoot: existing, invalid });
    const executablePaths = new Set(
      expected.filter(({ modeClass }) => modeClass === 'EXECUTABLE_0755').map(({ path }) => parseArtifactPathV1(path, invalid).pathComparisonKey),
    );
    existingSecurity.attestTree({ directories: expectedDirectories, files: expectedFilePaths });
    const actual = walkArtifactFilesV1({
      root: existing.path,
      invalid,
      executablePaths,
      maximumTotalBytes: input.maximumTotalBytes,
    });
    if (!sameFiles(actual, expected)) throw invalid('existing artifact inventory differs from the authenticated denominator');
    if (input.validateStaging !== undefined) {
      await input.validateStaging(existing.path, actual);
      if (!sameDirectory(parent, ownerOnlyDirectoryIdentity(parent.path, invalid, input.expectedParent))) {
        throw invalid('existing artifact parent changed during attestation');
      }
      const attested = walkArtifactFilesV1({ root: existing.path, invalid, executablePaths, maximumTotalBytes: input.maximumTotalBytes });
      if (!sameFiles(attested, actual) || !sameDirectory(existing, ownerOnlyDirectoryIdentity(existing.path, invalid))) {
        throw invalid('existing artifact changed during attestation');
      }
    }
    const existingRootIdentity = rootIdentityV1(existing.path, invalid, input.platform);
    existingSecurity.attestTree({ directories: expectedDirectories, files: expectedFilePaths });
    const inventory = { schema: input.inventorySchema, ...input.inventoryFields, files: actual };
    const inventoryBytes = Buffer.from(canonicalJsonScj1(inventory, invalid), 'utf8');
    return {
      root: existing.path,
      rootIdentity: existingRootIdentity,
      files: actual,
      inventoryBytes,
      inventoryDigest: createHash('sha256').update(inventoryBytes).digest('hex'),
    };
  }
  const stagingLeaf = input.stagingLeaf ?? `staging-${randomUUID()}`;
  const parsedStaging = parseArtifactPathV1(stagingLeaf, invalid);
  if (parsedStaging.components.length !== 1 || stagingLeaf === destination.path) {
    throw invalid('artifact staging identity is not one disjoint leaf');
  }
  const created = secureNativeFiles.createOwnerOnlyDirectory(parent.path, BigInt(parent.dev), BigInt(parent.ino), stagingLeaf);
  const staging: DirectoryIdentity = { path: created.path, dev: created.dev, ino: created.ino };
  let published: DirectoryIdentity | null = null;
  let copySecurity: ArtifactCopySecuritySession | null = null;
  try {
    copySecurity = input.copySecurity.begin({ stagingRoot: staging, invalid });
    for (const directory of input.directories ?? []) copySecurity.parentIdentity(parseArtifactPathV1(directory, invalid).components);
    for (const file of files) {
      copyVerifiedFile(file, staging, copySecurity, input.copySecurity.cleanup);
      await yieldToEventLoop();
      if (
        !sameDirectory(parent, ownerOnlyDirectoryIdentity(parent.path, invalid, input.expectedParent)) ||
        !sameDirectory(staging, ownerOnlyDirectoryIdentity(staging.path, invalid))
      ) {
        throw invalid('artifact parent or staging identity changed between file copies');
      }
    }
    const executablePaths = new Set(
      expected.filter(({ modeClass }) => modeClass === 'EXECUTABLE_0755').map(({ path }) => parseArtifactPathV1(path, invalid).pathComparisonKey),
    );
    const inventoryBounds = { maximumTotalBytes: input.maximumTotalBytes };
    const stagedFiles = walkArtifactFilesV1({ root: staging.path, invalid, executablePaths, ...inventoryBounds });
    copySecurity.attestTree({ directories: expectedDirectories, files: expectedFilePaths });
    if (!sameFiles(stagedFiles, expected)) throw invalid('staging inventory differs from the authenticated denominator');
    if (input.validateStaging !== undefined) await input.validateStaging(staging.path, stagedFiles);
    const attestedFiles = walkArtifactFilesV1({ root: staging.path, invalid, executablePaths, ...inventoryBounds });
    copySecurity.attestTree({ directories: expectedDirectories, files: expectedFilePaths });
    if (!sameFiles(attestedFiles, expected)) throw invalid('staging inventory changed during attestation');
    const publishedRoot = publishOwnerOnlyDirectory({ staging, destinationPath, parent, invalid });
    published = publishedRoot;
    copySecurity.rebindPublishedRoot(publishedRoot);
    copySecurity.attestTree({ directories: expectedDirectories, files: expectedFilePaths });
    const publishedFiles = walkArtifactFilesV1({
      root: publishedRoot.path,
      invalid,
      executablePaths,
      ...inventoryBounds,
    });
    const publishedRootIdentity = rootIdentityV1(publishedRoot.path, invalid, input.platform);
    copySecurity.attestTree({ directories: expectedDirectories, files: expectedFilePaths });
    if (!sameFiles(publishedFiles, expected)) throw invalid('published inventory differs from staging');
    const inventory = { schema: input.inventorySchema, ...input.inventoryFields, files: publishedFiles };
    const inventoryBytes = Buffer.from(canonicalJsonScj1(inventory, invalid), 'utf8');
    const inventoryDigest = createHash('sha256').update(inventoryBytes).digest('hex');
    return {
      root: publishedRoot.path,
      rootIdentity: publishedRootIdentity,
      files: publishedFiles,
      inventoryBytes,
      inventoryDigest,
    };
  } catch (error) {
    if (published !== null && !input.copySecurity.cleanupPublishedFailure) throw error;
    const cleanup = (): void => {
      const root = artifactCleanupRoot({ staging, published, destinationPath, parent });
      if (secureNativeFiles.ownerOnlyLeafIsAbsent(root.path, BigInt(parent.dev), BigInt(parent.ino))) return;
      copySecurity?.assertOwnedTree();
      removeOwnedArtifactTree(root, parent, input.copySecurity.cleanup);
    };
    deferArtifactMaterializationRetirement(error, cleanup);
    input.copySecurity.cleanup.rethrow(error, 'artifact materialization and identity-pinned cleanup both failed', [cleanup]);
  }
}
