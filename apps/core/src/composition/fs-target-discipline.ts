import { createHash } from 'node:crypto';
import {
  closeSync,
  lstatSync,
  realpathSync,
  statSync,
  fsyncSync,
  readSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import {
  isPortableArchiveLeafName,
  parsePortableDirectoryIdentity,
  parsePortableTargetPathToken,
  portableDirectoryIdentityScj1,
  portableTargetPathToken,
} from '../modules/data-lifecycle/portable-archive-facts.js';
import { PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS } from '../modules/data-lifecycle/portable-archive-limits.js';

/** Shared filesystem identity, publication, permission and managed-target owner. */
export interface DirectoryIdentity {
  path: string;
  dev: number | bigint;
  ino: number | bigint;
}

export type RootIdentityV1 = Readonly<{ schema: 'ROOT_IDENTITY_V1'; platform: 'darwin' | 'win32';
  canonicalPathSha256: string; deviceIdDecimal: string; inodeDecimal: string }>;
export type ArtifactPathV1 = Readonly<{ path: string; pathComparisonKey: string; components: readonly string[] }>;
export interface RegularFileIdentity {
  path: string;
  dev: number | bigint;
  ino: number | bigint;
  size: number;
  mtimeNs: bigint;
}

export interface OwnerOnlyRegularFileWriter {
  readonly path: string;
  write(bytes: Buffer): Promise<void>;
  finish(): RegularFileIdentity;
  /** Discards an unfinished file through the same identity-pinned owner. */
  discard(): void;
}

export interface PortableScratchLeaf {
  readonly token: string;
  readonly root: DirectoryIdentity;
  readonly path: string;
  readonly identity: DirectoryIdentity;
}

export const PORTABLE_SCRATCH_DIRECTORY = '.sapilume-portable-scratch';

const UUID_LOWERCASE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SHA256_LOWERCASE = /^[0-9a-f]{64}$/u;
const UNSIGNED_DECIMAL = /^(?:0|[1-9][0-9]*)$/u;
const ARTIFACT_COMPONENT = /^[A-Za-z0-9._-]{1,128}$/u;
const WINDOWS_RESERVED_STEM = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/iu;
export function isPortableScratchToken(value: string): boolean {
  return UUID_LOWERCASE.test(value);
}

function canonicalUnsignedDecimal(value: number | bigint, field: string, invalid: (detail: string) => Error): string {
  if (typeof value === 'number' && (!Number.isSafeInteger(value) || value < 0)) {
    throw invalid(`${field} is not a safe unsigned integer`);
  }
  const decimal = BigInt(value).toString(10);
  if (!UNSIGNED_DECIMAL.test(decimal)) throw invalid(`${field} is not canonical unsigned decimal`);
  return decimal;
}

function lifecyclePlatform(platform: NodeJS.Platform, invalid: (detail: string) => Error): 'darwin' | 'win32' {
  if (platform !== 'darwin' && platform !== 'win32') throw invalid('root identity platform is unsupported');
  return platform;
}

export function rootIdentityV1(path: string, invalid: (detail: string) => Error,
  platform: NodeJS.Platform = process.platform): RootIdentityV1 {
  if (!isAbsolute(path)) throw invalid('root identity path must be absolute');
  try {
    const link = lstatSync(path, { bigint: true });
    if (!link.isDirectory() || link.isSymbolicLink()) throw invalid('root identity path is not a direct directory');
    const canonicalPath = realpathSync.native(path);
    const found = statSync(canonicalPath, { bigint: true });
    if (!found.isDirectory() || found.dev === 0n || found.ino === 0n) throw invalid('root identity is not a stable directory');
    return Object.freeze({
      schema: 'ROOT_IDENTITY_V1', platform: lifecyclePlatform(platform, invalid),
      canonicalPathSha256: createHash('sha256').update(Buffer.from(canonicalPath, 'utf8')).digest('hex'),
      deviceIdDecimal: canonicalUnsignedDecimal(found.dev, 'root device id', invalid), inodeDecimal: canonicalUnsignedDecimal(found.ino, 'root inode', invalid),
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('root identity')) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw invalid(`root identity cannot be established: ${reason}`);
  }
}

export function verifyRootIdentityV1(path: string, value: unknown, invalid: (detail: string) => Error,
  platform: NodeJS.Platform = process.platform): RootIdentityV1 {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid('root identity is not an object');
  const object = value as Record<string, unknown>;
  if (Object.keys(object).sort().join(',') !== 'canonicalPathSha256,deviceIdDecimal,inodeDecimal,platform,schema') {
    throw invalid('root identity keys are not exact');
  }
  if (object['schema'] !== 'ROOT_IDENTITY_V1'
    || object['platform'] !== lifecyclePlatform(platform, invalid)
    || typeof object['canonicalPathSha256'] !== 'string' || !SHA256_LOWERCASE.test(object['canonicalPathSha256'])
    || typeof object['deviceIdDecimal'] !== 'string' || !UNSIGNED_DECIMAL.test(object['deviceIdDecimal'])
    || typeof object['inodeDecimal'] !== 'string' || !UNSIGNED_DECIMAL.test(object['inodeDecimal'])
    || object['deviceIdDecimal'] === '0' || object['inodeDecimal'] === '0') {
    throw invalid('root identity fields are invalid');
  }
  const expected = rootIdentityV1(path, invalid, platform);
  if (object['canonicalPathSha256'] !== expected.canonicalPathSha256 || object['deviceIdDecimal'] !== expected.deviceIdDecimal
    || object['inodeDecimal'] !== expected.inodeDecimal) {
    throw invalid('root identity does not match the canonical directory');
  }
  return expected;
}

export function parseArtifactPathV1(value: string, invalid: (detail: string) => Error): ArtifactPathV1 {
  if (typeof value !== 'string' || value.length < 1 || Buffer.byteLength(value, 'ascii') > 4096
    || !/^[\x00-\x7f]+$/u.test(value) || value.startsWith('/') || value.includes('\\') || value.includes(':')) {
    throw invalid('artifact path is not a bounded ASCII relative path');
  }
  const components = value.split('/');
  for (const component of components) {
    const stem = component.split('.')[0] ?? '';
    if (!ARTIFACT_COMPONENT.test(component) || component.startsWith('.') || component.endsWith('.')
      || component === '.' || component === '..' || WINDOWS_RESERVED_STEM.test(stem)) {
      throw invalid('artifact path component is invalid');
    }
  }
  return Object.freeze({ path: value, pathComparisonKey: components.map((part) => part.toLowerCase()).join('/'), components });
}

export function validateArtifactPathSetV1(paths: readonly string[], invalid: (detail: string) => Error): readonly ArtifactPathV1[] {
  const parsed = paths.map((path) => parseArtifactPathV1(path, invalid))
    .sort((left, right) => left.pathComparisonKey < right.pathComparisonKey ? -1 : left.pathComparisonKey > right.pathComparisonKey ? 1 : 0);
  for (let index = 1; index < parsed.length; index += 1) {
    const previous = parsed[index - 1]!.pathComparisonKey;
    const current = parsed[index]!.pathComparisonKey;
    if (current === previous || current.startsWith(`${previous}/`)) throw invalid('artifact path set collides');
  }
  return parsed;
}
/** Called only by the composition root before it can create private artifacts. */
export function enforceOwnerOnlyUmask(): void {
  if (process.platform === 'win32') return;
  if (process.umask() !== 0o077) process.umask(0o077);
  if (process.umask() !== 0o077) throw new Error('SAPILUME_OWNER_ONLY_UMASK_UNAVAILABLE');
}

function rejectFilesystemError(error: unknown, invalid: (detail: string) => Error, detail: string): never {
  const reason = error instanceof Error ? error.message : String(error);
  throw invalid(`${detail}: ${reason}`);
}

function isAlreadyExists(error: unknown): boolean {
  return error instanceof Error && (
    (error as NodeJS.ErrnoException).code === 'EEXIST'
    || error.message.includes('File exists')
    || error.message.includes('already exists')
  );
}

export function directoryIdentity(
  path: string,
  invalid: (detail: string) => Error,
): DirectoryIdentity {
  try {
    const identity = secureNativeFiles.describeDirectory(path, false);
    return { path: identity.path, dev: identity.dev, ino: identity.ino };
  } catch (error) {
    return rejectFilesystemError(error, invalid, 'directory identity cannot be established');
  }
}

/**
 * Reopens a user-visible publication parent through the native owner.  POSIX
 * requires a current-user-owned directory with no group/other write bit;
 * Windows keeps the equivalent descriptor-bound no-reparse discipline.
 */
export function publicationDirectoryIdentity(
  path: string,
  invalid: (detail: string) => Error,
): DirectoryIdentity {
  try {
    const identity = secureNativeFiles.describePublishDirectory(path);
    return { path: identity.path, dev: identity.dev, ino: identity.ino };
  } catch (error) {
    return rejectFilesystemError(error, invalid, 'publication directory is not safe');
  }
}

/** The one owner-only directory profile consumed by portable C and lifecycle E. */
export function ownerOnlyDirectoryIdentity(
  path: string,
  invalid: (detail: string) => Error,
): DirectoryIdentity {
  try {
    const identity = secureNativeFiles.describeDirectory(path, true);
    return { path: identity.path, dev: identity.dev, ino: identity.ino };
  } catch (error) {
    return rejectFilesystemError(error, invalid, 'owner-only directory cannot be verified');
  }
}

function ensureOwnerOnlyScratchDirectory(path: string, invalid: (detail: string) => Error): DirectoryIdentity {
  try {
    const identity = secureNativeFiles.ensureOwnerOnlyScratchDirectory(path);
    return { path: identity.path, dev: identity.dev, ino: identity.ino };
  } catch (error) {
    return rejectFilesystemError(error, invalid, 'owner-only directory cannot be created');
  }
}

function ownerOnlyScratchDirectoryIdentity(
  path: string,
  invalid: (detail: string) => Error,
): DirectoryIdentity {
  try {
    const identity = secureNativeFiles.describeOwnerOnlyScratchDirectory(path);
    return { path: identity.path, dev: identity.dev, ino: identity.ino };
  } catch (error) {
    return rejectFilesystemError(error, invalid, 'owner-only scratch directory cannot be verified');
  }
}

/** The only durable portable root; creation and verification share its native profile. */
export function ensurePortableScratchRoot(
  dataDir: string,
  invalid: (detail: string) => Error,
): DirectoryIdentity {
  const data = directoryIdentity(dataDir, invalid);
  return ensureOwnerOnlyScratchDirectory(join(data.path, PORTABLE_SCRATCH_DIRECTORY), invalid);
}

/**
 * Creates the sole C scratch leaf. The UUID is an operation token, not a
 * filename convention: collisions and pre-existing objects always fail.
 */
export function createPortableScratchLeaf(
  dataDir: string,
  operationToken: string,
  invalid: (detail: string) => Error,
): PortableScratchLeaf {
  if (!UUID_LOWERCASE.test(operationToken)) throw invalid('portable scratch token is not a canonical UUID');
  const root = ensurePortableScratchRoot(dataDir, invalid);
  try {
    const identity = secureNativeFiles.createOwnerOnlyScratchDirectory(root.path, BigInt(root.dev), BigInt(root.ino), operationToken);
    if (!sameDirectory(root, directoryIdentity(dirname(identity.path), invalid))) {
      throw invalid('portable scratch leaf parent identity changed');
    }
    return { token: operationToken, root, path: identity.path, identity: { path: identity.path, dev: identity.dev, ino: identity.ino } };
  } catch (error) {
    if (isAlreadyExists(error)) throw invalid('portable scratch leaf already exists');
    return rejectFilesystemError(error, invalid, 'portable scratch leaf cannot be created');
  }
}

/** Reopens only a durable operation's exact UUID scratch leaf. */
export function openPortableScratchLeaf(
  dataDir: string,
  operationToken: string,
  invalid: (detail: string) => Error,
): PortableScratchLeaf {
  if (!UUID_LOWERCASE.test(operationToken)) throw invalid('portable scratch token is not a canonical UUID');
  const root = ownerOnlyScratchDirectoryIdentity(join(directoryIdentity(dataDir, invalid).path, PORTABLE_SCRATCH_DIRECTORY), invalid);
  const path = join(root.path, operationToken);
  const identity = ownerOnlyScratchDirectoryIdentity(path, invalid);
  if (!sameDirectory(root, directoryIdentity(dirname(identity.path), invalid))) {
    throw invalid('portable scratch leaf parent identity changed');
  }
  return { token: operationToken, root, path: identity.path, identity };
}

/** Returns absent only for a missing exact operation leaf; profile drift still fails closed. */
export function findPortableScratchLeaf(
  dataDir: string,
  operationToken: string,
  invalid: (detail: string) => Error,
): PortableScratchLeaf | null {
  if (!UUID_LOWERCASE.test(operationToken)) throw invalid('portable scratch token is not a canonical UUID');
  const root = ensurePortableScratchRoot(dataDir, invalid);
  const path = join(root.path, operationToken);
  let native: DirectoryIdentity;
  try {
    const identity = secureNativeFiles.describeOwnerOnlyScratchDirectory(path);
    native = { path: identity.path, dev: identity.dev, ino: identity.ino };
  } catch (error) {
    if (error instanceof Error && (error.message.includes('ENOENT:') || (error as NodeJS.ErrnoException).code === 'ENOENT')) return null;
    return rejectFilesystemError(error, invalid, 'portable scratch leaf cannot be reopened');
  }
  if (!sameDirectory(root, directoryIdentity(dirname(native.path), invalid))) {
    throw invalid('portable scratch leaf parent identity changed');
  }
  return { token: operationToken, root, path: native.path, identity: native };
}

/** Lists only names beneath the one verified scratch root; callers still own token and operation matching. */
export function listPortableScratchLeafNames(
  dataDir: string,
  maxEntries: number,
  invalid: (detail: string) => Error,
): readonly string[] {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS) {
    throw invalid('portable scratch entry limit is invalid');
  }
  const root = ensurePortableScratchRoot(dataDir, invalid);
  try {
    return secureNativeFiles.ownerOnlyScratchDirectoryEntries(root.path, maxEntries);
  } catch (error) {
    return rejectFilesystemError(error, invalid, 'portable scratch root cannot be enumerated');
  }
}

/** Deletes only the operation leaf and an explicit, fully verified file denominator. */
export function cleanupPortableScratchLeaf(input: {
  readonly leaf: PortableScratchLeaf;
  readonly ownedLeafNames: readonly string[];
  readonly stabilizeLeafNames?: readonly string[] | undefined;
  readonly invalid: (detail: string) => Error;
}): void {
  const files = verifyPortableScratchFiles(input);
  try {
    for (const file of files.values()) {
      secureNativeFiles.removeOwnerOnlyRegularFile(file.path, BigInt(file.dev), BigInt(file.ino), file.size, file.mtimeNs);
    }
    secureNativeFiles.removeOwnerOnlyScratchDirectory(
      input.leaf.path,
      BigInt(input.leaf.identity.dev),
      BigInt(input.leaf.identity.ino),
      BigInt(input.leaf.root.dev),
      BigInt(input.leaf.root.ino),
    );
  } catch (error) {
    return rejectFilesystemError(error, input.invalid, 'portable scratch cleanup failed');
  }
}

/** Reopens every file in an operation leaf against its exact ownership denominator. */
export function verifyPortableScratchFiles(input: {
  readonly leaf: PortableScratchLeaf;
  readonly ownedLeafNames: readonly string[];
  readonly requiredLeafNames?: readonly string[] | undefined;
  /** Files created by SQLite after the leaf DACL is installed; validate inherited DACL then seal them. */
  readonly stabilizeLeafNames?: readonly string[] | undefined;
  readonly invalid: (detail: string) => Error;
}): ReadonlyMap<string, RegularFileIdentity> {
  const leaf = ownerOnlyScratchDirectoryIdentity(input.leaf.path, input.invalid);
  if (!sameDirectory(leaf, input.leaf.identity) || !sameDirectory(directoryIdentity(dirname(leaf.path), input.invalid), input.leaf.root)) {
    throw input.invalid('portable scratch leaf identity changed before inspection');
  }
  const owned = new Set(input.ownedLeafNames);
  if (owned.size !== input.ownedLeafNames.length || [...owned].some((name) => !isPortableArchiveLeafName(name))) {
    throw input.invalid('portable scratch inspection denominator is invalid');
  }
  const required = new Set(input.requiredLeafNames ?? []);
  if (required.size !== (input.requiredLeafNames?.length ?? 0) || [...required].some((name) => !owned.has(name))) {
    throw input.invalid('portable scratch required denominator is invalid');
  }
  const stabilize = new Set(input.stabilizeLeafNames ?? []);
  if (stabilize.size !== (input.stabilizeLeafNames?.length ?? 0) || [...stabilize].some((name) => !owned.has(name))) {
    throw input.invalid('portable scratch stabilization denominator is invalid');
  }
  const files = new Map<string, RegularFileIdentity>();
  try {
    for (const leafName of secureNativeFiles.ownerOnlyScratchDirectoryEntries(leaf.path, owned.size)) {
      if (!owned.has(leafName)) {
        throw input.invalid('portable scratch leaf contains an unowned entry');
      }
      const path = join(leaf.path, leafName);
      const identity = stabilize.has(leafName)
        ? secureNativeFiles.stabilizeOwnerOnlyScratchRegularFile(path, true)
        : secureNativeFiles.describeOwnerOnlyRegularFile(path, true);
      if (!Number.isSafeInteger(identity.size) || identity.size < 0) throw input.invalid('portable scratch file size is unsafe');
      files.set(leafName, { path: identity.path, dev: identity.dev, ino: identity.ino, size: identity.size, mtimeNs: identity.mtimeNs });
    }
    if ([...required].some((name) => !files.has(name))) throw input.invalid('portable scratch required file is absent');
    return files;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('portable scratch')) throw error;
    return rejectFilesystemError(error, input.invalid, 'portable scratch inspection failed');
  }
}

