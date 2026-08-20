import { dirname, join } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { isPortableArchiveLeafName } from '../modules/data-lifecycle/portable-archive-facts.js';
import { PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS } from '../modules/data-lifecycle/portable-archive-limits.js';
import {
  directoryIdentity,
  ownerOnlyScratchDirectoryIdentity,
  sameDirectory,
  type DirectoryIdentity,
  type RegularFileIdentity,
} from './fs-target-discipline.js';

export interface PortableScratchLeaf {
  readonly token: string;
  readonly root: DirectoryIdentity;
  readonly path: string;
  readonly identity: DirectoryIdentity;
}

export const PORTABLE_SCRATCH_DIRECTORY = '.sapilume-portable-scratch';

const UUID_LOWERCASE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export function isPortableScratchToken(value: string): boolean {
  return UUID_LOWERCASE.test(value);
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

function ensureOwnerOnlyScratchDirectory(path: string, invalid: (detail: string) => Error): DirectoryIdentity {
  try {
    const identity = secureNativeFiles.ensureOwnerOnlyScratchDirectory(path);
    return { path: identity.path, dev: identity.dev, ino: identity.ino };
  } catch (error) {
    return rejectFilesystemError(error, invalid, 'owner-only directory cannot be created');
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

/** Creates the sole portable scratch leaf; collisions and pre-existing objects always fail. */
export function createPortableScratchLeaf(
  dataDir: string,
  operationToken: string,
  invalid: (detail: string) => Error,
): PortableScratchLeaf {
  if (!UUID_LOWERCASE.test(operationToken)) throw invalid('portable scratch token is not a canonical UUID');
  const root = ensurePortableScratchRoot(dataDir, invalid);
  try {
    const identity = secureNativeFiles.createOwnerOnlyScratchDirectory(
      root.path, BigInt(root.dev), BigInt(root.ino), operationToken,
    );
    if (!sameDirectory(root, directoryIdentity(dirname(identity.path), invalid))) {
      throw invalid('portable scratch leaf parent identity changed');
    }
    return {
      token: operationToken,
      root,
      path: identity.path,
      identity: { path: identity.path, dev: identity.dev, ino: identity.ino },
    };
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
  const root = ownerOnlyScratchDirectoryIdentity(
    join(directoryIdentity(dataDir, invalid).path, PORTABLE_SCRATCH_DIRECTORY), invalid,
  );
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
    if (error instanceof Error && (error.message.includes('ENOENT:') || (error as NodeJS.ErrnoException).code === 'ENOENT')) {
      return null;
    }
    return rejectFilesystemError(error, invalid, 'portable scratch leaf cannot be reopened');
  }
  if (!sameDirectory(root, directoryIdentity(dirname(native.path), invalid))) {
    throw invalid('portable scratch leaf parent identity changed');
  }
  return { token: operationToken, root, path: native.path, identity: native };
}

/** Lists names beneath the verified root; callers own token and operation matching. */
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
      secureNativeFiles.removeOwnerOnlyRegularFile(
        file.path, BigInt(file.dev), BigInt(file.ino), file.size, file.mtimeNs,
      );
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

/** Removes the generation-local scratch owner only after proving it has no live operation leaves. */
export function cleanupEmptyPortableScratchRoot(
  dataDir: string,
  invalid: (detail: string) => Error,
): void {
  const parent = directoryIdentity(dataDir, invalid);
  const path = join(parent.path, PORTABLE_SCRATCH_DIRECTORY);
  if (secureNativeFiles.ownerOnlyLeafIsAbsent(path, BigInt(parent.dev), BigInt(parent.ino))) return;
  const root = ownerOnlyScratchDirectoryIdentity(path, invalid);
  try {
    if (secureNativeFiles.ownerOnlyScratchDirectoryEntries(root.path, 1).length !== 0) {
      throw invalid('portable scratch root still owns a live operation leaf');
    }
    secureNativeFiles.removeOwnerOnlyScratchDirectory(
      root.path,
      BigInt(root.dev),
      BigInt(root.ino),
      BigInt(parent.dev),
      BigInt(parent.ino),
    );
  } catch (error) {
    if (error instanceof Error && error.message.includes('portable scratch root')) throw error;
    return rejectFilesystemError(error, invalid, 'portable scratch root cleanup failed');
  }
}

/** Reopens every file in an operation leaf against its exact ownership denominator. */
export function verifyPortableScratchFiles(input: {
  readonly leaf: PortableScratchLeaf;
  readonly ownedLeafNames: readonly string[];
  readonly requiredLeafNames?: readonly string[] | undefined;
  readonly stabilizeLeafNames?: readonly string[] | undefined;
  readonly invalid: (detail: string) => Error;
}): ReadonlyMap<string, RegularFileIdentity> {
  const leaf = ownerOnlyScratchDirectoryIdentity(input.leaf.path, input.invalid);
  if (!sameDirectory(leaf, input.leaf.identity)
    || !sameDirectory(directoryIdentity(dirname(leaf.path), input.invalid), input.leaf.root)) {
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
      if (!owned.has(leafName)) throw input.invalid('portable scratch leaf contains an unowned entry');
      const path = join(leaf.path, leafName);
      const identity = stabilize.has(leafName)
        ? secureNativeFiles.stabilizeOwnerOnlyScratchRegularFile(path, true)
        : secureNativeFiles.describeOwnerOnlyRegularFile(path, true);
      if (!Number.isSafeInteger(identity.size) || identity.size < 0) {
        throw input.invalid('portable scratch file size is unsafe');
      }
      files.set(leafName, {
        path: identity.path,
        dev: identity.dev,
        ino: identity.ino,
        size: identity.size,
        mtimeNs: identity.mtimeNs,
      });
    }
    if ([...required].some((name) => !files.has(name))) {
      throw input.invalid('portable scratch required file is absent');
    }
    return files;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('portable scratch')) throw error;
    return rejectFilesystemError(error, input.invalid, 'portable scratch inspection failed');
  }
}
