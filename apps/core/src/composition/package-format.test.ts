import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { appendFileSync, mkdtempSync, openSync, closeSync, rmSync, truncateSync, writeSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeSapkgTestPackage } from '../test-support/sapkg-test-package.js';
import { sapkgPublicReferencePrivateKey } from '../test-support/sapkg-reference-vector.js';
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
  it('authenticates an independently framed package before returning its manifest', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-package-format-'));
    roots.push(root);
    const built = writeSapkgTestPackage({ root });

    const verified = readVerifiedSapkg01({ packagePath: built.packagePath, signerPublicKey: built.publicKey });

    expect(verified.manifest).toEqual(built.manifest);
    expect(verified.entries.map(({ path }) => path)).toEqual(built.manifest.entries.map(({ path }) => path));
    expect(verified.packageDigest).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('matches the independent public deterministic SAPKG01 byte vector', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-package-vector-'));
    roots.push(root);
    const built = writeSapkgTestPackage({ root, privateKey: sapkgPublicReferencePrivateKey() });
    const verified = readVerifiedSapkg01({ packagePath: built.packagePath, signerPublicKey: built.publicKey });
    expect(verified.packageDigest).toBe('f9691d69dbbc728895a0947ae217316ef2f45018e8ec8811c6bf802711832472');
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