/** Resolves a regular-file identity through a no-follow parent and final descriptor. */
export function regularFileIdentity(
  path: string,
  invalid: (detail: string) => Error,
  options: { readonly ownerOnly?: boolean; readonly requireSingleLink?: boolean } = {},
): RegularFileIdentity {
  if (!isAbsolute(path)) throw invalid('regular file path must be absolute');
  const found = findOwnerOnlyRegularFile(path, invalid, options);
  if (found === null) throw invalid('regular file is absent');
  return found;
}

/** The only nullable probe: it treats exactly native ENOENT as absent. */
export function findOwnerOnlyRegularFile(
  path: string,
  invalid: (detail: string) => Error,
  options: { readonly ownerOnly?: boolean; readonly requireSingleLink?: boolean } = {},
): RegularFileIdentity | null {
  if (!isAbsolute(path)) throw invalid('regular file path must be absolute');
  try {
    if (options.ownerOnly !== true) throw invalid('regular file identity requires the native owner-only profile');
    const opened = secureNativeFiles.describeOwnerOnlyRegularFile(path, options.requireSingleLink === true);
    if (!Number.isSafeInteger(opened.size) || opened.size < 0) throw invalid('regular file size is unsafe');
    return {
      path: opened.path,
      dev: opened.dev,
      ino: opened.ino,
      size: opened.size,
      mtimeNs: opened.mtimeNs,
    };
  } catch (error) {
    if (error instanceof Error && ((error as NodeJS.ErrnoException).code === 'ENOENT' || error.message.startsWith('ENOENT:'))) return null;
    return rejectFilesystemError(error, invalid, 'regular file identity cannot be established');
  }
}

