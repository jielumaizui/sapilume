import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ConnectorPathRejected,
  appendUtf8RegularFileNoFollow,
  assertNonSymlinkDirectory,
  readUtf8RegularFileNoFollow,
} from './safe-files.js';

const directories: string[] = [];

function directory(): string {
  const value = mkdtempSync(join(tmpdir(), 'sapilume-connector-safe-files-'));
  directories.push(value);
  return value;
}

afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('connector no-follow file boundary', () => {
  it('rejects a symlinked root and file instead of reading a different owner', () => {
    const root = directory();
    const target = join(root, 'target.txt');
    const linkedFile = join(root, 'linked.txt');
    writeFileSync(target, 'private target');
    symlinkSync(target, linkedFile);
    const linkedRoot = join(directory(), 'linked-root');
    symlinkSync(root, linkedRoot);

    expect(() => readUtf8RegularFileNoFollow(linkedFile, 1024)).toThrow(ConnectorPathRejected);
    expect(() => assertNonSymlinkDirectory(linkedRoot)).toThrow(ConnectorPathRejected);
  });

  it('never appends through a symlinked diagnostics target', () => {
    const root = directory();
    const target = join(root, 'target.jsonl');
    const linkedFile = join(root, 'platform-diagnostics.jsonl');
    writeFileSync(target, 'user-owned\n');
    symlinkSync(target, linkedFile);

    expect(() => appendUtf8RegularFileNoFollow(linkedFile, 'Sapilume marker\n')).toThrow(ConnectorPathRejected);
    expect(readFileSync(target, 'utf8')).toBe('user-owned\n');
  });
});
