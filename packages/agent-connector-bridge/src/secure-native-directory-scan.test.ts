import { execFileSync } from 'node:child_process';
import { closeSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type NativeDirectoryScanHandle, secureNativeFiles } from './secure-native-files.js';

function scan(path: string): NativeDirectoryScanHandle {
  const identity = lstatSync(path, { bigint: true });
  return secureNativeFiles.openDirectoryScan(path, identity.dev, identity.ino);
}

function names(handle: NativeDirectoryScanHandle): string[] {
  const result: string[] = [];
  for (let pages = 0; pages < 100; pages += 1) {
    const page = secureNativeFiles.readDirectoryScanPage(handle);
    if (page === null) return result;
    result.push(...page.map((name) => (typeof name === 'string' ? name : name.toString('utf8'))));
  }
  throw new Error('bounded fixture enumeration did not finish');
}

describe('native directory scan identity', () => {
  it.skipIf(process.platform !== 'win32')('preserves unpaired Windows UTF-16 names through listing, stat and relative file open', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-native-scan-utf16-'));
    const leaf = 'unpaired-\ud800.txt';
    // Node encodes path strings as UTF-8 and replaces unpaired units before
    // calling libuv. Use the Windows UTF-16 filesystem API for this fixture.
    const fixture = (command: string) =>
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        env: { ...process.env, SAPILUME_TEST_DIRECTORY: root },
        timeout: 30_000,
      });
    fixture("[IO.File]::WriteAllText([IO.Path]::Combine($env:SAPILUME_TEST_DIRECTORY, ('unpaired-' + [char]0xD800 + '.txt')), 'EXACT_NAME')");
    writeFileSync(join(root, 'unpaired-\ufffd.txt'), 'DIFFERENT_NAME');
    const handle = scan(root);
    try {
      expect(names(handle).sort()).toEqual([leaf, 'unpaired-\ufffd.txt'].sort());
      const file = secureNativeFiles.statDirectoryScanEntry(handle, leaf);
      const descriptor = secureNativeFiles.openRegularFileNoFollow(leaf, file.dev, file.ino, Number(file.size), file.mtimeNs, file.ctimeNs, false, handle);
      try {
        expect(readFileSync(descriptor, 'utf8')).toBe('EXACT_NAME');
      } finally {
        closeSync(descriptor);
      }
    } finally {
      secureNativeFiles.closeDirectoryScan(handle);
      fixture('[IO.Directory]::Delete($env:SAPILUME_TEST_DIRECTORY, $true)');
    }
  });

  it.skipIf(process.platform === 'win32')('rejects a FIFO replacement without waiting for a writer', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-native-scan-fifo-'));
    const moduleUrl = new URL('../dist/secure-native-files.js', import.meta.url).href;
    const program = `
      import { secureNativeFiles as native } from ${JSON.stringify(moduleUrl)};
      import { writeFileSync, lstatSync, unlinkSync } from 'node:fs';
      import { execFileSync } from 'node:child_process';
      const root = ${JSON.stringify(root)};
      const path = root + '/entry';
      writeFileSync(path, 'original');
      const identity = lstatSync(root, { bigint: true });
      const handle = native.openDirectoryScan(root, identity.dev, identity.ino);
      const file = native.statDirectoryScanEntry(handle, 'entry');
      unlinkSync(path);
      execFileSync('mkfifo', [path], { timeout: 2000 });
      let rejected = false;
      try { native.openRegularFileNoFollow('entry', file.dev, file.ino, Number(file.size), file.mtimeNs, file.ctimeNs, false, handle); }
      catch { rejected = true; }
      finally { native.closeDirectoryScan(handle); }
      if (!rejected) process.exitCode = 1;
    `;
    try {
      expect(() => execFileSync(process.execPath, ['--input-type=module', '-e', program], { timeout: 5000 })).not.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reads all pages from the same directory without dropping buffered entries', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-native-scan-pages-'));
    let handle: NativeDirectoryScanHandle | undefined;
    try {
      for (let index = 0; index < 600; index += 1) {
        writeFileSync(join(root, `${String(index).padStart(4, '0')}-${'leaf'.repeat(25)}.txt`), 'x');
      }
      for (const name of ['中.txt', '😀.txt', 'é.txt', 'é.txt']) writeFileSync(join(root, name), name);
      const expected = readdirSync(root);
      handle = scan(root);
      const actual = names(handle);
      expect(new Set(actual).size).toBe(expected.length);
      expect([...actual].sort()).toEqual([...expected].sort());
      if (process.platform === 'win32') expect(actual).toEqual(expected);
      expect(secureNativeFiles.readDirectoryScanPage(handle)).toBeNull();
    } finally {
      if (handle !== undefined) secureNativeFiles.closeDirectoryScan(handle);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['root', 'ancestor'] as const)('reads the pinned %s after an ordinary directory replacement', (location) => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-native-scan-swap-'));
    const bound = join(root, 'bound');
    mkdirSync(bound);
    const nested = join(bound, 'nested');
    mkdirSync(nested);
    writeFileSync(join(nested, 'original.txt'), 'ORIGINAL');
    const rootIdentity = lstatSync(bound, { bigint: true });
    const rootHandle = scan(bound);
    let child: NativeDirectoryScanHandle | undefined;
    try {
      const childIdentity = secureNativeFiles.statDirectoryScanEntry(rootHandle, 'nested');
      if (location === 'ancestor') child = secureNativeFiles.openDirectoryScan('nested', childIdentity.dev, childIdentity.ino, rootHandle);
      const moved = join(root, 'original-directory');
      const replaced = location === 'root' ? bound : nested;
      renameSync(replaced, moved);
      mkdirSync(replaced);
      const replacementNested = location === 'root' ? join(replaced, 'nested') : replaced;
      if (location === 'root') mkdirSync(replacementNested);
      writeFileSync(join(replacementNested, 'original.txt'), 'REPLACEMENT');
      // Windows rejects ancestor rename while a descendant directory is open.
      // Open the child through the already-pinned root after that root moved.
      child ??= secureNativeFiles.openDirectoryScan('nested', childIdentity.dev, childIdentity.ino, rootHandle);
      expect(names(child)).toEqual(['original.txt']);
      const file = secureNativeFiles.statDirectoryScanEntry(child, 'original.txt');
      const descriptor = secureNativeFiles.openRegularFileNoFollow(
        'original.txt',
        file.dev,
        file.ino,
        Number(file.size),
        file.mtimeNs,
        file.ctimeNs,
        false,
        child,
      );
      try {
        expect(readFileSync(descriptor, 'utf8')).toBe('ORIGINAL');
      } finally {
        closeSync(descriptor);
      }
      const openReplaced = () =>
        location === 'root'
          ? secureNativeFiles.openDirectoryScan(bound, rootIdentity.dev, rootIdentity.ino)
          : secureNativeFiles.openDirectoryScan('nested', childIdentity.dev, childIdentity.ino, rootHandle);
      expect(openReplaced).toThrow(expect.objectContaining({ code: 'CONNECTOR_PATH_CHANGED' }));
    } finally {
      if (child !== undefined) secureNativeFiles.closeDirectoryScan(child);
      secureNativeFiles.closeDirectoryScan(rootHandle);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects fabricated and closed handles while closing idempotently', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-native-scan-lifetime-'));
    const handle = scan(root);
    try {
      const forged = {} as NativeDirectoryScanHandle;
      for (const invalid of [forged, Object.create(handle) as NativeDirectoryScanHandle]) {
        expect(() => secureNativeFiles.directoryScanGeneration(invalid)).toThrow(expect.objectContaining({ code: 'CONNECTOR_DIRECTORY_SCAN_INVALID' }));
        expect(() => secureNativeFiles.readDirectoryScanPage(invalid)).toThrow(expect.objectContaining({ code: 'CONNECTOR_DIRECTORY_SCAN_INVALID' }));
        expect(() => secureNativeFiles.closeDirectoryScan(invalid)).toThrow(expect.objectContaining({ code: 'CONNECTOR_DIRECTORY_SCAN_INVALID' }));
      }
      secureNativeFiles.closeDirectoryScan(handle);
      expect(() => secureNativeFiles.closeDirectoryScan(handle)).not.toThrow();
      expect(() => secureNativeFiles.readDirectoryScanPage(handle)).toThrow(expect.objectContaining({ code: 'CONNECTOR_DIRECTORY_SCAN_CLOSED' }));
      expect(() => secureNativeFiles.directoryScanGeneration(handle)).toThrow(expect.objectContaining({ code: 'CONNECTOR_DIRECTORY_SCAN_CLOSED' }));
      expect(() => secureNativeFiles.statDirectoryScanEntry(handle, 'file.txt')).toThrow(expect.objectContaining({ code: 'CONNECTOR_DIRECTORY_SCAN_CLOSED' }));
      expect(() => secureNativeFiles.openDirectoryScan('nested', 0n, 0n, handle)).toThrow(expect.objectContaining({ code: 'CONNECTOR_DIRECTORY_SCAN_CLOSED' }));
    } finally {
      secureNativeFiles.closeDirectoryScan(handle);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not follow directory links or accept a multi-component relative name', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-native-scan-links-'));
    mkdirSync(join(root, 'target'));
    symlinkSync(join(root, 'target'), join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    const handle = scan(root);
    try {
      const target = secureNativeFiles.statDirectoryScanEntry(handle, 'target');
      expect(secureNativeFiles.statDirectoryScanEntry(handle, 'link').kind).toBe('OTHER');
      expect(() => secureNativeFiles.openDirectoryScan('link', target.dev, target.ino, handle)).toThrow();
      for (const leaf of ['..', '.', 'target/child']) {
        expect(() => secureNativeFiles.statDirectoryScanEntry(handle, leaf)).toThrow();
        expect(() => secureNativeFiles.openDirectoryScan(leaf, target.dev, target.ino, handle)).toThrow();
      }
    } finally {
      secureNativeFiles.closeDirectoryScan(handle);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