function sameRegularFile(left: RegularFileIdentity, right: RegularFileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs;
}

function childPath(
  parent: DirectoryIdentity,
  leafName: string,
  invalid: (detail: string) => Error,
  scratch = false,
): string {
  if (!isPortableArchiveLeafName(leafName)) throw invalid('regular file leaf is not canonical');
  const current = scratch ? ownerOnlyScratchDirectoryIdentity(parent.path, invalid) : publicationDirectoryIdentity(parent.path, invalid);
  if (!sameDirectory(current, parent)) throw invalid('regular file parent identity changed');
  return join(current.path, leafName);
}

function leafIsAbsent(parent: DirectoryIdentity, path: string): boolean {
  return secureNativeFiles.ownerOnlyLeafIsAbsent(path, BigInt(parent.dev), BigInt(parent.ino));
}

/**
 * The shared creator for portable staging, snapshot and inventory files.
 * Each bounded write verifies a no-follow exclusive leaf; callers never open
 * a second filesystem path for the same artifact.
 */
export function createOwnerOnlyRegularFileWriter(input: {
  readonly parent: DirectoryIdentity;
  readonly leafName: string;
  /** Scratch files are born with the native inherited profile, then immediately sealed before bytes are written. */
  readonly scratch?: boolean | undefined;
  readonly invalid: (detail: string) => Error;
}): OwnerOnlyRegularFileWriter {
  const scratch = input.scratch === true;
  const path = childPath(input.parent, input.leafName, input.invalid, scratch);
  let fd: number | null = null;
  try {
    const create = scratch
      ? secureNativeFiles.createOwnerOnlyScratchRegularFile
      : secureNativeFiles.createOwnerOnlyRegularFile;
    fd = create(input.parent.path, BigInt(input.parent.dev), BigInt(input.parent.ino), input.leafName);
  } catch (error) {
    if (fd !== null) closeSync(fd);
    if (isAlreadyExists(error)) throw input.invalid('regular file leaf already exists');
    return rejectFilesystemError(error, input.invalid, 'regular file cannot be created');
  }
  let finished = false;
  const requireOpen = (): number => {
    if (fd === null || finished) throw input.invalid('regular file writer is closed');
    return fd;
  };
  return Object.freeze({
    path,
    async write(bytes: Buffer): Promise<void> {
      const descriptor = requireOpen();
      if (!Buffer.isBuffer(bytes) || bytes.length > 1024 * 1024 + 56) throw input.invalid('regular file write exceeds the bounded frame size');
      // Partial writes are retried only against the same held descriptor; the
      // offset is strictly monotonic and bounded by this one frame.
      for (let offset = 0; offset < bytes.length;) {
        const written = writeSync(descriptor, bytes, offset, bytes.length - offset);
        if (written <= 0) throw input.invalid('regular file write made no progress');
        offset += written;
      }
    },
    finish(): RegularFileIdentity {
      const descriptor = requireOpen();
      try {
        fsyncSync(descriptor);
        closeSync(descriptor);
        fd = null;
        const identity = regularFileIdentity(path, input.invalid, { ownerOnly: true, requireSingleLink: true });
        const parent = scratch
          ? ownerOnlyScratchDirectoryIdentity(dirname(identity.path), input.invalid)
          : publicationDirectoryIdentity(dirname(identity.path), input.invalid);
        if (!sameDirectory(parent, input.parent)) {
          throw input.invalid('regular file parent identity changed after close');
        }
        finished = true;
        return identity;
      } catch (error) {
        // A failed fsync/close is not a finished artifact.  Keep its identity
        // removable by discard() so the owning operation cannot strand a
        // partial external staging file.
        if (fd !== null) {
          fd = null;
          try { closeSync(descriptor); } catch { /* discard verifies and removes the leaf below */ }
        }
        throw error;
      }
    },
    discard(): void {
      if (fd !== null) {
        closeSync(fd);
        fd = null;
      }
      if (!finished) {
        const identity = regularFileIdentity(path, input.invalid, { ownerOnly: true, requireSingleLink: true });
        const parent = scratch
          ? ownerOnlyScratchDirectoryIdentity(dirname(identity.path), input.invalid)
          : publicationDirectoryIdentity(dirname(identity.path), input.invalid);
        if (!sameDirectory(parent, input.parent)) {
          throw input.invalid('regular file parent identity changed before discard');
        }
        try {
          secureNativeFiles.removeOwnerOnlyRegularFile(identity.path, BigInt(identity.dev), BigInt(identity.ino), identity.size, identity.mtimeNs);
        } catch (error) {
          return rejectFilesystemError(error, input.invalid, 'regular file discard failed');
        }
      }
      finished = true;
    },
  });
}

