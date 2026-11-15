import { createHash } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, readSync, writeSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { type RootIdentityV1, verifyRootIdentityV1 } from './root-identity-v1.js';
import {
  isPortableArchiveLeafName,
  parsePortableDirectoryIdentity,
  parsePortableTargetPathToken,
  portableDirectoryIdentityScj1,
  portableTargetPathToken,
} from '../modules/data-lifecycle/portable-archive-facts.js';

export {
  type ArtifactPathV1,
  parseArtifactPathV1,
  validateArtifactPathSetV1,
} from './artifact-path-v1.js';

/** Shared filesystem identity, publication, permission and managed-target owner. */
export interface DirectoryIdentity {
  path: string;
  dev: number | bigint;
  ino: number | bigint;
}

export { type RootIdentityV1, rootIdentityV1, samePersistentRootIdentityV1, verifyRootIdentityV1 } from './root-identity-v1.js';
export interface RegularFileIdentity {
  path: string;
  dev: number | bigint;
  ino: number | bigint;
  size: number;
  mtimeNs: bigint;
  /** POSIX ctime / Windows ChangeTime. Transient path identity, never a portable receipt field. */
  changeNs: bigint;
  /** Present only when the current process produced and hashed the exact bytes. Never a portable receipt field. */
  contentSha256?: string;
}

export interface OwnerOnlyRegularFileWriter {
  readonly path: string;
  /** Rechecks the still-open descriptor against its owner-only path before any bytes are written. */
  createdIdentity(): RegularFileIdentity;
  write(bytes: Buffer): Promise<void>;
  finish(): RegularFileIdentity;
  /** Discards an unfinished file through the same identity-pinned owner. */
  discard(): void;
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
  return (
    error instanceof Error &&
    ((error as NodeJS.ErrnoException).code === 'EEXIST' || error.message.includes('File exists') || error.message.includes('already exists'))
  );
}

export function directoryIdentity(path: string, invalid: (detail: string) => Error): DirectoryIdentity {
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
export function publicationDirectoryIdentity(path: string, invalid: (detail: string) => Error): DirectoryIdentity {
  try {
    const identity = secureNativeFiles.describePublishDirectory(path);
    return { path: identity.path, dev: identity.dev, ino: identity.ino };
  } catch (error) {
    return rejectFilesystemError(error, invalid, 'publication directory is not safe');
  }
}

/** The one owner-only directory profile consumed by portable C and lifecycle E. */
export function ownerOnlyDirectoryIdentity(path: string, invalid: (detail: string) => Error, expected?: RootIdentityV1): DirectoryIdentity {
  try {
    const identity = secureNativeFiles.describeDirectory(path, true);
    if (expected !== undefined) {
      const persistent = verifyRootIdentityV1(path, expected, invalid, expected.platform);
      if (identity.dev !== BigInt(persistent.deviceIdDecimal) || identity.ino !== BigInt(persistent.inodeDecimal)) {
        throw invalid('prepared parent changed while reopening');
      }
    }
    return { path: identity.path, dev: identity.dev, ino: identity.ino };
  } catch (error) {
    return rejectFilesystemError(error, invalid, 'owner-only directory cannot be verified');
  }
}

export function ownerOnlyScratchDirectoryIdentity(path: string, invalid: (detail: string) => Error): DirectoryIdentity {
  try {
    const identity = secureNativeFiles.describeOwnerOnlyScratchDirectory(path);
    return { path: identity.path, dev: identity.dev, ino: identity.ino };
  } catch (error) {
    return rejectFilesystemError(error, invalid, 'owner-only scratch directory cannot be verified');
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
      changeNs: opened.changeNs,
    };
  } catch (error) {
    if (error instanceof Error && ((error as NodeJS.ErrnoException).code === 'ENOENT' || error.message.startsWith('ENOENT:'))) return null;
    return rejectFilesystemError(error, invalid, 'regular file identity cannot be established');
  }
}

function sameRegularFile(left: RegularFileIdentity, right: RegularFileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs && left.changeNs === right.changeNs;
}

function sameRegularFileAfterLink(left: RegularFileIdentity, right: RegularFileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs;
}

