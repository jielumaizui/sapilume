import { createHash, generateKeyPairSync } from 'node:crypto';
import { appendFileSync, closeSync, mkdtempSync, openSync, readFileSync, rmSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/agent-connector-version';
import { afterEach, describe, expect, it } from 'vitest';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { sapkgPublicReferencePrivateKey } from '../test-support/sapkg-reference-vector.js';
import { writeSapkgTestPackage } from '../test-support/sapkg-test-package.js';
import { readVerifiedSapkg01 } from './package-format.js';

const roots: string[] = [];

function overwritePackageBytes(path: string, bytes: Buffer, offset: number): void {
  const descriptor = openSync(path, 'r+');
  try {
    writeSync(descriptor, bytes, 0, bytes.length, offset);
  } catch (error) {
    productionResourceCleanupPolicy.rethrow(error, 'package fixture write and descriptor cleanup failed', [() => closeSync(descriptor)]);
  }
  closeSync(descriptor);
}
afterEach(() => {
  productionResourceCleanupPolicy.run(
    'fixture directory cleanup failed',
    roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  );
});

describe('SAPKG01 authenticated package reader', () => {
  it.each([
    { platform: 'darwin' as const, arch: 'arm64' as const },
    { platform: 'darwin' as const, arch: 'x64' as const },
    { platform: 'win32' as const, arch: 'x64' as const },
  ])('authenticates current Connector package bytes for $platform/$arch', (identity) => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-package-format-'));
    roots.push(root);
    const built = writeSapkgTestPackage({ root, manifest: identity });
    const exactBytes = readFileSync(built.packagePath);

    const verified = readVerifiedSapkg01({ packagePath: built.packagePath, signerPublicKey: built.publicKey });

    expect(verified.manifest).toEqual(built.manifest);
    expect(verified.manifest.connectorVersion).toBe(AGENT_CONNECTOR_CONTRACT_VERSION);
    expect(verified.entries.map(({ path }) => path)).toEqual(built.manifest.entries.map(({ path }) => path));
    expect(verified.packageDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(readFileSync(built.packagePath).equals(exactBytes)).toBe(true);
  });

  it('matches the independent public deterministic Connector 17 SAPKG01 byte vector', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-package-vector-'));
    roots.push(root);
    const built = writeSapkgTestPackage({ root, privateKey: sapkgPublicReferencePrivateKey(), manifest: { connectorVersion: 17 } });
    const verified = readVerifiedSapkg01({ packagePath: built.packagePath, signerPublicKey: built.publicKey });
    expect(verified.packageDigest).toBe('5d12530317067a1792051a5f6a7e2c5beaa17ea5442082080565a1e7b0347aba');
    expect(verified.manifestSha256).toBe('6a30dd70fbae64435e777e92ad3979dafe25848c287e02d09837b0bcdb0223a6');
    expect(verified.contentRoot).toBe('2eb24efa893ebe75cbe31e9df5c35b3d18fc31b5282af34b71317d94f5512fd4');
  });

  it.each([
    { connectorVersion: 15, packageDigest: '748378ae537ded8daad44660f0a2743e3655985effbc5059c81b6f4e221ce40f' },
    { connectorVersion: 16, packageDigest: '1869fe2bc3ee049303d63d0064de087145c171dc79d83f55b2d7d6728d284818' },
  ])('preserves the historical signed Connector $connectorVersion vector and rejects it without rewriting', ({ connectorVersion, packageDigest }) => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-package-old-vector-'));
    roots.push(root);
    const built = writeSapkgTestPackage({ root, privateKey: sapkgPublicReferencePrivateKey(), manifest: { connectorVersion } });
    const bytes = readFileSync(built.packagePath);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(packageDigest);
    expect(() => readVerifiedSapkg01({ packagePath: built.packagePath, signerPublicKey: built.publicKey })).toThrow('manifest contract failed');
    expect(readFileSync(built.packagePath).equals(bytes)).toBe(true);
  });

  it.each([14, AGENT_CONNECTOR_CONTRACT_VERSION + 1])('rejects a signed unsupported Connector %i package', (connectorVersion) => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-package-version-'));
    roots.push(root);
    const built = writeSapkgTestPackage({ root, manifest: { connectorVersion } });
    expect(() => readVerifiedSapkg01({ packagePath: built.packagePath, signerPublicKey: built.publicKey })).toThrow('manifest contract failed');
  });

  it('rejects a version-byte change even when the unauthenticated content hash is recomputed', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-package-version-signature-'));
    roots.push(root);
    const built = writeSapkgTestPackage({ root, manifest: { connectorVersion: 15 } });
    const bytes = readFileSync(built.packagePath);
    const oldVersion = Buffer.from('"connectorVersion":15');
    const currentVersion = Buffer.from(`"connectorVersion":${AGENT_CONNECTOR_CONTRACT_VERSION}`);
    const versionOffset = bytes.indexOf(oldVersion);
    expect(versionOffset).toBeGreaterThanOrEqual(12);
    expect(versionOffset + oldVersion.length).toBeLessThanOrEqual(12 + bytes.readUInt32BE(8));
    expect(currentVersion.length).toBe(oldVersion.length);
    currentVersion.copy(bytes, versionOffset);
    const contentRootOffset = bytes.length - (32 + 2 + 64 + 8);
    createHash('sha256').update(bytes.subarray(0, contentRootOffset)).digest().copy(bytes, contentRootOffset);
    writeFileSync(built.packagePath, bytes);
    expect(() => readVerifiedSapkg01({ packagePath: built.packagePath, signerPublicKey: built.publicKey })).toThrow('package signature is invalid');
  });

  it('rejects a wrong signer, content mutation and every byte after the authenticated EOF', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-package-format-'));
    roots.push(root);
    const built = writeSapkgTestPackage({ root });
    const wrong = generateKeyPairSync('ed25519').publicKey;
    expect(() => readVerifiedSapkg01({ packagePath: built.packagePath, signerPublicKey: wrong })).toThrow('signature is invalid');

    const verified = readVerifiedSapkg01({ packagePath: built.packagePath, signerPublicKey: built.publicKey });
    overwritePackageBytes(built.packagePath, Buffer.from('X'), verified.entries[0]!.contentOffset);
    expect(() => readVerifiedSapkg01({ packagePath: built.packagePath, signerPublicKey: built.publicKey })).toThrow('entry digest differs');

    const clean = writeSapkgTestPackage({ root });
    appendFileSync(clean.packagePath, 'x');
    expect(() => readVerifiedSapkg01({ packagePath: clean.packagePath, signerPublicKey: clean.publicKey })).toThrow('physical EOF is invalid');
  });

  it('rejects case-folded prefix collisions before materialization', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-package-format-'));
    roots.push(root);
    const built = writeSapkgTestPackage({
      root,
      files: [
        { path: 'A', content: Buffer.from('a'), modeClass: 'REGULAR_0644' },
        { path: 'a/b', content: Buffer.from('b'), modeClass: 'REGULAR_0644' },
        { path: 'candidate/main.mjs', content: Buffer.from('candidate'), modeClass: 'EXECUTABLE_0755' },
        { path: 'core/main.mjs', content: Buffer.from('core'), modeClass: 'EXECUTABLE_0755' },
        { path: 'ui/index.html', content: Buffer.from('ui'), modeClass: 'REGULAR_0644' },
      ],
    });
    expect(() => readVerifiedSapkg01({ packagePath: built.packagePath, signerPublicKey: built.publicKey })).toThrow('artifact path set collides');
  });

  it('rejects signed manifest entry reordering and duplicate original paths', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-package-format-order-'));
    roots.push(root);
    const required = [
      { path: 'core/main.mjs', content: Buffer.from('core'), modeClass: 'EXECUTABLE_0755' as const },
      { path: 'candidate/main.mjs', content: Buffer.from('candidate'), modeClass: 'EXECUTABLE_0755' as const },
      { path: 'ui/index.html', content: Buffer.from('ui'), modeClass: 'REGULAR_0644' as const },
    ];
    const reordered = writeSapkgTestPackage({ root, files: required, preserveFileOrder: true });
    expect(() => readVerifiedSapkg01({ packagePath: reordered.packagePath, signerPublicKey: reordered.publicKey })).toThrow(
      'manifest entries are not strictly sorted',
    );
    const sorted = [...required].sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path)));
    const duplicate = writeSapkgTestPackage({
      root,
      files: [sorted[0]!, sorted[0]!, ...sorted.slice(1)],
      preserveFileOrder: true,
    });
    expect(() => readVerifiedSapkg01({ packagePath: duplicate.packagePath, signerPublicKey: duplicate.publicKey })).toThrow(
      'manifest entries are not strictly sorted',
    );
  });

  it('rejects oversized physical, manifest and u64 entry lengths before allocation', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-package-format-bounds-'));
    roots.push(root);
    const oversizedPackage = writeSapkgTestPackage({ root });
    truncateSync(oversizedPackage.packagePath, 4 * 1024 ** 3 + 1);
    expect(() => readVerifiedSapkg01({ packagePath: oversizedPackage.packagePath, signerPublicKey: oversizedPackage.publicKey })).toThrow(
      'package is not one bounded direct regular file',
    );

    const oversizedManifest = writeSapkgTestPackage({ root });
    const manifestLength = Buffer.alloc(4);
    manifestLength.writeUInt32BE(1024 * 1024 + 1);
    overwritePackageBytes(oversizedManifest.packagePath, manifestLength, 8);
    expect(() => readVerifiedSapkg01({ packagePath: oversizedManifest.packagePath, signerPublicKey: oversizedManifest.publicKey })).toThrow(
      'manifest length is outside its bound',
    );

    const unsafeEntry = writeSapkgTestPackage({ root });
    const verified = readVerifiedSapkg01({
      packagePath: unsafeEntry.packagePath,
      signerPublicKey: unsafeEntry.publicKey,
    });
    const unsafeLength = Buffer.alloc(8);
    unsafeLength.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER) + 1n);
    overwritePackageBytes(unsafeEntry.packagePath, unsafeLength, verified.entries[0]!.contentOffset - 8);
    expect(() => readVerifiedSapkg01({ packagePath: unsafeEntry.packagePath, signerPublicKey: unsafeEntry.publicKey })).toThrow(
      'entry length is not a safe integer',
    );
  });
});