/**
 * Atomically reserves an empty owner-only leaf for a library that only accepts
 * a path (SQLite's online-backup API).  The caller still reopens by identity
 * after that library returns; this prevents a pre-existing path from becoming
 * an implicit backup target.
 */
export function reserveOwnerOnlyRegularFile(input: {
  readonly parent: DirectoryIdentity;
  readonly leafName: string;
  readonly scratch?: boolean | undefined;
  readonly invalid: (detail: string) => Error;
}): RegularFileIdentity {
  return createOwnerOnlyRegularFileWriter(input).finish();
}

/** Reopens one exact owner-only file by identity and yields fixed-size chunks. */
export async function* readOwnerOnlyRegularFileChunks(input: {
  readonly expected: RegularFileIdentity;
  readonly invalid: (detail: string) => Error;
  readonly chunkBytes?: number | undefined;
  readonly requireSingleLink?: boolean | undefined;
}): AsyncIterable<Buffer> {
  const chunkBytes = input.chunkBytes ?? 1024 * 1024;
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > 1024 * 1024) throw input.invalid('regular file read chunk is invalid');
  const requireSingleLink = input.requireSingleLink ?? true;
  const before = regularFileIdentity(input.expected.path, input.invalid, { ownerOnly: true, requireSingleLink });
  if (!sameRegularFile(before, input.expected)) throw input.invalid('regular file identity changed before reopen');
  const fd = secureNativeFiles.openOwnerOnlyRegularFile(
    before.path,
    BigInt(before.dev),
    BigInt(before.ino),
    before.size,
    before.mtimeNs,
    requireSingleLink,
  );
  try {
    for (let position = 0; position < before.size;) {
      const buffer = Buffer.allocUnsafe(Math.min(chunkBytes, before.size - position));
      const read = readSync(fd, buffer, 0, buffer.length, position);
      if (read <= 0) throw input.invalid('regular file read made no progress');
      position += read;
      yield read === buffer.length ? buffer : buffer.subarray(0, read);
    }
  } finally {
    closeSync(fd);
  }
  const after = regularFileIdentity(input.expected.path, input.invalid, { ownerOnly: true, requireSingleLink });
  if (!sameRegularFile(after, input.expected)) throw input.invalid('regular file identity changed after read');
}

