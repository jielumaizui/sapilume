import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { chmodSync, closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  appendBoundedUtf8RegularFileNoFollow,
  assertNonSymlinkDirectory,
  assertWindowsOwnerOnlyPath,
  ConnectorPathRejected,
  createUtf8RegularFileIfMissingOrExact,
  readUtf8RegularFileNoFollow,
  removeUtf8RegularFileIfExact,
  removeUtf8RegularFileIfMissingOrExact,
  replaceOwnerOnlyUtf8RegularFileNoFollow,
  replaceUtf8RegularFileIfExact,
  replaceUtf8RegularFileNoFollow,
  sealWindowsOwnerOnlyPath,
} from './safe-files.js';
import { secureNativeFiles } from './secure-native-files.js';

const directories: string[] = [];
const children = new Map<ChildProcess, { closed: boolean; error?: Error }>();

function directory(): string {
  const value = mkdtempSync(join(tmpdir(), 'sapilume-connector-safe-files-'));
  directories.push(value);
  return value;
}

async function waitForFixtureReady(child: ChildProcess, label: string): Promise<() => Promise<void>> {
  const state: { closed: boolean; error?: Error } = { closed: false };
  children.set(child, state);
  const onLateError = (error: Error) => {
    state.error = error;
  };
  child.on('error', onLateError);
  child.once('close', () => {
    state.closed = true;
    child.off('error', onLateError);
  });
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      child.off('error', finish);
      child.off('close', onClose);
      if (error === undefined) resolve();
      else reject(error);
    };
    const onData = (chunk: Buffer) => finish(chunk.toString('utf8').includes('READY') ? undefined : new Error(label + ' returned invalid readiness output'));
    const onClose = () => finish(new Error(label + ' closed before readiness'));
    const timer = setTimeout(() => finish(new Error(label + ' readiness timed out')), 5_000);
    child.stdout?.once('data', onData);
    child.once('error', finish);
    child.once('close', onClose);
  });
  return async () => {
    await vi.waitFor(() => expect(state.closed, label + ' close').toBe(true), { timeout: 5_000 });
    if (state.error !== undefined) throw state.error;
  };
}

async function holdWritableFile(path: string): Promise<{ readonly child: ChildProcess; readonly release: () => Promise<void> }> {
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      [
        "import { closeSync, openSync } from 'node:fs';",
        "const fd=openSync(process.argv[1],'r+');",
        "process.stdout.write('READY\\n');",
        "process.stdin.once('data',()=>{closeSync(fd);});",
        'process.stdin.resume();',
      ].join(' '),
      path,
    ],
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  );
  const waitForClose = await waitForFixtureReady(child, 'writer holder');
  return {
    child,
    release: async () => {
      child.stdin?.end('release');
      await waitForClose();
      if (child.exitCode !== 0) throw new Error(`writer holder exited ${child.exitCode}`);
    },
  };
}

async function leaveReplacementTemporaryFromTerminatedProcess(path: string): Promise<void> {
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      [
        "import { openSync, writeSync } from 'node:fs';",
        "const fd=openSync(process.argv[1],'wx');",
        "writeSync(fd,'partial replacement');",
        "process.stdout.write('READY\\n');",
        'setInterval(()=>{},1000);',
      ].join(' '),
      path,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  const waitForClose = await waitForFixtureReady(child, 'replacement temporary');
  if (!child.kill()) throw new Error('replacement temporary process could not be terminated');
  await waitForClose();
}

