import { createHash, type KeyObject, verify } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, readSync } from 'node:fs';
import { z } from 'zod';
import { AGENT_CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/agent-connector-version';
import { parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { openRegularFileNoFollowSync } from '../platform/open-regular-file-no-follow.js';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { parseArtifactPathV1, validateArtifactPathSetV1 } from './fs-target-discipline.js';

const PACKAGE_MAGIC = Buffer.from('SAPKG01\0', 'ascii');
const PACKAGE_EOF = Buffer.from('SAPKEND1', 'ascii');
const SIGNATURE_DOMAIN = Buffer.from('sapilume-package/v1', 'utf8');
const MAXIMUM_MANIFEST_BYTES = 1024 * 1024;
const MAXIMUM_ENTRY_COUNT = 10_000;
const MAXIMUM_ENTRY_BYTES = 512 * 1024 ** 2;
const MAXIMUM_PACKAGE_BYTES = 4 * 1024 ** 3;
const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const token128 = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/u);
const safeNonnegative = z.number().int().nonnegative().safe();

const PackageEntrySchema = z
  .object({
    path: z.string(),
    bytes: safeNonnegative.max(MAXIMUM_ENTRY_BYTES),
    sha256,
    modeClass: z.enum(['REGULAR_0644', 'EXECUTABLE_0755']),
  })
  .strict()
  .readonly();

const MigrationStepSchema = z
  .object({
    stepId: token128,
    fromSchema: safeNonnegative,
    toSchema: safeNonnegative,
    scriptRelative: z.string(),
    scriptSha256: sha256,
  })
  .strict()
  .readonly();

const MigrationPlanSchema = z
  .object({
    schema: z.literal('SAPKG_MIGRATION_PLAN_V1'),
    family: z.string().min(1).max(128),
    inputMin: safeNonnegative,
    inputMax: safeNonnegative,
    output: safeNonnegative,
    steps: z.array(MigrationStepSchema).max(256),
  })
  .strict()
  .readonly();

export const SapkgManifestV1Schema = z
  .object({
    schema: z.literal('SAPKG_MANIFEST_V1'),
    format: z.literal('SAPKG01'),
    formatVersion: z.literal(1),
    productId: z.literal('sapilume'),
    packageId: token128,
    semanticVersion: z.string().regex(/^[0-9A-Za-z.+-]{1,64}$/u),
    channel: z.string().regex(/^[a-z0-9-]{1,32}$/u),
    platform: z.enum(['darwin', 'win32']),
    arch: z.enum(['x64', 'arm64']),
    buildIdentity: token128,
    buildSequence: safeNonnegative,
    policyEpoch: safeNonnegative,
    lifecycleStoreSchema: z.object({ min: safeNonnegative, max: safeNonnegative }).strict().readonly(),
    stableLauncherContract: z.object({ min: safeNonnegative, max: safeNonnegative }).strict().readonly(),
    databaseSchema: z
      .object({
        family: z.string().min(1).max(128),
        inputMin: safeNonnegative,
        inputMax: safeNonnegative,
        output: safeNonnegative,
      })
      .strict()
      .readonly(),
    migrationPlan: MigrationPlanSchema,
    contentLayoutVersion: z.literal(1),
    connectorVersion: z.literal(AGENT_CONNECTOR_CONTRACT_VERSION),
    portableFormatVersions: z.tuple([z.literal(1)]).readonly(),
    ownerSegmentVersions: z
      .object({
        cognition: z.literal(1),
        'data-lifecycle': z.literal(1),
        'source-evidence': z.literal(1),
        'user-control': z.literal(1),
      })
      .strict()
      .readonly(),
    entrypointRelative: z.string(),
    candidateAttestationEntrypointRelative: z.string(),
    uiRootRelative: z.string(),
    digestSuite: z.literal('SHA-256'),
    signatureSuite: z.literal('Ed25519'),
    signerKeyId: token128,
    entries: z.array(PackageEntrySchema).min(1).max(MAXIMUM_ENTRY_COUNT),
  })
  .strict()
  .readonly();

export type SapkgManifestV1 = z.infer<typeof SapkgManifestV1Schema>;

export interface VerifiedSapkgEntry extends z.infer<typeof PackageEntrySchema> {
  readonly contentOffset: number;
}

export interface VerifiedSapkg01 {
  readonly manifest: SapkgManifestV1;
  readonly manifestSha256: string;
  readonly contentRoot: string;
  readonly packageDigest: string;
  readonly packageBytes: number;
  readonly signerPublicKey: string;
  readonly entries: readonly VerifiedSapkgEntry[];
}

export class SapkgInvalid extends Error {
  readonly code = 'SAPKG_INVALID';
  constructor(detail: string) {
    super(`Sapilume package is invalid: ${detail}`);
    this.name = 'SapkgInvalid';
  }
}

const invalid = (detail: string): SapkgInvalid => new SapkgInvalid(detail);

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

function lengthFrame16(bytes: Buffer): Buffer {
  const length = Buffer.allocUnsafe(2);
  length.writeUInt16BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function assertManifestSemantics(manifest: SapkgManifestV1): void {
  const entries = manifest.entries;
  if (!entries.every((entry, index) => index === 0 || compareUtf8(entries[index - 1]!.path, entry.path) < 0)) {
    throw invalid('manifest entries are not strictly sorted by original UTF-8 path bytes');
  }
  validateArtifactPathSetV1(
    entries.map(({ path }) => path),
    invalid,
  );
  const byComparisonKey = new Map(entries.map((entry) => [parseArtifactPathV1(entry.path, invalid).pathComparisonKey, entry]));
  const entrypoint = parseArtifactPathV1(manifest.entrypointRelative, invalid);
  const candidate = parseArtifactPathV1(manifest.candidateAttestationEntrypointRelative, invalid);
  const uiRoot = parseArtifactPathV1(manifest.uiRootRelative, invalid);
  if (
    byComparisonKey.get(entrypoint.pathComparisonKey)?.modeClass !== 'EXECUTABLE_0755' ||
    byComparisonKey.get(candidate.pathComparisonKey)?.modeClass !== 'EXECUTABLE_0755'
  ) {
    throw invalid('package entrypoints are absent or not executable');
  }
  const collides = (left: string, right: string): boolean => left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
  if (
    collides(entrypoint.pathComparisonKey, candidate.pathComparisonKey) ||
    collides(entrypoint.pathComparisonKey, uiRoot.pathComparisonKey) ||
    collides(candidate.pathComparisonKey, uiRoot.pathComparisonKey)
  ) {
    throw invalid('entrypoint and UI roots collide');
  }
  const uiEntries = entries.filter(({ path }) => parseArtifactPathV1(path, invalid).pathComparisonKey.startsWith(`${uiRoot.pathComparisonKey}/`));
  if (uiEntries.length < 1 || byComparisonKey.get(`${uiRoot.pathComparisonKey}/index.html`)?.modeClass !== 'REGULAR_0644') {
    throw invalid('package UI root has no regular index');
  }
  for (const entry of entries) {
    const key = parseArtifactPathV1(entry.path, invalid).pathComparisonKey;
    if (key === uiRoot.pathComparisonKey || uiRoot.pathComparisonKey.startsWith(`${key}/`)) throw invalid('UI root collides with a file');
  }
  const database = manifest.databaseSchema;
  const plan = manifest.migrationPlan;
  if (plan.family !== database.family || plan.inputMin !== database.inputMin || plan.inputMax !== database.inputMax || plan.output !== database.output) {
    throw invalid('migration plan does not match database schema contract');
  }
  if (plan.steps.length === 0) {
    if (plan.inputMin !== plan.inputMax || plan.inputMax !== plan.output) throw invalid('empty migration plan is not a NOOP');
  } else {
    const ids = new Set<string>();
    for (const [index, step] of plan.steps.entries()) {
      if (ids.has(step.stepId) || step.toSchema <= step.fromSchema) throw invalid('migration step identity or direction is invalid');
      ids.add(step.stepId);
      parseArtifactPathV1(step.scriptRelative, invalid);
      const script = byComparisonKey.get(parseArtifactPathV1(step.scriptRelative, invalid).pathComparisonKey);
      if (script?.modeClass !== 'REGULAR_0644' || script.sha256 !== step.scriptSha256) throw invalid('migration script is absent or has the wrong digest');
      if ((index === 0 && step.fromSchema !== plan.inputMin) || (index > 0 && plan.steps[index - 1]!.toSchema !== step.fromSchema))
        throw invalid('migration steps are not contiguous');
    }
    if (plan.steps.at(-1)!.toSchema !== plan.output || plan.inputMax !== plan.steps.at(-1)!.fromSchema) {
      throw invalid('migration plan does not terminate at the declared output');
    }
  }
  if (manifest.lifecycleStoreSchema.min > manifest.lifecycleStoreSchema.max || manifest.stableLauncherContract.min > manifest.stableLauncherContract.max)
    throw invalid('closed compatibility range is inverted');
}

export function readVerifiedSapkg01(input: {
  readonly packagePath: string;
  readonly signerPublicKey: KeyObject | ((manifest: SapkgManifestV1) => KeyObject);
}): VerifiedSapkg01 {
  const before = lstatSync(input.packagePath, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(MAXIMUM_PACKAGE_BYTES)) {
    throw invalid('package is not one bounded direct regular file');
  }
  const packageBytes = Number(before.size);
  if (!Number.isSafeInteger(packageBytes)) throw invalid('package length is unsafe');
  const fd = openRegularFileNoFollowSync(input.packagePath);
  let result: VerifiedSapkg01;
  const fullHash = createHash('sha256');
  const contentHash = createHash('sha256');
  let position = 0;
  const read = (length: number, includeInContentRoot: boolean): Buffer => {
    if (!Number.isSafeInteger(length) || length < 0 || position + length > packageBytes) throw invalid('package is truncated or declares an unsafe length');
    const bytes = Buffer.allocUnsafe(length);
    for (let offset = 0; offset < length; ) {
      const count = readSync(fd, bytes, offset, length - offset, position + offset);
      if (count <= 0) throw invalid('package read made no progress');
      offset += count;
    }
    position += length;
    fullHash.update(bytes);
    if (includeInContentRoot) contentHash.update(bytes);
    return bytes;
  };
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size || opened.mtimeNs !== before.mtimeNs) {
      throw invalid('package identity changed before verification');
    }
    if (!read(PACKAGE_MAGIC.length, true).equals(PACKAGE_MAGIC)) throw invalid('package magic is invalid');
    const manifestLength = read(4, true).readUInt32BE();
    if (manifestLength < 1 || manifestLength > MAXIMUM_MANIFEST_BYTES) throw invalid('manifest length is outside its bound');
    const manifestBytes = read(manifestLength, true);
    const decoded = parseCanonicalJsonScj1(manifestBytes.toString('utf8'), invalid, {
      maximumBytes: MAXIMUM_MANIFEST_BYTES,
    });
    const parsed = SapkgManifestV1Schema.safeParse(decoded);
    if (!parsed.success) throw invalid(`manifest contract failed: ${parsed.error.issues[0]?.message ?? 'unknown issue'}`);
    const manifest = parsed.data;
    assertManifestSemantics(manifest);
    const signerPublicKey = typeof input.signerPublicKey === 'function' ? input.signerPublicKey(manifest) : input.signerPublicKey;
    if (signerPublicKey.type !== 'public' || signerPublicKey.asymmetricKeyType !== 'ed25519') {
      throw invalid('signer key is not an Ed25519 public key');
    }
    const signerJwk = signerPublicKey.export({ format: 'jwk' });
    if (signerJwk.x === undefined || Buffer.from(signerJwk.x, 'base64url').length !== 32) throw invalid('signer key has no exact Ed25519 public bytes');
    const entries: VerifiedSapkgEntry[] = [];
    for (const expected of manifest.entries) {
      const pathLength = read(2, true).readUInt16BE();
      if (pathLength < 1 || pathLength > 4096) throw invalid('entry path length is outside its bound');
      const pathBytes = read(pathLength, true);
      if (pathBytes.toString('utf8') !== expected.path || !pathBytes.equals(Buffer.from(expected.path, 'utf8')))
        throw invalid('entry path differs from manifest');
      const declared = read(8, true).readBigUInt64BE();
      if (declared > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid('entry length is not a safe integer');
      if (Number(declared) !== expected.bytes) throw invalid('entry length differs from manifest');
      const contentOffset = position;
      const entryHash = createHash('sha256');
      for (let remaining = expected.bytes; remaining > 0; ) {
        const chunk = read(Math.min(1024 * 1024, remaining), true);
        entryHash.update(chunk);
        remaining -= chunk.length;
      }
      if (entryHash.digest('hex') !== expected.sha256) throw invalid(`entry digest differs for ${expected.path}`);
      entries.push(Object.freeze({ ...expected, contentOffset }));
    }
    const expectedContentRoot = read(32, false);
    const actualContentRoot = contentHash.digest();
    if (!expectedContentRoot.equals(actualContentRoot)) throw invalid('content root does not authenticate the package body');
    const signatureLength = read(2, false).readUInt16BE();
    if (signatureLength !== 64) throw invalid('signature length is invalid');
    const signature = read(signatureLength, false);
    if (!read(PACKAGE_EOF.length, false).equals(PACKAGE_EOF) || position !== packageBytes) throw invalid('authenticated EOF or physical EOF is invalid');
    const manifestDigest = createHash('sha256').update(manifestBytes).digest();
    const signaturePreimage = Buffer.concat([lengthFrame16(SIGNATURE_DOMAIN), actualContentRoot, manifestDigest]);
    if (!verify(null, signaturePreimage, signerPublicKey, signature)) throw invalid('package signature is invalid');
    const after = lstatSync(input.packagePath, { bigint: true });
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.mtimeNs !== before.mtimeNs) {
      throw invalid('package identity changed during verification');
    }
    result = Object.freeze({
      manifest,
      manifestSha256: manifestDigest.toString('hex'),
      contentRoot: actualContentRoot.toString('hex'),
      packageDigest: fullHash.digest('hex'),
      packageBytes,
      signerPublicKey: signerJwk.x,
      entries: Object.freeze(entries),
    });
  } catch (error) {
    return productionResourceCleanupPolicy.rethrow(error, 'package verification and close failed', [() => closeSync(fd)]);
  }
  closeSync(fd);
  return result;
}
