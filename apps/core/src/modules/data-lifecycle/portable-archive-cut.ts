import { createHash, type Hash } from 'node:crypto';

import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../../support/canonical-json.js';
import type { PortableContentPin } from './portable-archive-operation-contract.js';

export interface PortableArchiveCutDescriptor {
  readonly operationId: string;
  readonly cutCreatedAtMs: number;
  readonly snapshotSha256: string;
  readonly snapshotBytes: number;
  readonly pinCount: number;
  readonly pinDigest: string;
  readonly databaseSchema: { readonly family: 'SAPILUME_GLOBAL_V1'; readonly version: number };
  readonly restoreEpoch: number;
}

export interface PortableSnapshotIdentity {
  readonly dev: string;
  readonly ino: string;
  readonly mtimeNs: string;
  readonly sha256: string;
  readonly bytes: number;
}

function invalid(): never {
  throw new Error('portable archive cut is invalid');
}

function validNonnegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
}

function validIdentityNumber(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9][0-9]*)$/u.test(value);
}

function exactObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid();
  const object = value as Record<string, unknown>;
  if (Object.keys(object).sort().join('\0') !== [...keys].sort().join('\0')) invalid();
  return object;
}

function validDescriptor(value: PortableArchiveCutDescriptor): boolean {
  return (
    value.operationId.length >= 1 &&
    Buffer.byteLength(value.operationId, 'utf8') <= 128 &&
    validNonnegative(value.cutCreatedAtMs) &&
    validSha256(value.snapshotSha256) &&
    validNonnegative(value.snapshotBytes) &&
    validNonnegative(value.pinCount) &&
    validSha256(value.pinDigest) &&
    value.databaseSchema.family === 'SAPILUME_GLOBAL_V1' &&
    validNonnegative(value.databaseSchema.version) &&
    value.databaseSchema.version >= 1 &&
    validNonnegative(value.restoreEpoch)
  );
}

/** Canonical portable content pin digest shared by cut admission and semantic verification. */
export function updatePortableContentPinDigest(hash: Hash, pin: PortableContentPin): void {
  if (
    pin.contentId.length < 1 ||
    Buffer.byteLength(pin.contentId, 'utf8') > 512 ||
    !validSha256(pin.contentSha256) ||
    !validNonnegative(pin.expectedBytes) ||
    !Number.isSafeInteger(pin.pinGeneration) ||
    pin.pinGeneration < 1
  )
    invalid();
  const tuple = Buffer.from(canonicalJsonScj1([pin.contentId, pin.contentSha256, pin.expectedBytes]), 'utf8');
  const length = Buffer.allocUnsafe(4);
  try {
    length.writeUInt32BE(tuple.length, 0);
    hash.update(length).update(tuple);
  } finally {
    length.fill(0);
    tuple.fill(0);
  }
}

export function portableContentPinDigest(pins: Iterable<PortableContentPin>): string {
  const hash = createHash('sha256');
  let previousContentId: string | null = null;
  let count = 0;
  for (const pin of pins) {
    if (previousContentId !== null && Buffer.compare(Buffer.from(pin.contentId), Buffer.from(previousContentId)) <= 0) invalid();
    updatePortableContentPinDigest(hash, pin);
    previousContentId = pin.contentId;
    count += 1;
    if (!Number.isSafeInteger(count)) invalid();
  }
  return hash.digest('hex');
}

export function createPortableSnapshotIdentity(identity: PortableSnapshotIdentity): Buffer {
  if (
    !validIdentityNumber(identity.dev) ||
    !validIdentityNumber(identity.ino) ||
    !validIdentityNumber(identity.mtimeNs) ||
    !validSha256(identity.sha256) ||
    !validNonnegative(identity.bytes)
  )
    invalid();
  return Buffer.from(
    canonicalJsonScj1({
      bytes: identity.bytes,
      dev: identity.dev,
      ino: identity.ino,
      mtimeNs: identity.mtimeNs,
      schema: 'PORTABLE_SNAPSHOT_IDENTITY_V1',
      sha256: identity.sha256,
    }),
    'utf8',
  );
}

export function parsePortableSnapshotIdentity(bytes: Buffer): PortableSnapshotIdentity {
  let decoded: unknown;
  try {
    decoded = parseCanonicalJsonScj1(bytes, invalid);
  } catch {
    invalid();
  }
  const value = exactObject(decoded, ['bytes', 'dev', 'ino', 'mtimeNs', 'schema', 'sha256']);
  if (
    value.schema !== 'PORTABLE_SNAPSHOT_IDENTITY_V1' ||
    !validIdentityNumber(value.dev) ||
    !validIdentityNumber(value.ino) ||
    !validIdentityNumber(value.mtimeNs) ||
    !validSha256(value.sha256) ||
    !validNonnegative(value.bytes)
  )
    invalid();
  return { dev: value.dev, ino: value.ino, mtimeNs: value.mtimeNs, sha256: value.sha256, bytes: value.bytes };
}

export function createPortableArchiveCutDescriptor(input: PortableArchiveCutDescriptor): Buffer {
  if (!validDescriptor(input)) invalid();
  return Buffer.from(
    canonicalJsonScj1({
      cutCreatedAtMs: input.cutCreatedAtMs,
      databaseSchema: input.databaseSchema,
      operationId: input.operationId,
      pinCount: input.pinCount,
      pinDigest: input.pinDigest,
      restoreEpoch: input.restoreEpoch,
      schema: 'PORTABLE_ARCHIVE_CUT_V1',
      snapshotBytes: input.snapshotBytes,
      snapshotSha256: input.snapshotSha256,
    }),
    'utf8',
  );
}

export function parsePortableArchiveCutDescriptor(input: {
  readonly descriptor: Buffer;
  readonly expectedSha256: string;
  readonly expectedOperationId: string;
}): PortableArchiveCutDescriptor {
  if (!validSha256(input.expectedSha256) || createHash('sha256').update(input.descriptor).digest('hex') !== input.expectedSha256) invalid();
  let decoded: unknown;
  try {
    decoded = parseCanonicalJsonScj1(input.descriptor, invalid);
  } catch {
    invalid();
  }
  const value = exactObject(decoded, [
    'cutCreatedAtMs',
    'databaseSchema',
    'operationId',
    'pinCount',
    'pinDigest',
    'restoreEpoch',
    'schema',
    'snapshotBytes',
    'snapshotSha256',
  ]);
  const databaseSchema = exactObject(value.databaseSchema, ['family', 'version']);
  if (value.schema !== 'PORTABLE_ARCHIVE_CUT_V1' || value.operationId !== input.expectedOperationId || databaseSchema.family !== 'SAPILUME_GLOBAL_V1')
    invalid();
  const cut: PortableArchiveCutDescriptor = {
    operationId: value.operationId as string,
    cutCreatedAtMs: value.cutCreatedAtMs as number,
    snapshotSha256: value.snapshotSha256 as string,
    snapshotBytes: value.snapshotBytes as number,
    pinCount: value.pinCount as number,
    pinDigest: value.pinDigest as string,
    databaseSchema: { family: databaseSchema.family, version: databaseSchema.version as number },
    restoreEpoch: value.restoreEpoch as number,
  };
  if (!validDescriptor(cut)) invalid();
  return cut;
}