/**
 * The shared single-file publication primitive. A caller owns its staging
 * bytes and hash; this owner only proves path identity, absence and durable
 * atomic publication without reinterpreting the caller's format.
 */
export function publishRegularFileNoFollow(input: {
  readonly stagingPath: string;
  readonly stagingIdentity: RegularFileIdentity;
  readonly destination: TargetDestination;
  readonly invalid: (detail: string) => Error;
}): RegularFileIdentity {
  const staging = regularFileIdentity(input.stagingPath, input.invalid, {
    ownerOnly: true,
    requireSingleLink: true,
  });
  if (!sameRegularFile(staging, input.stagingIdentity)) {
    throw input.invalid('staging regular file identity changed');
  }
  const parent = publicationDirectoryIdentity(dirname(input.destination.path), input.invalid);
  if (!sameDirectory(parent, input.destination.parent) || !sameDirectory(parent, publicationDirectoryIdentity(dirname(staging.path), input.invalid))) {
    throw input.invalid('single-file publication parent identity changed');
  }
  try {
    const published = secureNativeFiles.publishOwnerOnlyRegularFile(
      staging.path,
      input.destination.path,
      BigInt(staging.dev),
      BigInt(staging.ino),
      staging.size,
      staging.mtimeNs,
      BigInt(parent.dev),
      BigInt(parent.ino),
    );
    if (!sameRegularFile(staging, published) || !sameDirectory(parent, directoryIdentity(dirname(published.path), input.invalid))) {
      throw input.invalid('single-file publication identity changed');
    }
    return published;
  } catch (error) {
    return rejectFilesystemError(error, input.invalid, 'single-file publication could not link staged bytes');
  }
}

