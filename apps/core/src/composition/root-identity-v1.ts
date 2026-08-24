import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export type RootIdentityV1 = Readonly<{
  schema: 'ROOT_IDENTITY_V1';
  platform: 'darwin' | 'win32';
  canonicalPathSha256: string;
  deviceIdDecimal: string;
  inodeDecimal: string;
}>;

const SHA256_LOWERCASE = /^[0-9a-f]{64}$/u;
const UNSIGNED_DECIMAL = /^(?:0|[1-9][0-9]*)$/u;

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

export function rootIdentityV1(path: string, invalid: (detail: string) => Error, platform: NodeJS.Platform = process.platform): RootIdentityV1 {
  if (!isAbsolute(path)) throw invalid('root identity path must be absolute');
  try {
    const link = lstatSync(path, { bigint: true });
    if (!link.isDirectory() || link.isSymbolicLink()) throw invalid('root identity path is not a direct directory');
    const canonicalPath = realpathSync.native(path);
    const found = statSync(canonicalPath, { bigint: true });
    if (!found.isDirectory() || found.dev === 0n || found.ino === 0n) throw invalid('root identity is not a stable directory');
    return Object.freeze({
      schema: 'ROOT_IDENTITY_V1',
      platform: lifecyclePlatform(platform, invalid),
      canonicalPathSha256: createHash('sha256').update(Buffer.from(canonicalPath, 'utf8')).digest('hex'),
      deviceIdDecimal: canonicalUnsignedDecimal(found.dev, 'root device id', invalid),
      inodeDecimal: canonicalUnsignedDecimal(found.ino, 'root inode', invalid),
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('root identity')) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw invalid(`root identity cannot be established: ${reason}`);
  }
}

/**
 * Compares the fields that remain stable when a persisted root is reopened.
 * Darwin can assign a different st_dev number to the same APFS volume after a
 * reboot, so its canonical path and inode are the persistent identity. Live
 * descriptor operations still compare the current dev+ino pair within one
 * boot. Windows keeps the full persisted device+inode comparison.
 */
export function samePersistentRootIdentityV1(left: RootIdentityV1, right: RootIdentityV1): boolean {
  return (
    left.platform === right.platform &&
    left.canonicalPathSha256 === right.canonicalPathSha256 &&
    left.inodeDecimal === right.inodeDecimal &&
    (left.platform === 'darwin' || left.deviceIdDecimal === right.deviceIdDecimal)
  );
}

export function verifyRootIdentityV1(
  path: string,
  value: unknown,
  invalid: (detail: string) => Error,
  platform: NodeJS.Platform = process.platform,
): RootIdentityV1 {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid('root identity is not an object');
  const object = value as Record<string, unknown>;
  if (Object.keys(object).sort().join(',') !== 'canonicalPathSha256,deviceIdDecimal,inodeDecimal,platform,schema') {
    throw invalid('root identity keys are not exact');
  }
  if (
    object['schema'] !== 'ROOT_IDENTITY_V1' ||
    object['platform'] !== lifecyclePlatform(platform, invalid) ||
    typeof object['canonicalPathSha256'] !== 'string' ||
    !SHA256_LOWERCASE.test(object['canonicalPathSha256']) ||
    typeof object['deviceIdDecimal'] !== 'string' ||
    !UNSIGNED_DECIMAL.test(object['deviceIdDecimal']) ||
    typeof object['inodeDecimal'] !== 'string' ||
    !UNSIGNED_DECIMAL.test(object['inodeDecimal']) ||
    object['deviceIdDecimal'] === '0' ||
    object['inodeDecimal'] === '0'
  ) {
    throw invalid('root identity fields are invalid');
  }
  const expected = rootIdentityV1(path, invalid, platform);
  if (!samePersistentRootIdentityV1(object as RootIdentityV1, expected)) {
    throw invalid('root identity does not match the canonical directory');
  }
  return expected;
}
