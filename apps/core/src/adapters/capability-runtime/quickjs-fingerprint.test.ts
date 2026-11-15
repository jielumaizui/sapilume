import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { canonicalJson } from '../../support/canonical-json.js';
import { pureJsonLimits } from './quickjs-contract.js';
import { capabilityRuntimeFingerprint } from './quickjs-runtime.js';

const assets = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock('../../composition/paths.js', () => ({ capabilityRuntimeContractFiles: assets.paths, capabilityRuntimeEntrypoint: 'unused-by-fingerprint' }));
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sapilume-runtime-fingerprint-'));
  assets.paths.splice(0, assets.paths.length, ...['snapshot.blob', 'trusted.cjs', 'exit.node'].map((name) => join(root, name)));
  for (const [index, path] of assets.paths.entries()) writeFileSync(path, Buffer.alloc(65536 + index, index + 1));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function originalDigest() {
  const hash = createHash('sha256').update(canonicalJson(pureJsonLimits));
  for (const path of [fileURLToPath(new URL('./quickjs-runtime.ts', import.meta.url)), ...assets.paths]) hash.update(readFileSync(path));
  return hash.digest('hex');
}

it('preserves the original complete-byte digest across repeated reads and identical file replacement', () => {
  const expected = originalDigest();
  expect(capabilityRuntimeFingerprint()).toBe(expected);
  expect(capabilityRuntimeFingerprint()).toBe(expected);
  const path = assets.paths[0]!;
  const bytes = readFileSync(path);
  rmSync(path);
  writeFileSync(path, bytes);
  expect(capabilityRuntimeFingerprint()).toBe(expected);
});

it('detects same-size byte changes even when timestamps are restored, then detects restoration', () => {
  const original = capabilityRuntimeFingerprint();
  for (const path of assets.paths) {
    const bytes = readFileSync(path);
    const before = statSync(path);
    const changed = Buffer.from(bytes);
    changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
    writeFileSync(path, changed);
    utimesSync(path, before.atime, before.mtime);
    const actual = capabilityRuntimeFingerprint();
    expect(actual).not.toBe(original);
    expect(actual).toBe(originalDigest());
    writeFileSync(path, bytes);
    utimesSync(path, before.atime, before.mtime);
    expect(capabilityRuntimeFingerprint()).toBe(original);
  }
});

it('checks EOF, truncation and missing assets without returning a stale digest', () => {
  const original = capabilityRuntimeFingerprint();
  const path = assets.paths[0]!;
  appendFileSync(path, 'extra');
  expect(capabilityRuntimeFingerprint()).toBe(originalDigest());
  expect(capabilityRuntimeFingerprint()).not.toBe(original);
  truncateSync(path, 0);
  expect(capabilityRuntimeFingerprint()).toBe(originalDigest());
  expect(capabilityRuntimeFingerprint()).not.toBe(original);
  rmSync(path);
  expect(() => capabilityRuntimeFingerprint()).toThrow();
});

it('keeps large runtime artifacts valid beyond the cache budget and still observes their changes', () => {
  const path = assets.paths[0]!;
  writeFileSync(path, Buffer.alloc(16 * 1024 * 1024 + 1, 3));
  const original = originalDigest();
  expect(capabilityRuntimeFingerprint()).toBe(original);
  expect(capabilityRuntimeFingerprint()).toBe(original);
  appendFileSync(path, 'change');
  expect(capabilityRuntimeFingerprint()).toBe(originalDigest());
  expect(capabilityRuntimeFingerprint()).not.toBe(original);
});
