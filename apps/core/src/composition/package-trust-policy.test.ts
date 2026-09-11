import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeSapkgTestPackage } from '../test-support/sapkg-test-package.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { readVerifiedSapkg01 } from './package-format.js';
import { acceptPackageTrustPolicyV1 } from './package-trust-policy.js';

const roots: string[] = [];
afterEach(() => {
  productionResourceCleanupPolicy.run(
    'fixture directory cleanup failed',
    roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  );
});

describe('PackageTrustPolicyV1', () => {
  it('accepts one external exact policy and returns authenticated package/trust identities', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-package-trust-'));
    roots.push(root);
    const built = writeSapkgTestPackage({ root });
    const verifiedPackage = readVerifiedSapkg01({ packagePath: built.packagePath, signerPublicKey: built.publicKey });

    const accepted = acceptPackageTrustPolicyV1({
      exactPolicyBytes: built.exactPolicyBytes,
      verifiedPackage,
      packageHighwaters: [],
      trustHighwater: null,
    });

    expect(accepted.policyFingerprint).toBe(createHash('sha256').update(built.exactPolicyBytes).digest('hex'));
    expect(accepted.packageIdentity).toEqual({
      packageId: 'package-1',
      packageDigest: verifiedPackage.packageDigest,
      buildIdentity: 'build-1',
      buildSequence: 1,
      channel: 'test',
      platform: 'darwin',
      arch: 'arm64',
      signerKeyId: 'test-key',
      policyId: 'test-policy',
      policyEpoch: 1,
      policyFingerprint: accepted.policyFingerprint,
    });
    expect(accepted.signerPublicKey.asymmetricKeyType).toBe('ed25519');
  });

  it('rejects policy and package equivocation at equal highwaters', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-package-trust-'));
    roots.push(root);
    const first = writeSapkgTestPackage({ root });
    const firstPackage = readVerifiedSapkg01({ packagePath: first.packagePath, signerPublicKey: first.publicKey });
    const accepted = acceptPackageTrustPolicyV1({
      exactPolicyBytes: first.exactPolicyBytes,
      verifiedPackage: firstPackage,
      packageHighwaters: [],
      trustHighwater: null,
    });
    const second = writeSapkgTestPackage({ root, privateKey: first.privateKey, manifest: { packageId: 'package-2' } });
    const secondPackage = readVerifiedSapkg01({ packagePath: second.packagePath, signerPublicKey: second.publicKey });

    expect(() =>
      acceptPackageTrustPolicyV1({
        exactPolicyBytes: first.exactPolicyBytes,
        verifiedPackage: secondPackage,
        packageHighwaters: [accepted.packageHighwater],
        trustHighwater: accepted.trustHighwater,
      }),
    ).toThrow('package equivocation');

    const changedPolicy = {
      ...(JSON.parse(first.exactPolicyBytes) as Record<string, unknown>),
      policyId: 'other-policy',
    };
    expect(() =>
      acceptPackageTrustPolicyV1({
        exactPolicyBytes: canonicalJsonScj1(changedPolicy),
        verifiedPackage: firstPackage,
        packageHighwaters: [],
        trustHighwater: accepted.trustHighwater,
      }),
    ).toThrow('policy equivocation');

    const downgraded = writeSapkgTestPackage({
      root,
      privateKey: first.privateKey,
      manifest: { packageId: 'package-0', buildIdentity: 'build-0', buildSequence: 0 },
    });
    const downgradedPackage = readVerifiedSapkg01({
      packagePath: downgraded.packagePath,
      signerPublicKey: downgraded.publicKey,
    });
    expect(() =>
      acceptPackageTrustPolicyV1({
        exactPolicyBytes: first.exactPolicyBytes,
        verifiedPackage: downgradedPackage,
        packageHighwaters: [accepted.packageHighwater],
        trustHighwater: accepted.trustHighwater,
      }),
    ).toThrow('below channel highwater');
  });

  it('rejects a build below the external policy minimum', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-package-trust-'));
    roots.push(root);
    const built = writeSapkgTestPackage({ root });
    const policy = JSON.parse(built.exactPolicyBytes) as Record<string, unknown>;
    policy['minimumAcceptedBuilds'] = [{ channel: 'test', buildSequence: 2 }];
    const verifiedPackage = readVerifiedSapkg01({ packagePath: built.packagePath, signerPublicKey: built.publicKey });
    expect(() =>
      acceptPackageTrustPolicyV1({
        exactPolicyBytes: canonicalJsonScj1(policy),
        verifiedPackage,
        packageHighwaters: [],
        trustHighwater: null,
      }),
    ).toThrow('below policy minimum');
  });

  it('rejects a policy epoch below the durable trust highwater', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-package-trust-epoch-'));
    roots.push(root);
    const current = writeSapkgTestPackage({ root, manifest: { policyEpoch: 2 } });
    const currentPackage = readVerifiedSapkg01({
      packagePath: current.packagePath,
      signerPublicKey: current.publicKey,
    });
    const accepted = acceptPackageTrustPolicyV1({
      exactPolicyBytes: current.exactPolicyBytes,
      verifiedPackage: currentPackage,
      packageHighwaters: [],
      trustHighwater: null,
    });
    const older = writeSapkgTestPackage({ root, privateKey: current.privateKey, manifest: { policyEpoch: 1 } });
    const olderPackage = readVerifiedSapkg01({ packagePath: older.packagePath, signerPublicKey: older.publicKey });
    expect(() =>
      acceptPackageTrustPolicyV1({
        exactPolicyBytes: older.exactPolicyBytes,
        verifiedPackage: olderPackage,
        packageHighwaters: [],
        trustHighwater: accepted.trustHighwater,
      }),
    ).toThrow('policy epoch is below trust highwater');
  });

  it('rejects a package verified by a key that only borrows an allowed signerKeyId', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-package-trust-'));
    roots.push(root);
    const policyOwner = writeSapkgTestPackage({ root });
    const foreignSigner = writeSapkgTestPackage({ root });
    const verifiedPackage = readVerifiedSapkg01({
      packagePath: foreignSigner.packagePath,
      signerPublicKey: foreignSigner.publicKey,
    });
    expect(() =>
      acceptPackageTrustPolicyV1({
        exactPolicyBytes: policyOwner.exactPolicyBytes,
        verifiedPackage,
        packageHighwaters: [],
        trustHighwater: null,
      }),
    ).toThrow('not verified by the policy signer');
  });
});
