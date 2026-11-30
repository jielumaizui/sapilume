import { createHash, createPublicKey, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { readVerifiedSapkg01, type VerifiedSapkg01 } from './package-format.js';

export const MAXIMUM_POLICY_BYTES = 64 * 1024;
const token = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/u);
const channel = z.string().regex(/^[a-z0-9-]{1,32}$/u);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const safeNonnegative = z.number().int().nonnegative().safe();
const base64url = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);

function strictlySorted(values: readonly string[]): boolean {
  return values.every((value, index) => index === 0 || values[index - 1]! < value);
}

const PackageHighwaterV1BaseSchema = z
  .object({
    channel,
    packageId: token,
    packageDigest: sha256,
    buildIdentity: token,
    buildSequence: safeNonnegative,
    platform: z.enum(['darwin', 'win32']),
    arch: z.enum(['x64', 'arm64']),
  })
  .strict();
export const PackageHighwaterV1Schema = PackageHighwaterV1BaseSchema.readonly();

export const TrustHighwaterV1Schema = z
  .object({
    policyId: token,
    policyEpoch: safeNonnegative,
    policyFingerprint: sha256,
  })
  .strict()
  .readonly();

export const ActivePackageIdentityV1Schema = PackageHighwaterV1BaseSchema.extend({
  signerKeyId: token,
  policyId: token,
  policyEpoch: safeNonnegative,
  policyFingerprint: sha256,
})
  .strict()
  .readonly();

export const PackageTrustPolicyV1Schema = z
  .object({
    schema: z.literal('PACKAGE_TRUST_POLICY_V1'),
    policyVersion: z.literal(1),
    policyId: token,
    mode: z.enum(['FORMAL_SIGNED', 'TEST_SIGNED_ISOLATED']),
    policyEpoch: safeNonnegative,
    productId: z.literal('sapilume'),
    allowedChannels: z.array(channel).min(1).max(16).refine(strictlySorted, 'allowed channels are not strictly sorted and unique'),
    allowedPlatforms: z
      .array(z.enum(['darwin', 'win32']))
      .min(1)
      .max(2)
      .refine(strictlySorted, 'allowed platforms are not strictly sorted and unique'),
    allowedArches: z
      .array(z.enum(['x64', 'arm64']))
      .min(1)
      .max(2)
      .refine(strictlySorted, 'allowed arches are not strictly sorted and unique'),
    keys: z
      .array(z.object({ keyId: token, publicKey: base64url }).strict().readonly())
      .min(1)
      .max(32)
      .refine((keys) => strictlySorted(keys.map(({ keyId }) => keyId)), 'keys are not strictly sorted and unique'),
    minimumAcceptedBuilds: z
      .array(z.object({ channel, buildSequence: safeNonnegative }).strict().readonly())
      .min(1)
      .max(16)
      .refine((items) => strictlySorted(items.map((item) => item.channel)), 'minimum builds are not strictly sorted and unique'),
  })
  .strict()
  .readonly()
  .superRefine((policy, context) => {
    if (
      policy.minimumAcceptedBuilds.length !== policy.allowedChannels.length ||
      policy.minimumAcceptedBuilds.some((item, index) => item.channel !== policy.allowedChannels[index])
    ) {
      context.addIssue({ code: 'custom', message: 'minimum builds do not correspond exactly to allowed channels' });
    }
  });

export type PackageHighwaterV1 = z.infer<typeof PackageHighwaterV1Schema>;
export type TrustHighwaterV1 = z.infer<typeof TrustHighwaterV1Schema>;
export type ActivePackageIdentityV1 = z.infer<typeof ActivePackageIdentityV1Schema>;
export type PackageTrustPolicyV1 = z.infer<typeof PackageTrustPolicyV1Schema>;

export class PackageTrustRejected extends Error {
  readonly code = 'PACKAGE_TRUST_REJECTED';
  constructor(detail: string) {
    super(`Sapilume package trust rejected: ${detail}`);
    this.name = 'PackageTrustRejected';
  }
}

const rejected = (detail: string): PackageTrustRejected => new PackageTrustRejected(detail);

export function parsePackageTrustPolicyV1(exactPolicyBytes: string): {
  readonly policy: PackageTrustPolicyV1;
  readonly policyFingerprint: string;
} {
  if (Buffer.byteLength(exactPolicyBytes, 'utf8') > MAXIMUM_POLICY_BYTES) throw rejected('policy exceeds 64 KiB');
  const decoded = parseCanonicalJsonScj1(exactPolicyBytes, rejected, { maximumBytes: MAXIMUM_POLICY_BYTES });
  const parsed = PackageTrustPolicyV1Schema.safeParse(decoded);
  if (!parsed.success) throw rejected(`policy contract failed: ${parsed.error.issues[0]?.message ?? 'unknown issue'}`);
  if (canonicalJsonScj1(parsed.data, rejected) !== exactPolicyBytes) throw rejected('policy is not exact SCJ1');
  for (const key of parsed.data.keys) {
    const bytes = Buffer.from(key.publicKey, 'base64url');
    if (bytes.length !== 32 || bytes.toString('base64url') !== key.publicKey) throw rejected(`key ${key.keyId} is not exact Ed25519 public bytes`);
  }
  return Object.freeze({
    policy: parsed.data,
    policyFingerprint: createHash('sha256').update(Buffer.from(exactPolicyBytes, 'utf8')).digest('hex'),
  });
}