/** Removes only a still-matching, owner-only regular artifact. */
export function unlinkRegularFileNoFollow(
  path: string,
  expected: RegularFileIdentity,
  invalid: (detail: string) => Error,
): void {
  const current = regularFileIdentity(path, invalid, { ownerOnly: true });
  if (!sameRegularFile(current, expected)) throw invalid('regular file identity changed before cleanup');
  try {
    secureNativeFiles.removeOwnerOnlyRegularFile(current.path, BigInt(current.dev), BigInt(current.ino), current.size, current.mtimeNs);
  } catch (error) {
    return rejectFilesystemError(error, invalid, 'regular file cleanup failed');
  }
}

export function sameDirectory(
  left: { readonly dev: number | bigint; readonly ino: number | bigint },
  right: { readonly dev: number | bigint; readonly ino: number | bigint },
): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

/** Atomically publishes one complete owner-only directory without replacement. */
export function publishOwnerOnlyDirectory(input: {
  readonly staging: DirectoryIdentity;
  readonly destinationPath: string;
  readonly parent: DirectoryIdentity;
  readonly invalid: (detail: string) => Error;
}): DirectoryIdentity {
  if (dirname(input.staging.path) !== input.parent.path || dirname(input.destinationPath) !== input.parent.path) {
    throw input.invalid('directory publication does not share one parent');
  }
  const staging = ownerOnlyDirectoryIdentity(input.staging.path, input.invalid);
  const parent = ownerOnlyDirectoryIdentity(input.parent.path, input.invalid);
  if (!sameDirectory(staging, input.staging) || !sameDirectory(parent, input.parent)) {
    throw input.invalid('directory publication identity changed');
  }
  try {
    const published = secureNativeFiles.publishOwnerOnlyDirectory(
      staging.path, input.destinationPath, BigInt(staging.dev), BigInt(staging.ino), BigInt(parent.dev), BigInt(parent.ino),
    );
    return { path: published.path, dev: published.dev, ino: published.ino };
  } catch (error) {
    return rejectFilesystemError(error, input.invalid, 'owner-only directory publication failed');
  }
}