function childPath(parent: DirectoryIdentity, leafName: string, invalid: (detail: string) => Error, scratch = false): string {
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
    const create = scratch ? secureNativeFiles.createOwnerOnlyScratchRegularFile : secureNativeFiles.createOwnerOnlyRegularFile;
    fd = create(input.parent.path, BigInt(input.parent.dev), BigInt(input.parent.ino), input.leafName);
  } catch (error) {
    if (fd !== null) closeSync(fd);
    if (isAlreadyExists(error)) throw input.invalid('regular file leaf already exists');
    return rejectFilesystemError(error, input.invalid, 'regular file cannot be created');
  }
  let createdDescriptor: ReturnType<typeof fstatSync> | null = null;
  const captureCreatedDescriptor = (descriptor: number): ReturnType<typeof fstatSync> => {
    const created = fstatSync(descriptor, { bigint: true });
    if (!created.isFile() || created.nlink !== 1n || created.dev === 0n || created.ino === 0n || created.size !== 0n) {
      throw input.invalid('created regular file descriptor identity is invalid');
    }
    createdDescriptor = created;
    return created;
  };
  try {
    captureCreatedDescriptor(fd);
  } catch (error) {
    try {
      closeSync(fd);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'created regular file identity and descriptor cleanup both failed');
    }
    throw error;
  }
  let finished = false;
  let bytesWritten = 0;
  let closedIdentity: RegularFileIdentity | null = null;
  const contentHash = createHash('sha256');
  const requireOpen = (): number => {
    if (fd === null || finished) throw input.invalid('regular file writer is closed');
    return fd;
  };
  const descriptorIdentity = (descriptor: number): RegularFileIdentity => {
    const opened = fstatSync(descriptor, { bigint: true });
    const created = createdDescriptor;
    if (
      !opened.isFile() ||
      opened.nlink !== 1n ||
      created === null ||
      opened.dev !== created.dev ||
      opened.ino !== created.ino ||
      !Number.isSafeInteger(Number(opened.size))
    ) {
      throw input.invalid('created regular file descriptor identity changed');
    }
    return {
      path,
      dev: opened.dev,
      ino: opened.ino,
      size: Number(opened.size),
      mtimeNs: opened.mtimeNs,
      changeNs: opened.ctimeNs,
    };
  };
  const sameCreatedFile = (current: RegularFileIdentity): boolean => {
    const created = createdDescriptor;
    return created === null || (current.dev === created.dev && current.ino === created.ino);
  };
  return Object.freeze({
    path,
    createdIdentity(): RegularFileIdentity {
      const descriptor = requireOpen();
      if (bytesWritten !== 0) throw input.invalid('created regular file identity is no longer pre-write');
      if (createdDescriptor === null) captureCreatedDescriptor(descriptor);
      const opened = descriptorIdentity(descriptor);
      const identity = regularFileIdentity(path, input.invalid, { ownerOnly: true, requireSingleLink: true });
      const parent = scratch
        ? ownerOnlyScratchDirectoryIdentity(dirname(identity.path), input.invalid)
        : publicationDirectoryIdentity(dirname(identity.path), input.invalid);
      if (!sameDirectory(parent, input.parent) || !sameRegularFile(identity, opened)) {
        throw input.invalid('created regular file identity changed before first write');
      }
      return identity;
    },
    async write(bytes: Buffer): Promise<void> {
      const descriptor = requireOpen();
      if (!Buffer.isBuffer(bytes) || bytes.length > 1024 * 1024 + 56) throw input.invalid('regular file write exceeds the bounded frame size');
      // Partial writes are retried only against the same held descriptor; the
      // offset is strictly monotonic and bounded by this one frame.
      for (let offset = 0; offset < bytes.length; ) {
        const written = writeSync(descriptor, bytes, offset, bytes.length - offset);
        if (written <= 0) throw input.invalid('regular file write made no progress');
        offset += written;
      }
      bytesWritten += bytes.length;
      if (!Number.isSafeInteger(bytesWritten)) throw input.invalid('regular file writer byte count is unsafe');
      contentHash.update(bytes);
    },
    finish(): RegularFileIdentity {
      const descriptor = requireOpen();
      try {
        fsyncSync(descriptor);
        if (createdDescriptor !== null) {
          closedIdentity = descriptorIdentity(descriptor);
          if (closedIdentity.size !== bytesWritten) throw input.invalid('regular file writer byte count changed');
        }
        closeSync(descriptor);
        fd = null;
        const identity = regularFileIdentity(path, input.invalid, { ownerOnly: true, requireSingleLink: true });
        const parent = scratch
          ? ownerOnlyScratchDirectoryIdentity(dirname(identity.path), input.invalid)
          : publicationDirectoryIdentity(dirname(identity.path), input.invalid);
        if (!sameDirectory(parent, input.parent) || (closedIdentity !== null && !sameRegularFile(identity, closedIdentity))) {
          throw input.invalid('regular file parent identity changed after close');
        }
        finished = true;
        return { ...identity, contentSha256: contentHash.digest('hex') };
      } catch (error) {
        if (createdDescriptor === null) {
          if (fd !== null) {
            fd = null;
            try {
              closeSync(descriptor);
            } catch {
              /* discard reopens and validates the unfinished leaf below */
            }
          }
          throw error;
        }
        const cleanupErrors: unknown[] = [];
        if (fd !== null) {
          fd = null;
          try {
            closeSync(descriptor);
          } catch (cleanupError) {
            cleanupErrors.push(cleanupError);
          }
        }
        if (cleanupErrors.length > 0) throw new AggregateError([error, ...cleanupErrors], 'regular file finalization and descriptor cleanup both failed');
        throw error;
      }
    },
    discard(): void {
      if (fd !== null) {
        if (createdDescriptor === null) {
          closeSync(fd);
          fd = null;
        } else {
          const descriptor = fd;
          fd = null;
          const cleanupErrors: unknown[] = [];
          try {
            closedIdentity = descriptorIdentity(descriptor);
          } catch (error) {
            cleanupErrors.push(error);
          }
          try {
            closeSync(descriptor);
          } catch (error) {
            cleanupErrors.push(error);
          }
          if (cleanupErrors.length === 1) throw cleanupErrors[0];
          if (cleanupErrors.length > 1) throw new AggregateError(cleanupErrors, 'regular file identity and descriptor cleanup both failed');
        }
      }
      if (!finished) {
        const identity = regularFileIdentity(path, input.invalid, { ownerOnly: true, requireSingleLink: true });
        const parent = scratch
          ? ownerOnlyScratchDirectoryIdentity(dirname(identity.path), input.invalid)
          : publicationDirectoryIdentity(dirname(identity.path), input.invalid);
        if (!sameDirectory(parent, input.parent) || !sameCreatedFile(identity) || (closedIdentity !== null && !sameRegularFile(identity, closedIdentity))) {
          throw input.invalid('regular file parent identity changed before discard');
        }
        try {
          secureNativeFiles.removeOwnerOnlyRegularFile(
            identity.path,
            BigInt(identity.dev),
            BigInt(identity.ino),
            identity.size,
            identity.mtimeNs,
            identity.changeNs,
          );
        } catch (error) {
          rejectFilesystemError(error, input.invalid, 'regular file discard failed');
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
    before.changeNs,
    requireSingleLink,
  );
  const contentHash = input.expected.contentSha256 === undefined ? null : createHash('sha256');
  try {
    for (let position = 0; position < before.size; ) {
      const buffer = Buffer.allocUnsafe(Math.min(chunkBytes, before.size - position));
      const read = readSync(fd, buffer, 0, buffer.length, position);
      if (read <= 0) throw input.invalid('regular file read made no progress');
      position += read;
      const chunk = read === buffer.length ? buffer : buffer.subarray(0, read);
      contentHash?.update(chunk);
      yield chunk;
    }
  } finally {
    closeSync(fd);
  }
  const after = regularFileIdentity(input.expected.path, input.invalid, { ownerOnly: true, requireSingleLink });
  if (!sameRegularFile(after, input.expected)) throw input.invalid('regular file identity changed after read');
  if (contentHash !== null && contentHash.digest('hex') !== input.expected.contentSha256) {
    throw input.invalid('regular file content changed before read');
  }
}

function assertRegularFileContent(
  expected: RegularFileIdentity,
  invalid: (detail: string) => Error,
  requireSingleLink: boolean,
  whileWriteDenied?: () => void,
): boolean {
  if (expected.contentSha256 === undefined) return false;
  const before = regularFileIdentity(expected.path, invalid, { ownerOnly: true, requireSingleLink });
  if (!sameRegularFile(before, expected)) throw invalid('regular file identity changed before content verification');
  const fd = secureNativeFiles.openOwnerOnlyRegularFile(
    before.path,
    BigInt(before.dev),
    BigInt(before.ino),
    before.size,
    before.mtimeNs,
    before.changeNs,
    requireSingleLink,
  );
  try {
    const hash = createHash('sha256');
    for (let position = 0; position < before.size; ) {
      const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, before.size - position));
      const read = readSync(fd, buffer, 0, buffer.length, position);
      if (read <= 0) throw invalid('regular file content verification made no progress');
      position += read;
      hash.update(read === buffer.length ? buffer : buffer.subarray(0, read));
    }
    if (hash.digest('hex') !== expected.contentSha256) throw invalid('regular file content changed');
    const after = regularFileIdentity(expected.path, invalid, { ownerOnly: true, requireSingleLink });
    if (!sameRegularFile(after, expected)) throw invalid('regular file identity changed after content verification');
    whileWriteDenied?.();
  } finally {
    closeSync(fd);
  }
  return true;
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
  assertRegularFileContent(input.stagingIdentity, input.invalid, true);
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
      staging.changeNs,
      BigInt(parent.dev),
      BigInt(parent.ino),
    );
    // Creating the destination hard link legitimately advances ctime/ChangeTime.
    if (!sameRegularFileAfterLink(staging, published) || !sameDirectory(parent, directoryIdentity(dirname(published.path), input.invalid))) {
      throw input.invalid('single-file publication identity changed');
    }
    return input.stagingIdentity.contentSha256 === undefined ? published : { ...published, contentSha256: input.stagingIdentity.contentSha256 };
  } catch (error) {
    return rejectFilesystemError(error, input.invalid, 'single-file publication could not link staged bytes');
  }
}

