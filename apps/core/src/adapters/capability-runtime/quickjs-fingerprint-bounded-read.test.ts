import { createHash } from 'node:crypto';
import * as actualFs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { canonicalJson } from '../../support/canonical-json.js';
import { pureJsonLimits } from './quickjs-contract.js';
import { capabilityRuntimeFingerprint } from './quickjs-runtime.js';

const assets = vi.hoisted(() => ({ paths: [] as string[], fullReads: [] as string[], chunkSizes: [] as number[], failRead: false, failedFd: -1 }));
vi.mock('../../composition/paths.js', () => ({ capabilityRuntimeContractFiles: assets.paths, capabilityRuntimeEntrypoint: 'unused-by-fingerprint' }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      assets.fullReads.push(String(args[0]));
      return fs.readFileSync(...args);
    },
    readSync: (fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
      assets.chunkSizes.push(length);
      if (assets.failRead) {
        assets.failedFd = fd;
        throw new Error('SYNTHETIC_FINGERPRINT_READ_FAILED');
      }
      return fs.readSync(fd, buffer, offset, length, position);
    },
  };
});

let root: string;
beforeEach(() => {
  root = actualFs.mkdtempSync(join(tmpdir(), 'sapilume-bounded-fingerprint-'));
  assets.paths.splice(0, assets.paths.length, ...['snapshot.blob', 'trusted.cjs', 'exit.node'].map((name) => join(root, name)));
  for (const [index, path] of assets.paths.entries()) actualFs.writeFileSync(path, Buffer.alloc(6 * 1024 * 1024, index + 1));
  assets.fullReads.length = 0;
  assets.chunkSizes.length = 0;
  assets.failRead = false;
});
afterEach(() => actualFs.rmSync(root, { recursive: true, force: true }));

function expectedDigest() {
  const hash = createHash('sha256').update(canonicalJson(pureJsonLimits));
  for (const path of [fileURLToPath(new URL('./quickjs-runtime.ts', import.meta.url)), ...assets.paths]) hash.update(actualFs.readFileSync(path));
  assets.fullReads.length = 0;
  return hash.digest('hex');
}

it('bounds reads when the combined runtime exceeds the cache budget while keeping the complete-byte digest', () => {
  const expected = expectedDigest();
  expect(capabilityRuntimeFingerprint()).toBe(expected);
  expect(assets.fullReads).toEqual([]);
  expect(assets.chunkSizes.length).toBeGreaterThan(288);
  expect(Math.max(...assets.chunkSizes)).toBeLessThanOrEqual(64 * 1024);
  actualFs.appendFileSync(assets.paths[0]!, 'changed-after-budget-selection');
  const changed = expectedDigest();
  expect(capabilityRuntimeFingerprint()).toBe(changed);
  expect(changed).not.toBe(expected);
  expect(assets.fullReads).toEqual([]);
});

it('propagates streaming read failure and closes its opened descriptor', () => {
  assets.failRead = true;
  expect(() => capabilityRuntimeFingerprint()).toThrow('SYNTHETIC_FINGERPRINT_READ_FAILED');
  expect(assets.failedFd).toBeGreaterThanOrEqual(0);
  expect(() => actualFs.fstatSync(assets.failedFd)).toThrow();
  assets.failRead = false;
  expect(capabilityRuntimeFingerprint()).toBe(expectedDigest());
});

it('streams a compact executable that exceeds the 12 MiB cache budget', () => {
  actualFs.writeFileSync(assets.paths[0]!, Buffer.alloc(13 * 1024 * 1024, 3));
  for (const path of assets.paths.slice(1)) actualFs.writeFileSync(path, 'small-runtime-contract');
  const expected = expectedDigest();
  expect(capabilityRuntimeFingerprint()).toBe(expected);
  expect(assets.fullReads).toEqual([]);
  expect(Math.max(...assets.chunkSizes)).toBeLessThanOrEqual(64 * 1024);
});