export function packageTrustPolicySignerV1(parsed: ReturnType<typeof parsePackageTrustPolicyV1>, manifest: VerifiedSapkg01['manifest']): KeyObject {
  const policy = parsed.policy;
  if (
    manifest.productId !== policy.productId ||
    manifest.policyEpoch !== policy.policyEpoch ||
    !policy.allowedChannels.includes(manifest.channel) ||
    !policy.allowedPlatforms.includes(manifest.platform) ||
    !policy.allowedArches.includes(manifest.arch)
  )
    throw rejected('package target is outside policy');
  const key = policy.keys.find(({ keyId }) => keyId === manifest.signerKeyId);
  if (key === undefined) throw rejected('package signer is outside policy');
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key.publicKey }, format: 'jwk' });
}

export function authenticateSapkg01(input: {
  readonly packagePath: string;
  readonly exactPolicyBytes: string;
  readonly requiredPolicyMode: PackageTrustPolicyV1['mode'];
  readonly packageHighwaters: readonly PackageHighwaterV1[];
  readonly trustHighwater: TrustHighwaterV1 | null;
}) {
  const policy = parsePackageTrustPolicyV1(input.exactPolicyBytes);
  if (policy.policy.mode !== input.requiredPolicyMode) throw rejected('package trust mode is not permitted for this entry point');
  const verifiedPackage = readVerifiedSapkg01({ packagePath: input.packagePath, signerPublicKey: (manifest) => packageTrustPolicySignerV1(policy, manifest) });
  return { verifiedPackage, accepted: acceptPackageTrustPolicyV1({ ...input, verifiedPackage }) };
}

function samePackageIdentity(left: PackageHighwaterV1, right: PackageHighwaterV1): boolean {
  return canonicalJsonScj1(left, rejected) === canonicalJsonScj1(right, rejected);
}

export function acceptPackageTrustPolicyV1(input: {
  readonly exactPolicyBytes: string;
  readonly verifiedPackage: VerifiedSapkg01;
  readonly packageHighwaters: readonly PackageHighwaterV1[];
  readonly trustHighwater: TrustHighwaterV1 | null;
}): {
  readonly policy: PackageTrustPolicyV1;
  readonly policyFingerprint: string;
  readonly signerPublicKey: KeyObject;
  readonly packageIdentity: ActivePackageIdentityV1;
  readonly packageHighwater: PackageHighwaterV1;
  readonly trustHighwater: TrustHighwaterV1;
} {
  const { policy, policyFingerprint } = parsePackageTrustPolicyV1(input.exactPolicyBytes);
  const manifest = input.verifiedPackage.manifest;
  if (
    manifest.productId !== policy.productId ||
    !policy.allowedChannels.includes(manifest.channel) ||
    !policy.allowedPlatforms.includes(manifest.platform) ||
    !policy.allowedArches.includes(manifest.arch)
  )
    throw rejected('package target is outside policy');
  if (manifest.policyEpoch !== policy.policyEpoch) throw rejected('package and policy epochs differ');
  const key = policy.keys.find(({ keyId }) => keyId === manifest.signerKeyId);
  if (key === undefined) throw rejected('package signer is outside policy');
  if (input.verifiedPackage.signerPublicKey !== key.publicKey) throw rejected('package was not verified by the policy signer');
  const minimumBuild = policy.minimumAcceptedBuilds.find(({ channel: allowed }) => allowed === manifest.channel);
  if (minimumBuild === undefined || manifest.buildSequence < minimumBuild.buildSequence) throw rejected('package build is below policy minimum');

  const trustIdentity = TrustHighwaterV1Schema.parse({
    policyId: policy.policyId,
    policyEpoch: policy.policyEpoch,
    policyFingerprint,
  });
  if (input.trustHighwater !== null) {
    const current = TrustHighwaterV1Schema.parse(input.trustHighwater);
    if (trustIdentity.policyEpoch < current.policyEpoch) throw rejected('policy epoch is below trust highwater');
    if (trustIdentity.policyEpoch === current.policyEpoch && canonicalJsonScj1(trustIdentity, rejected) !== canonicalJsonScj1(current, rejected))
      throw rejected('policy equivocation at trust highwater');
  }

  const packageHighwater = PackageHighwaterV1Schema.parse({
    channel: manifest.channel,
    packageId: manifest.packageId,
    packageDigest: input.verifiedPackage.packageDigest,
    buildIdentity: manifest.buildIdentity,
    buildSequence: manifest.buildSequence,
    platform: manifest.platform,
    arch: manifest.arch,
  });
  const highwaters = input.packageHighwaters.map((value) => PackageHighwaterV1Schema.parse(value));
  if (!strictlySorted(highwaters.map(({ channel: value }) => value))) throw rejected('package highwaters are not strictly sorted and unique');
  const currentPackage = highwaters.find(({ channel: value }) => value === manifest.channel);
  if (currentPackage !== undefined) {
    if (packageHighwater.buildSequence < currentPackage.buildSequence) throw rejected('package build is below channel highwater');
    if (packageHighwater.buildSequence === currentPackage.buildSequence && !samePackageIdentity(packageHighwater, currentPackage)) {
      throw rejected('package equivocation at channel highwater');
    }
  }

  const signerPublicKey = createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: key.publicKey },
    format: 'jwk',
  });
  const packageIdentity = ActivePackageIdentityV1Schema.parse({
    ...packageHighwater,
    signerKeyId: manifest.signerKeyId,
    policyId: policy.policyId,
    policyEpoch: policy.policyEpoch,
    policyFingerprint,
  });
  return Object.freeze({
    policy,
    policyFingerprint,
    signerPublicKey,
    packageIdentity,
    packageHighwater,
    trustHighwater: trustIdentity,
  });
}