export function inside(candidate: string, parent: string): boolean {
  return candidate === parent || candidate.startsWith(parent + sep);
}

export function fsyncDirectory(path: string): void {
  secureNativeFiles.syncDirectory(path);
}

/** Flushes one already verified regular file without taking ownership of its bytes. */
export function fsyncFile(path: string): void {
  secureNativeFiles.syncRegularFile(path);
}

export function ensureFreeSpace(
  path: string,
  requiredBytes: number,
  insufficient: (detail: string) => Error,
): void {
  if (!Number.isSafeInteger(requiredBytes) || requiredBytes < 0) {
    throw insufficient('filesystem capacity request is invalid');
  }
  const nativeAvailable = secureNativeFiles.availableBytes(path);
  const available = nativeAvailable > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(nativeAvailable);
  if (!Number.isSafeInteger(available) || available < requiredBytes) {
    throw insufficient(`filesystem needs ${requiredBytes} free bytes`);
  }
}

export interface TargetDestination {
  path: string;
  parent: DirectoryIdentity;
  managed: boolean;
  /**
   * The normalized user spelling used to reopen a durable portable target.
   * It is intentionally not a resolved/canonical filesystem location.
   */
  requestedParentPath?: string;
}

/** Durable no-follow binding for one target that did not exist when chosen. */
export interface PortableTargetBinding {
  readonly parentIdentityScj1: Buffer;
  readonly leafName: string;
  readonly pathToken: string;
}

