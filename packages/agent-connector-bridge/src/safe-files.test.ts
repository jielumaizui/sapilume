import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ConnectorPathRejected,
  appendBoundedUtf8RegularFileNoFollow,
  assertNonSymlinkDirectory,
  createUtf8RegularFileIfMissingOrExact,
  readUtf8RegularFileNoFollow,
  removeUtf8RegularFileIfExact,
  removeUtf8RegularFileIfMissingOrExact,
  replaceOwnerOnlyUtf8RegularFileNoFollow,
  replaceUtf8RegularFileNoFollow,
  assertWindowsOwnerOnlyPath,
  sealWindowsOwnerOnlyPath,
} from './safe-files.js';
import { secureNativeFiles } from './secure-native-files.js';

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
  it('rejects non-canonical portable leaves at the native mutation boundary', () => {
    const root = directory();
    const parent = secureNativeFiles.describePublishDirectory(root);
    for (const leafName of ['CON.sappa', 'portable:alternate.sappa', 'portable.sappa.', 'portable.sappa ']) {
      expect(() => secureNativeFiles.createOwnerOnlyRegularFile(root, parent.dev, parent.ino, leafName)).toThrow();
    }
  });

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

  it('never appends a bounded diagnostics stream through a symlinked target', () => {
    const root = directory();
    const target = join(root, 'target.jsonl');
    const linkedFile = join(root, 'platform-diagnostics.jsonl');
    writeFileSync(target, 'user-owned\n');
    symlinkSync(target, linkedFile);

    expect(() => appendBoundedUtf8RegularFileNoFollow(linkedFile, 'Sapilume marker\n', 1024, 512)).toThrow(ConnectorPathRejected);
    expect(readFileSync(target, 'utf8')).toBe('user-owned\n');
  });

  it('atomically replaces only the anchored regular-file entry', () => {
    const root = directory();
    const target = join(root, 'user-owned.json');
    const linkedFile = join(root, 'settings.json');
    writeFileSync(target, 'user-owned\n');
    symlinkSync(target, linkedFile);

    expect(() => replaceUtf8RegularFileNoFollow(linkedFile, 'Sapilume\n')).toThrow(ConnectorPathRejected);
    expect(readFileSync(target, 'utf8')).toBe('user-owned\n');

    const outside = directory();
    const redirectedDirectory = join(root, 'redirected');
    symlinkSync(outside, redirectedDirectory);
    expect(() => replaceUtf8RegularFileNoFollow(join(redirectedDirectory, 'settings.json'), 'Sapilume\n')).toThrow(ConnectorPathRejected);
    expect(() => readFileSync(join(outside, 'settings.json'), 'utf8')).toThrow(/ENOENT/u);

    const configured = join(root, 'configured.json');
    replaceUtf8RegularFileNoFollow(configured, 'Sapilume\n');
    expect(readFileSync(configured, 'utf8')).toBe('Sapilume\n');
  });

  it('atomically publishes a stable owner-only replacement', () => {
    const root = directory();
    const launcher = join(root, 'sapilume-stable-launcher.cjs');
    writeFileSync(launcher, '// previous launcher\n');

    replaceOwnerOnlyUtf8RegularFileNoFollow(launcher, '// candidate launcher\n');

    expect(readFileSync(launcher, 'utf8')).toBe('// candidate launcher\n');
    if (process.platform === 'win32') assertWindowsOwnerOnlyPath(launcher, false);
  });

  it('replaces a hard-linked profile entry without changing the linked target', () => {
    const root = directory();
    const target = join(root, 'user-owned.json');
    const profileEntry = join(root, 'settings.json');
    writeFileSync(target, 'user-owned\n');
    linkSync(target, profileEntry);

    replaceUtf8RegularFileNoFollow(profileEntry, 'Sapilume\n');

    expect(readFileSync(target, 'utf8')).toBe('user-owned\n');
    expect(readFileSync(profileEntry, 'utf8')).toBe('Sapilume\n');
  });

  it('accepts a maximum-sized settings snapshot after serializer expansion', () => {
    const root = directory();
    const settings = join(root, 'settings.json');
    const content = 'x'.repeat(4 * 1024 * 1024);

    replaceUtf8RegularFileNoFollow(settings, content);

    expect(readFileSync(settings, 'utf8')).toBe(content);
  });

  it('keeps a bounded diagnostics stream on its original regular file', () => {
    const root = directory();
    const diagnostics = join(root, 'platform-diagnostics.jsonl');

    appendBoundedUtf8RegularFileNoFollow(diagnostics, '1111\n', 16, 10);
    appendBoundedUtf8RegularFileNoFollow(diagnostics, '2222\n', 16, 10);
    appendBoundedUtf8RegularFileNoFollow(diagnostics, '3333\n', 16, 10);
    appendBoundedUtf8RegularFileNoFollow(diagnostics, '4444\n', 16, 10);

    const content = readFileSync(diagnostics, 'utf8');
    expect(content.length).toBeLessThanOrEqual(16);
    expect(content.split('\n').filter(Boolean)).toEqual(['4444']);
  });

  it('creates or removes only the exact owned bytes through the anchored parent', () => {
    const root = directory();
    const owned = join(root, 'sapilume.ts');
    const foreign = join(root, 'foreign.ts');

    expect(createUtf8RegularFileIfMissingOrExact(owned, 'owned\n')).toBe(true);
    expect(createUtf8RegularFileIfMissingOrExact(owned, 'owned\n')).toBe(false);
    writeFileSync(foreign, 'user-owned\n');

    expect(() => createUtf8RegularFileIfMissingOrExact(foreign, 'owned\n')).toThrow(ConnectorPathRejected);
    expect(() => removeUtf8RegularFileIfExact(foreign, 'owned\n')).toThrow(ConnectorPathRejected);
    expect(readFileSync(foreign, 'utf8')).toBe('user-owned\n');

    removeUtf8RegularFileIfExact(owned, 'owned\n');
    expect(() => readFileSync(owned, 'utf8')).toThrow(/ENOENT/u);
  });

  it('repeats an owned deletion only when the file is absent or still exact', () => {
    const root = directory();
    const owned = join(root, 'owned.ts');
    const foreign = join(root, 'foreign.ts');
    createUtf8RegularFileIfMissingOrExact(owned, 'owned\n');
    writeFileSync(foreign, 'foreign\n');

    removeUtf8RegularFileIfMissingOrExact(owned, 'owned\n');
    removeUtf8RegularFileIfMissingOrExact(owned, 'owned\n');
    expect(() => removeUtf8RegularFileIfMissingOrExact(foreign, 'owned\n')).toThrow(ConnectorPathRejected);
    expect(readFileSync(foreign, 'utf8')).toBe('foreign\n');
  });

  it('does not apply the path byte limit to owned file contents', () => {
    const root = directory();
    const owned = join(root, 'large-owned.txt');
    const content = 'x'.repeat(64 * 1024);
    expect(createUtf8RegularFileIfMissingOrExact(owned, content)).toBe(true);
    expect(createUtf8RegularFileIfMissingOrExact(owned, content)).toBe(false);
    expect(readFileSync(owned, 'utf8')).toBe(content);
    removeUtf8RegularFileIfExact(owned, content);
    expect(() => readFileSync(owned, 'utf8')).toThrow(/ENOENT/u);
  });
});

