import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { secureNativeFiles } from './secure-native-files.js';

const child = fileURLToPath(new URL('../../../tests/fixtures/posix-file-admission.mjs', import.meta.url));
const roots: string[] = [];
const operations = [
  'append-control',
  'read',
  'lock',
  'replace',
  'create-existing',
  'remove-exact',
  'describe',
  'stabilize',
  'open-owner',
  'remove-owner',
  'remove-artifact',
  'publish',
  'sync',
  'open-regular-control',
] as const;
const rootForCase = (): string => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sur04-')));
  roots.push(root);
  return root;
};
function run(operation: string, kind: string, environment = process.env, root = rootForCase()): void {
  const result = spawnSync(process.execPath, [child, JSON.stringify({ root, operation, kind })], {
    env: environment,
    encoding: 'utf8',
    timeout: 700,
    killSignal: 'SIGKILL',
    maxBuffer: 64 * 1024,
  });
  expect(result.stdout, result.stderr).toContain('ENTER\n');
  expect(result.error, `${operation}/${kind}: ${result.stderr}`).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('RESULT ');
  if (kind === 'published-race') expect(result.stderr.match(/PUBLISHED_FIFO_INSTALLED/g)).toHaveLength(32);
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.runIf(process.platform !== 'win32')('native existing-leaf admission', () => {
  it.each([0, 1, 2])('rejects a symlink at directory component %s while preserving the real file', (component) => {
    const root = rootForCase();
    const segments = ['first', 'second', 'third'];
    const directory = join(root, ...segments);
    mkdirSync(directory, { recursive: true });
    const file = join(directory, 'leaf');
    writeFileSync(file, 'synthetic bytes', { mode: 0o600 });
    const identity = secureNativeFiles.describeOwnerOnlyRegularFile(file, true);
    const link = join(root, ...segments.slice(0, component), 'redirected');
    symlinkSync(join(root, ...segments.slice(0, component + 1)), link);
    const redirectedDirectory = join(link, ...segments.slice(component + 1));
    const redirectedFile = join(redirectedDirectory, 'leaf');
    expect(() => secureNativeFiles.describeDirectory(redirectedDirectory, false)).toThrow('CONNECTOR_PATH_NOT_DIRECTORY');
    expect(() => secureNativeFiles.readFile(redirectedFile, 1024)).toThrow('CONNECTOR_PATH_NOT_DIRECTORY');
    expect(() =>
      secureNativeFiles.openOwnerOnlyRegularFile(redirectedFile, identity.dev, identity.ino, identity.size, identity.mtimeNs, identity.changeNs, true),
    ).toThrow('CONNECTOR_PATH_NOT_DIRECTORY');
    expect(secureNativeFiles.readFile(file, 1024).content).toBe('synthetic bytes');
  });
  it.each(operations)('%s rejects fifo without a writer', (operation) => run(operation, 'fifo'));
  for (const kind of ['fifo-writer', 'symlink', 'directory', 'socket', 'regular']) {
    it.each(operations)(`%s preserves the native contract for ${kind}`, (operation) => run(operation, kind));
  }
  it.each(['open-owner', 'remove-owner', 'remove-artifact', 'publish', 'open-regular-control'])('%s rejects a different regular identity', (operation) =>
    run(operation, 'identity'),
  );
  it.each(['describe', 'stabilize', 'open-owner', 'remove-owner', 'remove-artifact', 'publish'])('%s rejects a non-owner-only mode', (operation) =>
    run(operation, 'mode'),
  );
  it.each(['describe', 'stabilize', 'open-owner', 'remove-artifact', 'publish', 'open-regular-control'])('%s retains single-link rejection', (operation) =>
    run(operation, 'linked'),
  );
  it.each([
    'read',
    'lock',
    'replace',
    'create-existing',
    'remove-exact',
    'describe',
    'stabilize',
    'open-owner',
    'remove-owner',
    'sync',
    'open-regular-control',
  ])('%s retains legal linked-file behavior', (operation) => run(operation, 'linked-allowed'));
  it.each(['lock', 'replace', 'create-existing', 'remove-exact'])('%s rejects mismatching bytes without mutation', (operation) =>
    run(operation, 'wrong-bytes'),
  );
  it('retains the original read byte boundary', () => run('read', 'oversized'));
  it('retains immediate lock contention and reacquisition after close', () => run('lock', 'lock-contention'));
  it('retains cross-process lock contention and reacquisition', () => {
    const root = rootForCase();
    const path = join(root, 'leaf');
    writeFileSync(path, 'synthetic bytes', { mode: 0o600 });
    const descriptor = secureNativeFiles.lockRegularFile(path, 'synthetic bytes');
    try {
      run('lock', 'busy', process.env, root);
    } finally {
      closeSync(descriptor);
    }
    closeSync(secureNativeFiles.lockRegularFile(path, 'synthetic bytes'));
  });
  it.each(['createFileIfMissingOrExact', 'removeFileIfExact'] as const)('%s preserves the observed parent identity', (operation) => {
    const root = rootForCase();
    const parentPath = join(root, 'parent');
    const file = join(parentPath, 'leaf');
    mkdirSync(parentPath);
    writeFileSync(file, 'synthetic bytes', { mode: 0o600 });
    const parent = secureNativeFiles.describeDirectory(parentPath, false);
    renameSync(parentPath, join(root, 'retained'));
    mkdirSync(parentPath);
    writeFileSync(file, 'synthetic bytes', { mode: 0o600 });
    expect(() => secureNativeFiles[operation](file, 'synthetic bytes', parent.dev, parent.ino)).toThrow('CONNECTOR_PATH_CHANGED');
    expect(readFileSync(file, 'utf8')).toBe('synthetic bytes');
    expect(readFileSync(join(root, 'retained', 'leaf'), 'utf8')).toBe('synthetic bytes');
    const current = secureNativeFiles.describeDirectory(parentPath, false);
    secureNativeFiles[operation](file, 'synthetic bytes', current.dev, current.ino);
    expect(existsSync(file)).toBe(operation === 'createFileIfMissingOrExact');
    expect(readFileSync(join(root, 'retained', 'leaf'), 'utf8')).toBe('synthetic bytes');
  });
});

describe.runIf(process.platform === 'darwin')('published-leaf reopen', () => {
  const library = fileURLToPath(new URL('../build/test-fixtures/publish-race.dylib', import.meta.url));
  it('published reopen rejects fifo without a writer after the actual link succeeds', () => {
    run('publish', 'published-race', { ...process.env, DYLD_INSERT_LIBRARIES: library });
  });
});

describe.runIf(process.platform === 'darwin')('native directory normalization', () => {
  it.each(['/tmp', '/var', '/etc'])('retains the fixed system alias %s', (path) => {
    const alias = secureNativeFiles.describeDirectory(path, false);
    const actual = secureNativeFiles.describeDirectory(`/private${path}`, false);
    expect([alias.dev, alias.ino]).toEqual([actual.dev, actual.ino]);
  });
  it('retains root and redundant separators but rejects dot components', () => {
    const root = secureNativeFiles.describeDirectory('/', false);
    const separators = secureNativeFiles.describeDirectory('///', false);
    expect([root.dev, root.ino]).toEqual([separators.dev, separators.ino]);
    expect(() => secureNativeFiles.describeDirectory('/private/./tmp', false)).toThrow(expect.objectContaining({ code: 'CONNECTOR_PATH_NOT_DIRECTORY' }));
    expect(() => secureNativeFiles.describeDirectory('/private/../private/tmp', false)).toThrow(
      expect.objectContaining({ code: 'CONNECTOR_PATH_NOT_DIRECTORY' }),
    );
  });
});