/** Removes only a still-matching, owner-only regular artifact. */
export function unlinkRegularFileNoFollow(path: string, expected: RegularFileIdentity, invalid: (detail: string) => Error): void {
  const current = regularFileIdentity(path, invalid, { ownerOnly: true });
  if (!sameRegularFile(current, expected)) throw invalid('regular file identity changed before cleanup');
  try {
    const remove = () =>
      secureNativeFiles.removeOwnerOnlyRegularFile(current.path, BigInt(current.dev), BigInt(current.ino), current.size, current.mtimeNs, current.changeNs);
    if (assertRegularFileContent(expected, invalid, false, remove)) fsyncDirectory(dirname(current.path));
    else remove();
  } catch (error) {
    rejectFilesystemError(error, invalid, 'regular file cleanup failed');
  }
}

/** Removes the old name after no-replace hard-link publication advanced the inode's change time. */
export function unlinkPublishedStagingRegularFileNoFollow(stagingPath: string, published: RegularFileIdentity, invalid: (detail: string) => Error): void {
  if (stagingPath === published.path || dirname(stagingPath) !== dirname(published.path)) {
    throw invalid('published staging path is not one distinct sibling');
  }
  // The native publish result is the post-link identity of the same inode, so
  // it is also the only valid cleanup identity for the old sibling name.
  unlinkRegularFileNoFollow(stagingPath, published, invalid);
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
      staging.path,
      input.destinationPath,
      BigInt(staging.dev),
      BigInt(staging.ino),
      BigInt(parent.dev),
      BigInt(parent.ino),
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

export function ensureFreeSpace(path: string, requiredBytes: number, insufficient: (detail: string) => Error): void {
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
  if (!isPortableArchiveLeafName(leafName) || join(parent.path, leafName) !== destination.path || !leafIsAbsent(parent, destination.path)) {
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
export function reopenPortableTarget(input: { readonly binding: PortableTargetBinding; readonly invalid: (detail: string) => Error }): TargetDestination {
  const decoded = parsePortableTargetPathToken(input.binding.pathToken, () => {
    throw input.invalid('portable target path token is invalid');
  });
  if (decoded.leafName !== input.binding.leafName || !Buffer.isBuffer(input.binding.parentIdentityScj1)) {
    throw input.invalid('portable target binding is invalid');
  }
  const identity = parsePortableDirectoryIdentity(input.binding.parentIdentityScj1, () => {
    throw input.invalid('portable target parent identity is invalid');
  });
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
  if (input.requiredExtension !== undefined && !destination.toLowerCase().endsWith(input.requiredExtension.toLowerCase())) {
    throw invalid(`destination must end with ${input.requiredExtension}`);
  }
  const parent = publicationDirectoryIdentity(dirname(destination), invalid);
  const data = directoryIdentity(input.dataDir, invalid);
  const managed = input.requested === undefined;
  if (!managed) {
    let withinData: boolean;
    try {
      withinData =
        process.platform === 'win32'
          ? secureNativeFiles.windowsDirectoryIsWithin(parent.path, BigInt(parent.dev), BigInt(parent.ino), data.path, BigInt(data.dev), BigInt(data.ino))
          : inside(parent.path, data.path);
    } catch (error) {
      return rejectFilesystemError(error, invalid, 'destination directory ancestry cannot be established');
    }
    if (withinData) throw invalid('custom destination must be outside the Sapilume data directory');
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
