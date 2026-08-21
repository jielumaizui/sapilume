import { createHash } from 'node:crypto';
import { constants, lstatSync, realpathSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';

const SCHEMA = 'PORTABLE_ARCHIVE_FILE_IDENTITY_V1';
const SHA256 = /^[a-f0-9]{64}$/u;
const DECIMAL = /^(?:0|[1-9][0-9]*)$/u;
const MAX_U64 = (1n << 64n) - 1n;

export interface PortableArchiveFileIdentityV1 {
  readonly schema: typeof SCHEMA;
  readonly platform: 'darwin' | 'win32';
  readonly canonicalPathSha256: string;
  readonly deviceIdDecimal: string;
  readonly inodeDecimal: string;
  readonly sizeBytesDecimal: string;
  readonly mtimeNsDecimal: string;
  readonly archiveSha256: string;
}

export class PortableArchiveFileIdentityInvalid extends Error {
  readonly code = 'PORTABLE_ARCHIVE_FILE_IDENTITY_INVALID';
  constructor() {
    super('portable archive file identity is invalid');
    this.name = 'PortableArchiveFileIdentityInvalid';
  }
}

function invalid(): never {
  throw new PortableArchiveFileIdentityInvalid();
}

function platform(value: NodeJS.Platform): 'darwin' | 'win32' {
  if (value !== 'darwin' && value !== 'win32') invalid();
  return value;
}

function decimal(value: unknown): string {
  if (typeof value !== 'string' || !DECIMAL.test(value)) invalid();
  let parsed: bigint;
  try {
    parsed = BigInt(value);
  } catch {
    return invalid();
  }
  if (parsed < 0n || parsed > MAX_U64) invalid();
  return value;
}

function decimalFromStat(value: bigint): string {
  if (value < 0n || value > MAX_U64) invalid();
  return value.toString(10);
}

function sameStat(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs && left.mode === right.mode;
}

function normalizeCanonicalPath(path: string, targetPlatform: 'darwin' | 'win32'): string {
  if (targetPlatform === 'darwin') return path.normalize('NFC');
  const slashed = path.replaceAll('\\', '/');
  return /^[a-z]:/u.test(slashed) ? `${slashed[0]!.toUpperCase()}${slashed.slice(1)}` : slashed;
}

export function portableArchiveCanonicalPathSha256(canonicalPath: string, targetPlatform: 'darwin' | 'win32'): string {
  const absolute = targetPlatform === 'win32' ? /^(?:[A-Za-z]:[\\/]|\\\\)/u.test(canonicalPath) : isAbsolute(canonicalPath);
  if (!absolute || canonicalPath.includes('\0')) invalid();
  const pathBytes = Buffer.from(normalizeCanonicalPath(canonicalPath, targetPlatform), 'utf8');
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32BE(pathBytes.length, 0);
  const digest = createHash('sha256').update(Buffer.from('sapilume-portable-archive-path/v1\0', 'ascii')).update(length).update(pathBytes).digest('hex');
  length.fill(0);
  pathBytes.fill(0);
  return digest;
}

export function parsePortableArchiveFileIdentity(value: unknown): PortableArchiveFileIdentityV1 {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid();
  const object = value as Record<string, unknown>;
  if (
    Object.keys(object).sort().join('\0') !==
    ['archiveSha256', 'canonicalPathSha256', 'deviceIdDecimal', 'inodeDecimal', 'mtimeNsDecimal', 'platform', 'schema', 'sizeBytesDecimal'].join('\0')
  )
    invalid();
  if (
    object.schema !== SCHEMA ||
    (object.platform !== 'darwin' && object.platform !== 'win32') ||
    typeof object.canonicalPathSha256 !== 'string' ||
    !SHA256.test(object.canonicalPathSha256) ||
    typeof object.archiveSha256 !== 'string' ||
    !SHA256.test(object.archiveSha256)
  )
    invalid();
  return Object.freeze({
    schema: SCHEMA,
    platform: object.platform,
    canonicalPathSha256: object.canonicalPathSha256,
    deviceIdDecimal: decimal(object.deviceIdDecimal),
    inodeDecimal: decimal(object.inodeDecimal),
    sizeBytesDecimal: decimal(object.sizeBytesDecimal),
    mtimeNsDecimal: decimal(object.mtimeNsDecimal),
    archiveSha256: object.archiveSha256,
  });
}

export function portableArchiveFileIdentityScj1(identity: PortableArchiveFileIdentityV1): Buffer {
  const parsed = parsePortableArchiveFileIdentity(identity);
  const bytes = Buffer.from(canonicalJsonScj1(parsed), 'utf8');
  if (bytes.length > 2 * 1024) invalid();
  return bytes;
}

export function parsePortableArchiveFileIdentityScj1(bytes: Uint8Array): PortableArchiveFileIdentityV1 {
  if (bytes.byteLength > 2 * 1024) invalid();
  try {
    return parsePortableArchiveFileIdentity(parseCanonicalJsonScj1(bytes, () => new PortableArchiveFileIdentityInvalid(), { maximumBytes: 2 * 1024 }));
  } catch {
    return invalid();
  }
}

function sameIdentity(left: PortableArchiveFileIdentityV1, right: PortableArchiveFileIdentityV1): boolean {
  return portableArchiveFileIdentityScj1(left).equals(portableArchiveFileIdentityScj1(right));
}

export async function inspectPortableArchiveFile<T>(input: {
  readonly requestedPath: string;
  readonly consume: (chunks: AsyncIterable<Buffer>) => Promise<T>;
  readonly expectedIdentity?: PortableArchiveFileIdentityV1 | undefined;
  readonly targetPlatform?: NodeJS.Platform | undefined;
  readonly chunkBytes?: number | undefined;
}): Promise<{ readonly identity: PortableArchiveFileIdentityV1; readonly result: T }> {
  const targetPlatform = platform(input.targetPlatform ?? process.platform);
  const chunkBytes = input.chunkBytes ?? 1024 * 1024;
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > 1024 * 1024) invalid();
  const requested = resolve(input.requestedPath);
  const terminal = lstatSync(requested, { bigint: true });
  if (!terminal.isFile() || terminal.isSymbolicLink()) invalid();
  const canonicalPath = realpathSync.native(requested);
  const canonicalPathSha256 = portableArchiveCanonicalPathSha256(canonicalPath, targetPlatform);
  const handle = await open(canonicalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.isSymbolicLink()) invalid();
    const prefix = {
      schema: SCHEMA,
      platform: targetPlatform,
      canonicalPathSha256,
      deviceIdDecimal: decimalFromStat(before.dev),
      inodeDecimal: decimalFromStat(before.ino),
      sizeBytesDecimal: decimalFromStat(before.size),
      mtimeNsDecimal: decimalFromStat(before.mtimeNs),
    } as const;
    if (input.expectedIdentity !== undefined) {
      const expected = parsePortableArchiveFileIdentity(input.expectedIdentity);
      if (Object.entries(prefix).some(([key, value]) => expected[key as keyof typeof expected] !== value)) invalid();
    }
    const hash = createHash('sha256');
    let position = 0n;
    let completed = false;
    const chunks = (async function* (): AsyncIterable<Buffer> {
      while (position < before.size) {
        const length = Number(before.size - position > BigInt(chunkBytes) ? BigInt(chunkBytes) : before.size - position);
        const buffer = Buffer.allocUnsafe(length);
        const { bytesRead } = await handle.read(buffer, 0, length, Number(position));
        if (bytesRead <= 0) invalid();
        const chunk = bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead);
        position += BigInt(bytesRead);
        hash.update(chunk);
        try {
          yield chunk;
        } finally {
          buffer.fill(0);
        }
      }
      completed = true;
    })();
    const result = await input.consume(chunks);
    if (!completed || position !== before.size) invalid();
    const after = await handle.stat({ bigint: true });
    if (!sameStat(before, after)) invalid();
    const identity = parsePortableArchiveFileIdentity({ ...prefix, archiveSha256: hash.digest('hex') });
    if (input.expectedIdentity !== undefined && !sameIdentity(identity, input.expectedIdentity)) invalid();
    return { identity, result };
  } finally {
    await handle.close();
  }
}