/** Creates the durable intent binding without resolving the nonexistent target leaf. */
export function portableTargetBinding(destination: TargetDestination, invalid: (detail: string) => Error): PortableTargetBinding {
  const requestedParentPath = destination.requestedParentPath ?? dirname(destination.path);
  if (!isAbsolute(requestedParentPath)) throw invalid('portable target parent path is invalid');
  const parent = publicationDirectoryIdentity(requestedParentPath, invalid);
  if (!sameDirectory(parent, destination.parent)) throw invalid('portable target parent identity changed');
  const leafName = basename(destination.path);
  if (!isPortableArchiveLeafName(leafName) || join(parent.path, leafName) !== destination.path
    || !leafIsAbsent(parent, destination.path)) {
    throw invalid('portable target leaf is not absent and canonical');
  }
  try {
    return {
      parentIdentityScj1: portableDirectoryIdentityScj1(parent),
      leafName,
      pathToken: portableTargetPathToken({ leafName, parentPath: requestedParentPath }),
    };
  } catch {
    throw invalid('portable target path token is invalid');
  }
}

/** Reopens exactly one persisted intent and proves its parent did not drift. */
export function reopenPortableTarget(input: {
  readonly binding: PortableTargetBinding;
  readonly invalid: (detail: string) => Error;
}): TargetDestination {
  const decoded = parsePortableTargetPathToken(input.binding.pathToken, () => { throw input.invalid('portable target path token is invalid'); });
  if (decoded.leafName !== input.binding.leafName || !Buffer.isBuffer(input.binding.parentIdentityScj1)) {
    throw input.invalid('portable target binding is invalid');
  }
  const identity = parsePortableDirectoryIdentity(input.binding.parentIdentityScj1, () => { throw input.invalid('portable target parent identity is invalid'); });
  const parent = publicationDirectoryIdentity(decoded.parentPath, input.invalid);
  if (parent.dev.toString() !== identity.dev || parent.ino.toString() !== identity.ino) {
    throw input.invalid('portable target parent identity changed');
  }
  return { path: join(parent.path, decoded.leafName), parent, managed: false };
}

export function createManagedDestination(input: {
  readonly dataDir: string;
  readonly requested: string | undefined;
  readonly defaultPath: () => string;
  readonly invalid: (detail: string) => Error;
  readonly requiredExtension?: string;
  readonly sameFilesystemAsDataDir?: boolean;
}): TargetDestination {
  const { invalid } = input;
  const destination = input.requested === undefined ? input.defaultPath() : input.requested;
  if (!isAbsolute(destination)) throw invalid('destination must be absolute');
  if (input.requiredExtension !== undefined && !destination.endsWith(input.requiredExtension)) {
    throw invalid(`destination must end with ${input.requiredExtension}`);
  }
  const parent = publicationDirectoryIdentity(dirname(destination), invalid);
  const data = directoryIdentity(input.dataDir, invalid);
  const managed = input.requested === undefined;
  if (!managed && inside(parent.path, data.path)) {
    throw invalid('custom destination must be outside the Sapilume data directory');
  }
  // A publisher that renames a staged directory into place cannot cross
  // filesystems; the cross-device case is rejected here with the typed
  // destination error instead of a raw EXDEV at publish time.
  if (input.sameFilesystemAsDataDir === true && parent.dev !== data.dev) {
    throw invalid('destination must be on the same filesystem as the Sapilume data directory');
  }
  const leaf = resolve(destination);
  if (dirname(leaf) !== resolve(dirname(destination))) {
    throw invalid('destination leaf is not stable');
  }
  const leafName = basename(leaf);
  if (!isPortableArchiveLeafName(leafName)) throw invalid('destination leaf is not canonical');
  const path = join(parent.path, leafName);
  if (!leafIsAbsent(parent, path)) throw invalid('destination already exists');
  return { path, parent, managed, requestedParentPath: resolve(dirname(destination)) };
}
