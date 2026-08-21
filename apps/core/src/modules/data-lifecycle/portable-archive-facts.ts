import { isAbsolute, resolve } from 'node:path';

import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../../support/canonical-json.js';

const DIRECTORY_SCHEMA = 'PORTABLE_DIRECTORY_IDENTITY_V1';
const FILE_SCHEMA = 'PORTABLE_FILE_IDENTITY_V1';
const TARGET_TOKEN_SCHEMA = 'PORTABLE_TARGET_PATH_TOKEN_V1';
const DECIMAL = /^(?:0|[1-9][0-9]*)$/u;
const WINDOWS_RESERVED_LEAF_STEMS = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  ...Array.from({ length: 9 }, (_, index) => `COM${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `LPT${index + 1}`),
]);

export interface PortableDirectoryFact {
  readonly dev: string;
  readonly ino: string;
}

export interface PortableFileFact extends PortableDirectoryFact {
  readonly bytes: number;
  readonly mtimeNs: string;
}

export interface PortableTargetPathFact {
  readonly leafName: string;
  readonly parentPath: string;
}

function invalid(invalidValue: () => never): never {
  return invalidValue();
}

function decimal(value: unknown, invalidValue: () => never): string {
  if (typeof value !== 'string' || !DECIMAL.test(value)) return invalid(invalidValue);
  return value;
}

/** The one cross-platform grammar for durable portable artifact leaves. */
export function isPortableArchiveLeafName(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    Buffer.byteLength(value, 'utf8') < 1 ||
    Buffer.byteLength(value, 'utf8') > 255 ||
    value === '.' ||
    value === '..' ||
    value.endsWith('.') ||
    value.endsWith(' ') ||
    /[\\/:*?"<>|\0]/u.test(value)
  )
    return false;
  return !WINDOWS_RESERVED_LEAF_STEMS.has(value.split('.', 1)[0]!.toUpperCase());
}

function leafName(value: unknown, invalidValue: () => never): string {
  if (!isPortableArchiveLeafName(value)) return invalid(invalidValue);
  return value;
}

function bytes(value: unknown, invalidValue: () => never): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return invalid(invalidValue);
  return value;
}

function objectFrom(bytes: Uint8Array, maximumBytes: number, invalidValue: () => never): Record<string, unknown> {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > maximumBytes) return invalid(invalidValue);
  try {
    const decoded = parseCanonicalJsonScj1(bytes, invalidValue, { maximumBytes });
    if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) return invalid(invalidValue);
    return decoded as Record<string, unknown>;
  } catch {
    return invalid(invalidValue);
  }
}

export function portableDirectoryIdentityScj1(input: { readonly dev: string | number | bigint; readonly ino: string | number | bigint }): Buffer {
  const dev = String(input.dev);
  const ino = String(input.ino);
  if (!DECIMAL.test(dev) || !DECIMAL.test(ino)) throw new Error('portable directory identity is invalid');
  return Buffer.from(canonicalJsonScj1({ dev, ino, schema: DIRECTORY_SCHEMA }), 'utf8');
}

export function parsePortableDirectoryIdentity(bytesValue: Uint8Array, invalidValue: () => never): PortableDirectoryFact {
  const object = objectFrom(bytesValue, 16 * 1024, invalidValue);
  if (object.schema !== DIRECTORY_SCHEMA) return invalid(invalidValue);
  return { dev: decimal(object.dev, invalidValue), ino: decimal(object.ino, invalidValue) };
}

export function portableFileIdentityScj1(input: {
  readonly bytes: number;
  readonly dev: string | number | bigint;
  readonly ino: string | number | bigint;
  readonly mtimeNs: string | number | bigint;
}): Buffer {
  const dev = String(input.dev);
  const ino = String(input.ino);
  const mtimeNs = String(input.mtimeNs);
  if (!Number.isSafeInteger(input.bytes) || input.bytes < 0 || !DECIMAL.test(dev) || !DECIMAL.test(ino) || !DECIMAL.test(mtimeNs)) {
    throw new Error('portable file identity is invalid');
  }
  return Buffer.from(canonicalJsonScj1({ bytes: input.bytes, dev, ino, mtimeNs, schema: FILE_SCHEMA }), 'utf8');
}

export function parsePortableFileIdentity(bytesValue: Uint8Array, invalidValue: () => never): PortableFileFact {
  const object = objectFrom(bytesValue, 16 * 1024, invalidValue);
  if (object.schema !== FILE_SCHEMA) return invalid(invalidValue);
  return {
    bytes: bytes(object.bytes, invalidValue),
    dev: decimal(object.dev, invalidValue),
    ino: decimal(object.ino, invalidValue),
    mtimeNs: decimal(object.mtimeNs, invalidValue),
  };
}

export function portableTargetPathToken(input: PortableTargetPathFact): string {
  if (!isAbsolute(input.parentPath) || resolve(input.parentPath) !== input.parentPath) throw new Error('portable target parent path is invalid');
  const normalizedLeaf = leafName(input.leafName, () => {
    throw new Error('portable target leaf is invalid');
  });
  return Buffer.from(canonicalJsonScj1({ leafName: normalizedLeaf, parentPath: input.parentPath, schema: TARGET_TOKEN_SCHEMA }), 'utf8').toString('base64url');
}

export function parsePortableTargetPathToken(value: string, invalidValue: () => never): PortableTargetPathFact {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) return invalid(invalidValue);
  const encoded = Buffer.from(value, 'base64url');
  try {
    if (encoded.length === 0 || encoded.length > 12 * 1024 || encoded.toString('base64url') !== value) return invalid(invalidValue);
    const object = objectFrom(encoded, 12 * 1024, invalidValue);
    if (
      object.schema !== TARGET_TOKEN_SCHEMA ||
      typeof object.parentPath !== 'string' ||
      !isAbsolute(object.parentPath) ||
      resolve(object.parentPath) !== object.parentPath
    )
      return invalid(invalidValue);
    return { leafName: leafName(object.leafName, invalidValue), parentPath: object.parentPath };
  } finally {
    encoded.fill(0);
  }
}