afterEach(async () => {
  if (process.platform !== 'win32') {
    while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
    return;
  }
  const failures: unknown[] = [];
  for (const [child, state] of children) {
    try {
      if (!state.closed) child.kill('SIGKILL');
      await vi.waitFor(() => expect(state.closed).toBe(true), { timeout: 5_000 });
      if (state.error !== undefined) throw state.error;
    } catch (error) {
      failures.push(error);
    }
  }
  children.clear();
  while (directories.length > 0) {
    try {
      rmSync(directories.pop()!, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'safe file fixture cleanup failed');
});

describe('connector no-follow file boundary', () => {
  it('enumerates owner-only directory leaves with an exact entry limit', () => {
    const root = directory();
    secureNativeFiles.ensureOwnerOnlyDirectory(root);
    writeFileSync(join(root, 'alpha.txt'), 'alpha');
    writeFileSync(join(root, '第二.txt'), 'second');

    expect([...secureNativeFiles.ownerOnlyDirectoryEntries(root, 2)].sort()).toEqual(['alpha.txt', '第二.txt'].sort());
    expect(() => secureNativeFiles.ownerOnlyDirectoryEntries(root, 1)).toThrow(expect.objectContaining({ code: 'CONNECTOR_PATH_LIMIT_EXCEEDED' }));
  });

  it('rejects non-canonical portable leaves at the native mutation boundary', () => {
    const root = directory();
    const parent = secureNativeFiles.describePublishDirectory(root);
    for (const leafName of ['CON.sappa', 'portable:alternate.sappa', 'portable.sappa.', 'portable.sappa ']) {
      expect(() => secureNativeFiles.createOwnerOnlyRegularFile(root, parent.dev, parent.ino, leafName)).toThrow();
    }
  });

  it.runIf(process.platform === 'win32')('rolls back both exact files when libuv descriptor transfer fails', () => {
    const ownerRoot = directory();
    const scratchRoot = directory();
    const owner = secureNativeFiles.ensureOwnerOnlyDirectory(ownerRoot);
    const scratch = secureNativeFiles.ensureOwnerOnlyScratchDirectory(scratchRoot);
    const descriptors: number[] = [];
    let exhausted = false;
    try {
      for (let count = 0; count < 32_768; count += 1) {
        try {
          descriptors.push(openSync('\\\\.\\NUL', 'r'));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EMFILE') throw error;
          exhausted = true;
          break;
        }
      }
      expect(exhausted).toBe(true);
      expect(() => secureNativeFiles.createOwnerOnlyRegularFile(owner.path, owner.dev, owner.ino, 'descriptor-failed.tmp')).toThrow(
        'libuv descriptor conversion failed',
      );
      expect(() => secureNativeFiles.createOwnerOnlyScratchRegularFile(scratch.path, scratch.dev, scratch.ino, 'descriptor-failed.tmp')).toThrow(
        'libuv descriptor conversion failed',
      );
    } finally {
      const failures: unknown[] = [];
      for (const descriptor of descriptors.reverse()) {
        try {
          closeSync(descriptor);
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) throw new AggregateError(failures, 'descriptor exhaustion fixture cleanup failed');
    }
    expect(existsSync(join(ownerRoot, 'descriptor-failed.tmp'))).toBe(false);
    expect(existsSync(join(scratchRoot, 'descriptor-failed.tmp'))).toBe(false);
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

  it('checks the complete snapshot and rejects changes made before conditional replacement', () => {
    const root = directory();
    const settings = join(root, 'settings.json');
    writeFileSync(settings, '{"theme":"dark"}\n');

    replaceUtf8RegularFileIfExact(settings, '{"theme":"dark"}\n', '{"theme":"light"}\n');
    expect(readFileSync(settings, 'utf8')).toBe('{"theme":"light"}\n');

    writeFileSync(settings, '{"theme":"light","userConcurrent":true}\n');
    expect(() => replaceUtf8RegularFileIfExact(settings, '{"theme":"light"}\n', '{"theme":"system"}\n')).toThrow(ConnectorPathRejected);
    expect(readFileSync(settings, 'utf8')).toBe('{"theme":"light","userConcurrent":true}\n');
  });

  it.runIf(process.platform === 'win32')('recovers only the predictable sibling temporary after a terminated replace process', async () => {
    const root = directory();
    const plain = join(root, 'settings.json');
    const exact = join(root, 'lifecycle.json');
    const ownerOnly = join(root, 'launcher.cjs');
    writeFileSync(plain, 'old plain');
    writeFileSync(exact, 'old exact');
    writeFileSync(ownerOnly, 'old owner');

    const plainTemporary = join(root, '.settings.json.sapilume-replace.tmp');
    await leaveReplacementTemporaryFromTerminatedProcess(plainTemporary);
    replaceUtf8RegularFileNoFollow(plain, 'new plain');
    expect(readFileSync(plain, 'utf8')).toBe('new plain');
    expect(existsSync(plainTemporary)).toBe(false);

    const exactTemporary = join(root, '.lifecycle.json.sapilume-replace.tmp');
    writeFileSync(exactTemporary, 'partial exact');
    replaceUtf8RegularFileIfExact(exact, 'old exact', 'new exact');
    expect(readFileSync(exact, 'utf8')).toBe('new exact');
    expect(existsSync(exactTemporary)).toBe(false);

    const ownerTemporary = join(root, '.launcher.cjs.sapilume-replace.tmp');
    writeFileSync(ownerTemporary, 'partial owner');
    replaceOwnerOnlyUtf8RegularFileNoFollow(ownerOnly, 'new owner');
    expect(readFileSync(ownerOnly, 'utf8')).toBe('new owner');
    expect(existsSync(ownerTemporary)).toBe(false);
    assertWindowsOwnerOnlyPath(ownerOnly, false);
  });

  it.runIf(process.platform === 'win32')('fails closed without deleting a hard-linked replacement sibling', () => {
    const root = directory();
    const target = join(root, 'settings.json');
    const temporary = join(root, '.settings.json.sapilume-replace.tmp');
    const foreignLink = join(root, 'foreign-linked.tmp');
    writeFileSync(target, 'user content');
    writeFileSync(temporary, 'foreign content');
    linkSync(temporary, foreignLink);

    expect(() => replaceUtf8RegularFileNoFollow(target, 'replacement')).toThrow(expect.objectContaining({ code: 'CONNECTOR_PATH_TEMPORARY_RECOVERY_INVALID' }));
    expect(readFileSync(target, 'utf8')).toBe('user content');
    expect(readFileSync(temporary, 'utf8')).toBe('foreign content');
    expect(readFileSync(foreignLink, 'utf8')).toBe('foreign content');
  });

  it.runIf(process.platform === 'win32')('surfaces failure to clean a recoverable replacement sibling', () => {
    const root = directory();
    const target = join(root, 'settings.json');
    const temporary = join(root, '.settings.json.sapilume-replace.tmp');
    writeFileSync(target, 'user content');
    writeFileSync(temporary, 'stale content');
    chmodSync(temporary, 0o444);
    try {
      expect(() => replaceUtf8RegularFileNoFollow(target, 'replacement')).toThrow(expect.objectContaining({ code: 'CONNECTOR_PATH_TEMPORARY_CLEANUP_FAILED' }));
      expect(readFileSync(target, 'utf8')).toBe('user content');
      expect(existsSync(temporary)).toBe(true);
    } finally {
      chmodSync(temporary, 0o600);
    }
  });

  it.runIf(process.platform === 'win32')('does not create the final file when its staging sibling cannot be safely recovered', () => {
    const root = directory();
    const target = join(root, 'new-settings.json');
    const temporary = join(root, '.new-settings.json.sapilume-replace.tmp');
    const foreignLink = join(root, 'foreign.tmp');
    writeFileSync(temporary, 'foreign');
    linkSync(temporary, foreignLink);

    expect(() => createUtf8RegularFileIfMissingOrExact(target, 'candidate')).toThrow(
      expect.objectContaining({ code: 'CONNECTOR_PATH_TEMPORARY_RECOVERY_INVALID' }),
    );
    expect(existsSync(target)).toBe(false);
    expect(readFileSync(temporary, 'utf8')).toBe('foreign');
    expect(readFileSync(foreignLink, 'utf8')).toBe('foreign');
  });

  it.runIf(process.platform === 'win32')('removes its exact sibling temporary when destination validation fails', () => {
    const root = directory();
    const target = join(root, 'settings.json');
    const temporary = join(root, '.settings.json.sapilume-replace.tmp');
    mkdirSync(target);

    expect(() => replaceUtf8RegularFileNoFollow(target, 'replacement')).toThrow(ConnectorPathRejected);
    expect(existsSync(temporary)).toBe(false);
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

  it.runIf(process.platform === 'win32')('fails stable read and exact-byte operations closed while the same file has a writer', async () => {
    const root = directory();
    const owned = join(root, 'stable-owned.txt');
    writeFileSync(owned, 'owned-generation\n');
    const holder = await holdWritableFile(owned);
    try {
      expect(() => readUtf8RegularFileNoFollow(owned, 1024)).toThrow(ConnectorPathRejected);
      expect(() => createUtf8RegularFileIfMissingOrExact(owned, 'owned-generation\n')).toThrow(ConnectorPathRejected);
      expect(() => removeUtf8RegularFileIfExact(owned, 'owned-generation\n')).toThrow(ConnectorPathRejected);
      expect(readFileSync(owned, 'utf8')).toBe('owned-generation\n');
    } finally {
      await holder.release();
    }

    expect(readUtf8RegularFileNoFollow(owned, 1024).content).toBe('owned-generation\n');
    expect(createUtf8RegularFileIfMissingOrExact(owned, 'owned-generation\n')).toBe(false);
    removeUtf8RegularFileIfExact(owned, 'owned-generation\n');
    expect(() => readFileSync(owned, 'utf8')).toThrow(/ENOENT/u);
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
  it('enforces the requested hard-link policy on the identity-pinned native reopen', () => {
    const root = directory();
    const file = join(root, 'archive.sappa');
    const secondLink = join(root, 'archive-linked.sappa');
    writeFileSync(file, 'archive');
    sealWindowsOwnerOnlyPath(file, false);
    linkSync(file, secondLink);
    const identity = secureNativeFiles.describeOwnerOnlyRegularFile(file, false);

    expect(() =>
      secureNativeFiles.openOwnerOnlyRegularFile(file, identity.dev, identity.ino, identity.size, identity.mtimeNs, identity.changeNs, true),
    ).toThrow(expect.objectContaining({ code: 'CONNECTOR_PATH_OWNER_ONLY_INVALID' }));
    const descriptor = secureNativeFiles.openOwnerOnlyRegularFile(file, identity.dev, identity.ino, identity.size, identity.mtimeNs, identity.changeNs, false);
    closeSync(descriptor);
  });

  it('seals and then exactly re-verifies one directory and file through the native owner', () => {
    expect.assertions(6);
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

    execFileSync('icacls', [file, '/grant', '*S-1-1-0:(R)'], { stdio: 'ignore', timeout: 15_000, windowsHide: true });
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