describe.skipIf(process.platform !== 'win32' || process.env['SAPILUME_ALLOW_WINDOWS_CI'] !== '1')('Windows owner-only DACL', () => {
  it('seals and then exactly re-verifies one directory and file through the native owner', () => {
    const root = directory();
    const child = join(root, 'private');
    const file = join(child, 'archive.sappa');
    mkdirSync(child);
    writeFileSync(file, 'archive');

    expect(() => assertWindowsOwnerOnlyPath(child, true)).toThrow(ConnectorPathRejected);
    expect(() => assertWindowsOwnerOnlyPath(file, false)).toThrow(ConnectorPathRejected);
    sealWindowsOwnerOnlyPath(child, true);
    sealWindowsOwnerOnlyPath(file, false);
    expect(() => assertWindowsOwnerOnlyPath(child, true)).not.toThrow();
    expect(() => assertWindowsOwnerOnlyPath(file, false)).not.toThrow();

    execFileSync('icacls', [file, '/grant', '*S-1-1-0:(R)'], { stdio: 'ignore' });
    expect(() => assertWindowsOwnerOnlyPath(file, false)).toThrow(ConnectorPathRejected);
    sealWindowsOwnerOnlyPath(file, false);
    expect(() => assertWindowsOwnerOnlyPath(file, false)).not.toThrow();
  });

  it('refuses to rewrite the DACL of a hard-linked foreign file', () => {
    const root = directory();
    const foreign = join(root, 'foreign.sappa');
    const adoptedName = join(root, 'sapilume.db-wal');
    writeFileSync(foreign, 'foreign');
    linkSync(foreign, adoptedName);

    expect(() => sealWindowsOwnerOnlyPath(adoptedName, false)).toThrow(ConnectorPathRejected);
    expect(() => assertWindowsOwnerOnlyPath(foreign, false)).toThrow(ConnectorPathRejected);
    expect(readFileSync(foreign, 'utf8')).toBe('foreign');
  });
});
