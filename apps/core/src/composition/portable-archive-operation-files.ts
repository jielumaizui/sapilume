import { createHash } from 'node:crypto';

import { parsePortableFileIdentity, portableFileIdentityScj1 } from '../modules/data-lifecycle/portable-archive-facts.js';
import {
  readOwnerOnlyRegularFileChunks,
  regularFileIdentity,
  unlinkRegularFileNoFollow,
  type RegularFileIdentity,
} from './fs-target-discipline.js';
import {
  portableArchiveInventoryLeafNames,
  portableArchiveInventorySortLeafNames,
} from './portable-archive-files.js';
import { portableArchiveInvalid } from './portable-archive-errors.js';

export const PORTABLE_ARCHIVE_SNAPSHOT_NAME = 'snapshot.sqlite';
export const PORTABLE_ARCHIVE_SNAPSHOT_SIDECARS = [
  PORTABLE_ARCHIVE_SNAPSHOT_NAME,
  `${PORTABLE_ARCHIVE_SNAPSHOT_NAME}-wal`,
  `${PORTABLE_ARCHIVE_SNAPSHOT_NAME}-shm`,
  `${PORTABLE_ARCHIVE_SNAPSHOT_NAME}-journal`,
] as const;
export const PORTABLE_ARCHIVE_RELATION_INDEX_LEAF_NAMES = [
  'write-relations.sqlite',
  'verify-relations.sqlite',
] as const;
export const PORTABLE_ARCHIVE_RELATION_INDEX_SIDECARS = PORTABLE_ARCHIVE_RELATION_INDEX_LEAF_NAMES.flatMap((name) => [
  `${name}-wal`, `${name}-shm`, `${name}-journal`,
]);
export const PORTABLE_ARCHIVE_SCRATCH_FILES = [
  ...PORTABLE_ARCHIVE_SNAPSHOT_SIDECARS,
  ...portableArchiveInventoryLeafNames('write'),
  ...portableArchiveInventoryLeafNames('verify'),
  ...portableArchiveInventorySortLeafNames(),
  ...PORTABLE_ARCHIVE_RELATION_INDEX_LEAF_NAMES,
  ...PORTABLE_ARCHIVE_RELATION_INDEX_SIDECARS,
] as const;

export async function portableArchiveFileSha256(
  identity: RegularFileIdentity,
  requireSingleLink = true,
): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of readOwnerOnlyRegularFileChunks({
    expected: identity,
    invalid: portableArchiveInvalid,
    requireSingleLink,
  })) hash.update(chunk);
  return hash.digest('hex');
}

export function portableArchiveFileIdentityScj1(identity: RegularFileIdentity): Buffer {
  return portableFileIdentityScj1({
    bytes: identity.size,
    dev: identity.dev,
    ino: identity.ino,
    mtimeNs: identity.mtimeNs,
  });
}

export function matchesPortableArchiveFileIdentity(value: Buffer, file: RegularFileIdentity): boolean {
  const identity = parsePortableFileIdentity(value, () => { throw portableArchiveInvalid('identity'); });
  return identity.dev === file.dev.toString() && identity.ino === file.ino.toString()
    && identity.mtimeNs === file.mtimeNs.toString() && identity.bytes === file.size;
}

/** Relation indexes are consumed once per semantic pass, then released before the next pass. */
export function discardPortableArchiveRelationshipIndex(path: string): void {
  const identity = regularFileIdentity(path, portableArchiveInvalid, { ownerOnly: true, requireSingleLink: true });
  unlinkRegularFileNoFollow(path, identity, portableArchiveInvalid);
}
