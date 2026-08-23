import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closeRegularFileNoFollowSync, openRegularFileNoFollowSync } from './open-regular-file-no-follow.js';

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('native regular-file no-follow owner', () => {
  it('opens the observed regular file through a native descriptor', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-no-follow-'));
    roots.push(root);
    const path = join(root, 'entry.txt');
    writeFileSync(path, 'exact');
    const descriptor = openRegularFileNoFollowSync(path);
    try {
      expect(readFileSync(descriptor, 'utf8')).toBe('exact');
    } finally {
      closeRegularFileNoFollowSync(descriptor);
    }
  });

  it('rejects a symbolic-link terminal before native open', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-no-follow-'));
    roots.push(root);
    const target = join(root, 'target.txt');
    const link = join(root, 'link.txt');
    writeFileSync(target, 'do not expose');
    symlinkSync(target, link);
    expect(() => openRegularFileNoFollowSync(link)).toThrow('NO_FOLLOW_REGULAR_FILE_INVALID');
  });
});
