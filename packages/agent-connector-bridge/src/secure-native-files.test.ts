import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  deleteWindowsOfficeSandboxProfileWithReleaseWait,
  isWindowsOfficeSandboxCleanupFailure,
  isWindowsOfficeSandboxRollbackFailure,
  secureNativeFiles,
  WINDOWS_OFFICE_SANDBOX_CLEANUP_FAILED,
  WINDOWS_OFFICE_SANDBOX_ROLLBACK_FAILED,
} from './secure-native-files.js';

describe('exclusive private directory creation in a direct parent', () => {
  it('keeps the existing parent profile while sealing only the newly created child', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-native-lock-parent-'));
    try {
      if (process.platform !== 'win32') chmodSync(root, 0o755);
      const before = lstatSync(root, { bigint: true });
      const parent = secureNativeFiles.describeDirectory(root, false);
      if (process.platform !== 'win32') expect(() => secureNativeFiles.createOwnerOnlyDirectory(root, parent.dev, parent.ino, 'strict')).toThrow();
      const created = secureNativeFiles.createOwnerOnlyDirectory(root, parent.dev, parent.ino, 'claim', false);
      const verified = secureNativeFiles.describeDirectory(join(root, 'claim'), true);
      expect([verified.dev, verified.ino]).toEqual([created.dev, created.ino]);
      expect(lstatSync(root, { bigint: true }).mode).toBe(before.mode);
      expect(() => secureNativeFiles.createOwnerOnlyDirectory(root, parent.dev, parent.ino, 'claim', false)).toThrow();
      expect(() => secureNativeFiles.createOwnerOnlyDirectory(root, parent.dev, parent.ino + 1n, 'wrong-parent', false)).toThrow();
      expect(existsSync(join(root, 'wrong-parent'))).toBe(false);
      secureNativeFiles.removeOwnerOnlyDirectory(created.path, created.dev, created.ino, parent.dev, parent.ino);
      expect(existsSync(join(root, 'claim'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects malformed optional policy arguments before touching any path', () => {
    const create = secureNativeFiles.createOwnerOnlyDirectory as (...args: unknown[]) => unknown;
    for (const args of [[], ['invalid', 1n, 1n, 'leaf', null], ['invalid', 1n, 1n, 'leaf', false, false]]) {
      expect(() => create(...args)).toThrow();
    }
  });
});

describe('native UTF-8 file reading', () => {
  it('enforces the caller byte limit without truncating a multibyte character', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-native-utf8-'));
    try {
      const path = join(root, 'data.txt');
      const content = '中😀';
      const byteLength = Buffer.byteLength(content);
      writeFileSync(path, content);
      expect(() => secureNativeFiles.readFile(path, byteLength - 1)).toThrow(expect.objectContaining({ code: 'CONNECTOR_PATH_TOO_LARGE' }));
      expect(secureNativeFiles.readFile(path, byteLength).content).toBe(content);
      expect(readFileSync(path, 'utf8')).toBe(content);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([[0xf0, 0x90, 0x80], [0xed, 0xa0, 0x80], [0xff], [0xc0, 0xaf], [0xe0, 0x80, 0xaf], [0xf4, 0x90, 0x80, 0x80], [0x80]])(
    'rejects malformed bytes before string conversion: %j',
    (...bytes) => {
      const root = mkdtempSync(join(tmpdir(), 'sapilume-native-utf8-'));
      try {
        const path = join(root, 'data.txt');
        const content = Buffer.from(bytes);
        writeFileSync(path, content);
        expect(() => secureNativeFiles.readFile(path, 1024)).toThrow(expect.objectContaining({ code: 'CONNECTOR_PATH_INVALID_UTF8' }));
        expect(readFileSync(path)).toEqual(content);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.each(['', '中文😀', '\uFFFD'])('preserves valid UTF-8 content: %j', (content) => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-native-utf8-'));
    try {
      const path = join(root, 'data.txt');
      writeFileSync(path, content);
      expect(secureNativeFiles.readFile(path, 1024).content).toBe(content);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.runIf(process.platform === 'win32')('Windows identity-bound directory publication', () => {
  it('rejects missing and extra publication arguments before opening a path', () => {
    const publish = secureNativeFiles.publishWindowsDirectoryIfIdentity as (...args: unknown[]) => unknown;
    for (const args of [[], ['invalid', 'invalid', 1n, 1n, 1n], ['invalid', 'invalid', 1n, 1n, 1n, 1n, true]]) {
      expect(() => publish(...args)).toThrow('directory publication requires two paths and two identities');
    }
  });

  it.each(['none', 'source', 'parent', 'destination'] as const)('publishes only the observed directory with %s replaced', (replaced) => {
    const scratch = mkdtempSync(join(tmpdir(), 'sapilume-directory-publication-'));
    try {
      const parentPath = join(scratch, 'parent');
      const source = join(parentPath, 'source');
      const destination = join(parentPath, 'destination');
      mkdirSync(source, { recursive: true });
      writeFileSync(join(source, 'owned.txt'), 'owned');
      const parent = secureNativeFiles.describeDirectory(parentPath, false);
      const directory = secureNativeFiles.describeDirectory(source, false);
      if (replaced === 'source' || replaced === 'parent') {
        const path = replaced === 'source' ? source : parentPath;
        renameSync(path, `${path}.retained`);
        mkdirSync(source, { recursive: true });
        writeFileSync(join(source, 'owned.txt'), 'owned');
      } else if (replaced === 'destination') {
        mkdirSync(destination);
        writeFileSync(join(destination, 'foreign.txt'), 'preserve');
      }
      const publish = () => secureNativeFiles.publishWindowsDirectoryIfIdentity(source, destination, directory.dev, directory.ino, parent.dev, parent.ino);
      if (replaced === 'none') {
        const published = publish();
        expect([published.dev, published.ino]).toEqual([directory.dev, directory.ino]);
        expect(existsSync(source)).toBe(false);
        expect(readFileSync(join(destination, 'owned.txt'), 'utf8')).toBe('owned');
      } else {
        expect(publish).toThrow();
        expect(readFileSync(join(source, 'owned.txt'), 'utf8')).toBe('owned');
        if (replaced === 'destination') expect(readFileSync(join(destination, 'foreign.txt'), 'utf8')).toBe('preserve');
        else {
          expect(existsSync(destination)).toBe(false);
          const retainedSource = replaced === 'source' ? `${source}.retained` : join(`${parentPath}.retained`, 'source');
          expect(readFileSync(join(retainedSource, 'owned.txt'), 'utf8')).toBe('owned');
        }
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe.runIf(process.platform === 'win32')('Windows identity-bound empty directory removal', () => {
  it('rejects partial parent identity arguments before opening a file', () => {
    const remove = secureNativeFiles.removeFileIfExact as (...args: unknown[]) => void;
    for (const args of [[], ['invalid', 'bytes', 1n], ['invalid', 'bytes', 1n, 1n, true]]) {
      expect(() => remove(...args)).toThrow('exact file removal requires content and optionally a parent identity');
    }
  });

  it('preserves identical file bytes when the observed parent directory was replaced', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-file-parent-'));
    try {
      const parentPath = join(root, 'parent');
      const file = join(parentPath, 'owned.txt');
      mkdirSync(parentPath);
      writeFileSync(file, 'owned');
      const parent = secureNativeFiles.describeDirectory(parentPath, false);
      renameSync(parentPath, `${parentPath}.retained`);
      mkdirSync(parentPath);
      writeFileSync(file, 'owned');
      expect(() => secureNativeFiles.removeFileIfExact(file, 'owned', parent.dev, parent.ino)).toThrow('CONNECTOR_PATH_CHANGED');
      expect(readFileSync(file, 'utf8')).toBe('owned');
      expect(readFileSync(join(`${parentPath}.retained`, 'owned.txt'), 'utf8')).toBe('owned');
      const currentParent = secureNativeFiles.describeDirectory(parentPath, false);
      expect(() => secureNativeFiles.removeFileIfExact(file, 'foreign', currentParent.dev, currentParent.ino)).toThrow();
      expect(readFileSync(file, 'utf8')).toBe('owned');
      secureNativeFiles.removeFileIfExact(file, 'owned', currentParent.dev, currentParent.ino);
      expect(existsSync(file)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects missing and extra arguments before opening a path', () => {
    const remove = secureNativeFiles.removeWindowsDirectoryIfIdentity as (...args: unknown[]) => void;
    for (const args of [[], ['invalid', 1n, 1n, 1n], ['invalid', 1n, 1n, 1n, 1n, true]]) {
      expect(() => remove(...args)).toThrow('directory removal requires a path and two identities');
    }
  });

  it('preserves a nonempty directory and removes it only after its content is gone', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-directory-identity-'));
    try {
      const child = join(root, 'child');
      mkdirSync(child);
      const parent = secureNativeFiles.describeDirectory(root, false);
      const directory = secureNativeFiles.describeDirectory(child, false);
      const marker = join(child, 'keep.txt');
      writeFileSync(marker, 'keep');
      const remove = () => secureNativeFiles.removeWindowsDirectoryIfIdentity(child, directory.dev, directory.ino, parent.dev, parent.ino);
      expect(remove).toThrow();
      expect(readFileSync(marker, 'utf8')).toBe('keep');
      rmSync(marker);
      remove();
      expect(existsSync(child)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['directory', 'parent'] as const)('rejects replacement of the %s while preserving both trees', (replaced) => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-directory-replaced-'));
    try {
      const parentPath = join(root, 'parent');
      const child = join(parentPath, 'child');
      mkdirSync(child, { recursive: true });
      const parent = secureNativeFiles.describeDirectory(parentPath, false);
      const directory = secureNativeFiles.describeDirectory(child, false);
      const originalPath = replaced === 'directory' ? child : parentPath;
      const retained = `${originalPath}.retained`;
      renameSync(originalPath, retained);
      mkdirSync(child, { recursive: true });
      expect(() => secureNativeFiles.removeWindowsDirectoryIfIdentity(child, directory.dev, directory.ino, parent.dev, parent.ino)).toThrow();
      expect(existsSync(child)).toBe(true);
      expect(existsSync(retained)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.runIf(process.platform === 'win32')('Windows native directory ancestry arguments', () => {
  it('rejects missing and extra arguments before opening a path', () => {
    const call = secureNativeFiles.windowsDirectoryIsWithin as (...args: unknown[]) => boolean;
    for (const args of [[], ['invalid'], ['invalid', 1n, 1n, 'invalid', 1n], ['invalid', 1n, 1n, 'invalid', 1n, 1n, true]]) {
      expect(() => call(...args)).toThrow('directory ancestry requires two paths and their identities');
    }
  });
});

describe('Windows Office sandbox rollback failure boundary', () => {
  it('accepts only an Error carrying the exact native rollback code', () => {
    expect(isWindowsOfficeSandboxRollbackFailure(Object.assign(new Error('native rollback failed'), { code: WINDOWS_OFFICE_SANDBOX_ROLLBACK_FAILED }))).toBe(
      true,
    );
    expect(isWindowsOfficeSandboxRollbackFailure(Object.assign(new Error('different failure'), { code: 'WINDOWS_OFFICE_SANDBOX_INVALID' }))).toBe(false);
    expect(isWindowsOfficeSandboxRollbackFailure({ code: WINDOWS_OFFICE_SANDBOX_ROLLBACK_FAILED })).toBe(false);
  });
});

describe('Windows Office sandbox cleanup failure boundary', () => {
  it('accepts only an Error carrying the exact native cleanup code', () => {
    expect(isWindowsOfficeSandboxCleanupFailure(Object.assign(new Error('native cleanup failed'), { code: WINDOWS_OFFICE_SANDBOX_CLEANUP_FAILED }))).toBe(true);
    expect(isWindowsOfficeSandboxCleanupFailure(Object.assign(new Error('different failure'), { code: 'WINDOWS_OFFICE_SANDBOX_INVALID' }))).toBe(false);
    expect(isWindowsOfficeSandboxCleanupFailure({ code: WINDOWS_OFFICE_SANDBOX_CLEANUP_FAILED })).toBe(false);
  });

  it('retries only the typed cleanup failure within the existing Windows release budget', async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const deletion = deleteWindowsOfficeSandboxProfileWithReleaseWait(() => {
        attempts += 1;
        if (attempts < 42) {
          throw Object.assign(new Error('native cleanup contention'), { code: WINDOWS_OFFICE_SANDBOX_CLEANUP_FAILED });
        }
      });
      const observed = Promise.allSettled([deletion]);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(observed).resolves.toEqual([{ status: 'fulfilled', value: undefined }]);
      expect(attempts).toBe(42);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry an untyped cleanup failure', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const observed = Promise.allSettled([
      deleteWindowsOfficeSandboxProfileWithReleaseWait(() => {
        attempts += 1;
        throw new Error('foreign cleanup failure');
      }),
    ]);
    try {
      await vi.advanceTimersByTimeAsync(25);
      expect(attempts).toBe(1);
      await expect(observed).resolves.toEqual([{ status: 'rejected', reason: expect.objectContaining({ message: 'foreign cleanup failure' }) }]);
    } finally {
      await vi.advanceTimersByTimeAsync(5_000);
      await observed;
      vi.useRealTimers();
    }
  });
});

describe('exact file operations bind the actual opened parent', () => {
  it.each(['createFileIfMissingOrExact', 'removeFileIfExact'] as const)('%s rejects incomplete identity arguments before filesystem work', (method) => {
    const call = secureNativeFiles[method] as (...args: unknown[]) => unknown;
    for (const args of [[], ['invalid', 'bytes', 1n], ['invalid', 'bytes', 1n, 1n, true]]) {
      expect(() => call(...args)).toThrow(/exact file (operation|removal) requires/u);
    }
  });

  it.each([false, true])('rejects a replaced parent before create or exact-content reuse (existing=%s)', (existing) => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-exact-parent-'));
    try {
      const path = join(root, 'parent');
      mkdirSync(path, { mode: 0o700 });
      const expected = secureNativeFiles.describeDirectory(path, false);
      renameSync(path, `${path}.retained`);
      mkdirSync(path, { mode: 0o700 });
      const file = join(path, 'owned.txt');
      if (existing) writeFileSync(file, 'owned', { mode: 0o600 });
      expect(() => secureNativeFiles.createFileIfMissingOrExact(file, 'owned', expected.dev, expected.ino)).toThrow('CONNECTOR_PATH_CHANGED');
      expect(existsSync(file)).toBe(existing);
      const actual = secureNativeFiles.describeDirectory(path, false);
      expect(secureNativeFiles.createFileIfMissingOrExact(file, 'owned', actual.dev, actual.ino)).toBe(!existing);
      expect(secureNativeFiles.createFileIfMissingOrExact(file, 'owned', actual.dev, actual.ino)).toBe(false);
      expect(() => secureNativeFiles.removeFileIfExact(file, 'owned', expected.dev, expected.ino)).toThrow('CONNECTOR_PATH_CHANGED');
      expect(readFileSync(file, 'utf8')).toBe('owned');
      secureNativeFiles.removeFileIfExact(file, 'owned', actual.dev, actual.ino);
      expect(existsSync(file)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
