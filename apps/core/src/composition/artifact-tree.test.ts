import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openRegularFileNoFollowSync } from '../platform/open-regular-file-no-follow.js';
import { walkArtifactFilesV1 } from './artifact-tree.js';
import { walkArtifactFilesV1WithOpen } from './artifact-tree-base.js';

const roots: string[] = [];
const invalid = (detail: string): Error => new Error(detail);
const mebibyte = 1024 * 1024;

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(sizes: readonly number[]) {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-artifact-walk-'));
  roots.push(root);
  const files = sizes.map((bytes, index) => {
    // The walker visits names in reverse order; preserve the requested size sequence.
    const path = `file-${String(sizes.length - index).padStart(3, '0')}`;
    const content = Buffer.alloc(bytes, (index * 31 + 1) % 256);
    writeFileSync(join(root, path), content, { mode: 0o600 });
    return { path, bytes, sha256: createHash('sha256').update(content).digest('hex'), modeClass: 'REGULAR_0644' };
  });
  files.sort((left, right) => (left.path < right.path ? -1 : 1));
  return { root, files };
}

describe('artifact hash scratch ownership', () => {
  it('bounds total read scratch while preserving every byte across growth and large-to-small transitions', () => {
    const input = fixture([0, 1, 4096, mebibyte / 4 + 1, mebibyte - 1, mebibyte + 1, 1, mebibyte, 0, mebibyte, 7, mebibyte]);
    const allocate = Buffer.allocUnsafe;
    const requests: number[] = [];
    vi.spyOn(Buffer, 'allocUnsafe').mockImplementation((bytes) => {
      requests.push(bytes);
      return allocate(bytes);
    });

    expect(walkArtifactFilesV1({ root: input.root, invalid })).toEqual(input.files);
    expect(requests.length).toBeGreaterThan(0);
    expect(Math.max(...requests)).toBeLessThanOrEqual(mebibyte);
    expect(requests.reduce((total, bytes) => total + bytes, 0)).toBeLessThanOrEqual(2 * mebibyte);
  });

  it('keeps scratch local when one real file admission invokes another walk', () => {
    const outer = fixture([mebibyte + 1, 3, mebibyte + 1]);
    const inner = fixture([mebibyte, 2, 0]);
    const allocate = Buffer.allocUnsafe;
    const outerBuffers: Buffer[] = [];
    const innerBuffers: Buffer[] = [];
    let inInner = false;
    vi.spyOn(Buffer, 'allocUnsafe').mockImplementation((bytes) => {
      const buffer = allocate(bytes);
      (inInner ? innerBuffers : outerBuffers).push(buffer);
      return buffer;
    });
    let admissions = 0;
    const actual = walkArtifactFilesV1WithOpen({ root: outer.root, invalid }, (path) => {
      admissions += 1;
      if (admissions === 2) {
        inInner = true;
        try {
          expect(walkArtifactFilesV1({ root: inner.root, invalid })).toEqual(inner.files);
        } finally {
          inInner = false;
        }
      }
      return openRegularFileNoFollowSync(path);
    });
    expect(actual).toEqual(outer.files);
    expect(admissions).toBe(outer.files.length);
    expect(outerBuffers.some((buffer) => buffer.length === mebibyte)).toBe(true);
    expect(innerBuffers.some((buffer) => buffer.length === mebibyte)).toBe(true);
    for (const innerBuffer of innerBuffers) expect(outerBuffers).not.toContain(innerBuffer);
  });
});
