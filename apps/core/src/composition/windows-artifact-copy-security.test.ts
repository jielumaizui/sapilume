import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertWindowsOwnerOnlyPath } from '@sapilume/agent-connector-bridge/safe-files';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterEach, describe, expect, it } from 'vitest';
import { directoryIdentity } from './fs-target-discipline.js';
import { windowsArtifactCopySecurity } from './windows-artifact-copy-security.js';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});
const invalid = (detail: string): Error => new Error(detail);

function finalizeFile(
  session: ReturnType<typeof windowsArtifactCopySecurity.begin>,
  parent: ReturnType<typeof directoryIdentity>,
  leafName: string,
  bytes: string,
): string {
  const fd = secureNativeFiles.createOwnerOnlyRegularFile(parent.path, BigInt(parent.dev), BigInt(parent.ino), leafName);
  try {
    writeSync(fd, Buffer.from(bytes));
    session.finalizeOpenFile(fd, 'REGULAR_0644');
  } finally {
    closeSync(fd);
  }
  const path = join(parent.path, leafName);
  session.finalizeClosedFile(path);
  return path;
}

describe.runIf(process.platform === 'win32')('Windows artifact copy security', () => {
  it('reuses one exact bounded chunk and one case-insensitive protected-parent identity', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-windows-artifact-security-'));
    roots.push(root);
    secureNativeFiles.sealWindowsOwnerOnlyPath(root, true);
    const session = windowsArtifactCopySecurity.begin({ stagingRoot: directoryIdentity(root, invalid), invalid });

    expect(session.copyChunk(1024 * 1024)).toBe(session.copyChunk(1024 * 1024));
    expect(session.copyChunk(1024 * 1024)).toHaveLength(1024 * 1024);
    const first = session.parentIdentity(['Nested', 'Leaf']);
    expect(session.parentIdentity(['nested', 'leaf'])).toEqual(first);
    expect(readdirSync(root)).toEqual(['Nested']);
    expect(readdirSync(join(root, 'Nested'))).toEqual(['Leaf']);
    assertWindowsOwnerOnlyPath(join(root, 'Nested'), true);
    assertWindowsOwnerOnlyPath(first.path, true);
  });

  it('rejects a replaced root before creating any requested child', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'sapilume-windows-artifact-security-'));
    roots.push(workspace);
    const root = join(workspace, 'staging');
    mkdirSync(root);
    secureNativeFiles.sealWindowsOwnerOnlyPath(root, true);
    const session = windowsArtifactCopySecurity.begin({ stagingRoot: directoryIdentity(root, invalid), invalid });
    session.parentIdentity(['cached']);

    renameSync(root, join(workspace, 'displaced'));
    mkdirSync(root);
    secureNativeFiles.sealWindowsOwnerOnlyPath(root, true);

    expect(() => session.parentIdentity(['must-not-exist'])).toThrow('artifact parent identity changed during materialization');
    expect(existsSync(join(root, 'must-not-exist'))).toBe(false);
  });

  it('rejects a replaced cached ancestor before creating its next child', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-windows-artifact-security-'));
    roots.push(root);
    secureNativeFiles.sealWindowsOwnerOnlyPath(root, true);
    const session = windowsArtifactCopySecurity.begin({ stagingRoot: directoryIdentity(root, invalid), invalid });
    const nested = session.parentIdentity(['nested']);

    const displaced = join(root, 'displaced');
    renameSync(nested.path, displaced);
    mkdirSync(nested.path);
    secureNativeFiles.sealWindowsOwnerOnlyPath(nested.path, true);

    expect(() => session.parentIdentity(['nested', 'must-not-exist'])).toThrow('artifact parent identity changed during materialization');
    expect(existsSync(join(nested.path, 'must-not-exist'))).toBe(false);
  });

  it('rejects DACL drift when reopening a cached parent', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-windows-artifact-security-'));
    roots.push(root);
    secureNativeFiles.sealWindowsOwnerOnlyPath(root, true);
    const session = windowsArtifactCopySecurity.begin({ stagingRoot: directoryIdentity(root, invalid), invalid });
    const nested = session.parentIdentity(['nested']);

    execFileSync('icacls', [nested.path, '/grant', '*S-1-1-0:(R)'], { stdio: 'ignore' });
    expect(() => session.parentIdentity(['nested'])).toThrow();
    secureNativeFiles.sealWindowsOwnerOnlyPath(nested.path, true);
  });

  it('verifies a closed file against the exact protected DACL and open-handle identity', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-windows-artifact-security-'));
    roots.push(root);
    secureNativeFiles.sealWindowsOwnerOnlyPath(root, true);
    const rootIdentity = directoryIdentity(root, invalid);
    const session = windowsArtifactCopySecurity.begin({ stagingRoot: rootIdentity, invalid });

    const path = finalizeFile(session, rootIdentity, 'artifact.bin', 'artifact');

    expect(() => assertWindowsOwnerOnlyPath(path, false)).not.toThrow();
    renameSync(path, join(root, 'displaced-artifact.bin'));
    writeFileSync(path, 'artifact');
    secureNativeFiles.sealWindowsOwnerOnlyPath(path, false);
    expect(() => session.attestTree({ directories: [], files: ['artifact.bin', 'displaced-artifact.bin'] })).toThrow(
      'artifact file identity changed during materialization',
    );
  });

  it('rejects a path replacement between descriptor finalization and closed-file verification', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'sapilume-windows-artifact-security-'));
    roots.push(workspace);
    const root = join(workspace, 'staging');
    mkdirSync(root);
    secureNativeFiles.sealWindowsOwnerOnlyPath(root, true);
    const rootIdentity = directoryIdentity(root, invalid);
    const session = windowsArtifactCopySecurity.begin({ stagingRoot: rootIdentity, invalid });
    const fd = secureNativeFiles.createOwnerOnlyRegularFile(rootIdentity.path, BigInt(rootIdentity.dev), BigInt(rootIdentity.ino), 'artifact.bin');
    writeSync(fd, Buffer.from('artifact'));
    session.finalizeOpenFile(fd, 'REGULAR_0644');
    closeSync(fd);
    const path = join(root, 'artifact.bin');
    renameSync(path, join(workspace, 'displaced-artifact.bin'));
    writeFileSync(path, 'artifact');
    secureNativeFiles.sealWindowsOwnerOnlyPath(path, false);

    expect(() => session.finalizeClosedFile(path)).toThrow('artifact file identity changed before closed-file verification');
  });

  it('rejects DACL drift between descriptor finalization and closed-file verification', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-windows-artifact-security-'));
    roots.push(root);
    secureNativeFiles.sealWindowsOwnerOnlyPath(root, true);
    const rootIdentity = directoryIdentity(root, invalid);
    const session = windowsArtifactCopySecurity.begin({ stagingRoot: rootIdentity, invalid });
    const fd = secureNativeFiles.createOwnerOnlyRegularFile(rootIdentity.path, BigInt(rootIdentity.dev), BigInt(rootIdentity.ino), 'artifact.bin');
    writeSync(fd, Buffer.from('artifact'));
    session.finalizeOpenFile(fd, 'REGULAR_0644');
    closeSync(fd);
    const path = join(root, 'artifact.bin');
    execFileSync('icacls', [path, '/grant', '*S-1-1-0:(R)'], { stdio: 'ignore' });

    expect(() => session.finalizeClosedFile(path)).toThrow('regular file identity cannot be established');
    secureNativeFiles.sealWindowsOwnerOnlyPath(path, false);
  });

  it('attests the exact directory denominator and rechecks every directory and file identity plus DACL', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-windows-artifact-security-'));
    roots.push(root);
    secureNativeFiles.sealWindowsOwnerOnlyPath(root, true);
    const session = windowsArtifactCopySecurity.begin({ stagingRoot: directoryIdentity(root, invalid), invalid });
    const nested = session.parentIdentity(['nested']);
    finalizeFile(session, nested, 'artifact.bin', 'artifact');

    session.attestTree({ directories: ['nested'], files: ['nested/artifact.bin'] });
    session.attestTree({ directories: ['NESTED'], files: ['NESTED/ARTIFACT.BIN'] });

    mkdirSync(join(root, 'unexpected'));
    secureNativeFiles.sealWindowsOwnerOnlyPath(join(root, 'unexpected'), true);
    expect(() => session.attestTree({ directories: ['nested'], files: ['nested/artifact.bin'] })).toThrow(
      'artifact directory denominator changed during materialization',
    );
  });

  it('keeps the same root, ancestor and file identity cache across the staging publication rename', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'sapilume-windows-artifact-security-'));
    roots.push(workspace);
    const staging = join(workspace, 'staging');
    mkdirSync(staging);
    secureNativeFiles.sealWindowsOwnerOnlyPath(staging, true);
    const session = windowsArtifactCopySecurity.begin({ stagingRoot: directoryIdentity(staging, invalid), invalid });
    const nested = session.parentIdentity(['nested']);
    finalizeFile(session, nested, 'artifact.bin', 'artifact');
    session.attestTree({ directories: ['nested'], files: ['nested/artifact.bin'] });

    const published = join(workspace, 'published');
    renameSync(staging, published);
    session.rebindPublishedRoot(directoryIdentity(published, invalid));
    session.attestTree({ directories: ['nested'], files: ['nested/artifact.bin'] });

    const publishedFile = join(published, 'nested', 'artifact.bin');
    renameSync(publishedFile, join(workspace, 'replaced-artifact.bin'));
    writeFileSync(publishedFile, 'artifact');
    secureNativeFiles.sealWindowsOwnerOnlyPath(publishedFile, false);
    expect(() => session.attestTree({ directories: ['nested'], files: ['nested/artifact.bin'] })).toThrow(
      'artifact file identity changed during materialization',
    );
  });

  it('rejects root, nested-directory and file DACL drift on an existing tree', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-windows-artifact-security-'));
    roots.push(root);
    secureNativeFiles.sealWindowsOwnerOnlyPath(root, true);
    const nested = join(root, 'nested');
    mkdirSync(nested);
    secureNativeFiles.sealWindowsOwnerOnlyPath(nested, true);
    const path = join(nested, 'artifact.bin');
    writeFileSync(path, 'artifact');
    secureNativeFiles.sealWindowsOwnerOnlyPath(path, false);

    const rootSession = windowsArtifactCopySecurity.begin({ stagingRoot: directoryIdentity(root, invalid), invalid });
    rootSession.attestTree({ directories: ['nested'], files: ['nested/artifact.bin'] });
    execFileSync('icacls', [path, '/grant', '*S-1-1-0:(R)'], { stdio: 'ignore' });
    expect(() => rootSession.attestTree({ directories: ['nested'], files: ['nested/artifact.bin'] })).toThrow('regular file identity cannot be established');
    secureNativeFiles.sealWindowsOwnerOnlyPath(path, false);

    execFileSync('icacls', [nested, '/grant', '*S-1-1-0:(R)'], { stdio: 'ignore' });
    expect(() => rootSession.attestTree({ directories: ['nested'], files: ['nested/artifact.bin'] })).toThrow('owner-only directory cannot be verified');
    secureNativeFiles.sealWindowsOwnerOnlyPath(nested, true);

    execFileSync('icacls', [root, '/grant', '*S-1-1-0:(R)'], { stdio: 'ignore' });
    expect(() => rootSession.attestTree({ directories: ['nested'], files: ['nested/artifact.bin'] })).toThrow('owner-only directory cannot be verified');
    secureNativeFiles.sealWindowsOwnerOnlyPath(root, true);
  });
});
