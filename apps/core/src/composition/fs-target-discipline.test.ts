import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createManagedDestination,
  cleanupPortableScratchLeaf,
  createPortableScratchLeaf,
  createOwnerOnlyRegularFileWriter,
  directoryIdentity,
  enforceOwnerOnlyUmask,
  listPortableScratchLeafNames,
  portableTargetBinding,
  publishRegularFileNoFollow,
  readOwnerOnlyRegularFileChunks,
  reopenPortableTarget,
  unlinkRegularFileNoFollow,
  verifyPortableScratchFiles,
} from './fs-target-discipline.js';

const roots: string[] = [];

function root(): string {
  const value = mkdtempSync(join(tmpdir(), 'sapilume-fs-discipline-'));
  roots.push(value);
  return value;
}

const invalid = (detail: string): Error => new Error(`invalid: ${detail}`);

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('SAPILUME_OWNER_ONLY_V1 filesystem discipline', () => {
  it('converges the process umask to 077 before any portable operation can create plaintext', () => {
    const previousUmask = process.umask(0o022);
    try {
      enforceOwnerOnlyUmask();
      expect(process.umask()).toBe(0o077);
    } finally {
      process.umask(previousUmask);
    }
  });

  it('creates a unique owner-only portable scratch leaf beneath the canonical data directory', () => {
    const dataDir = root();
    const leaf = createPortableScratchLeaf(dataDir, randomUUID(), invalid);

    expect(leaf.path).toMatch(/\.sapilume-portable-scratch\/[0-9a-f-]{36}$/u);
    expect(leaf.identity.path).toBe(leaf.path);
    expect(() => createPortableScratchLeaf(dataDir, leaf.token, invalid)).toThrow('already exists');
  });

  it('rejects a symlinked scratch component before creating a plaintext leaf', () => {
    const dataDir = root();
    const foreign = root();
    symlinkSync(foreign, join(dataDir, '.sapilume-portable-scratch'));

    expect(() => createPortableScratchLeaf(dataDir, randomUUID(), invalid)).toThrow('invalid:');
  });

  it('bounds scratch-root enumeration before an untrusted entry set reaches TypeScript', () => {
    const dataDir = root();
    createPortableScratchLeaf(dataDir, randomUUID(), invalid);
    createPortableScratchLeaf(dataDir, randomUUID(), invalid);

    expect(() => listPortableScratchLeafNames(dataDir, 1, invalid)).toThrow('invalid:');
  });

  it('validates every scratch sidecar before a plaintext snapshot is consumed or removed', () => {
    const leaf = createPortableScratchLeaf(root(), randomUUID(), invalid);
    const writer = createOwnerOnlyRegularFileWriter({ parent: leaf.identity, leafName: 'snapshot.sqlite', scratch: true, invalid });
    const snapshot = writer.finish();

    expect(verifyPortableScratchFiles({
      leaf,
      ownedLeafNames: ['snapshot.sqlite', 'snapshot.sqlite-wal'],
      requiredLeafNames: ['snapshot.sqlite'],
      invalid,
    }).get('snapshot.sqlite')).toMatchObject(snapshot);
    writeFileSync(join(leaf.path, 'foreign'), 'not an operation artifact');
    expect(() => verifyPortableScratchFiles({
      leaf,
      ownedLeafNames: ['snapshot.sqlite', 'snapshot.sqlite-wal'],
      requiredLeafNames: ['snapshot.sqlite'],
      invalid,
    })).toThrow('unowned entry');
  });

  it('publishes only the exact staged regular file into a verified absent target', async () => {
    const dataDir = root();
    const outputRoot = root();
    const destination = createManagedDestination({
      dataDir,
      requested: join(outputRoot, 'portable.sappa'),
      defaultPath: () => join(outputRoot, 'unused.sappa'),
      invalid,
      requiredExtension: '.sappa',
    });
    const stagingWriter = createOwnerOnlyRegularFileWriter({
      parent: destination.parent,
      leafName: '.portable.staging',
      invalid,
    });
    await stagingWriter.write(Buffer.from('archive bytes'));
    const staged = stagingWriter.finish();

    const published = publishRegularFileNoFollow({
      stagingPath: staged.path,
      stagingIdentity: staged,
      destination,
      invalid,
    });

    expect(published.size).toBe(Buffer.byteLength('archive bytes'));
    expect(published.dev).toBe(staged.dev);
    expect(published.ino).toBe(staged.ino);
    expect(directoryIdentity(outputRoot, invalid).path).toBe(destination.parent.path);
    expect(() => publishRegularFileNoFollow({ stagingPath: staged.path, stagingIdentity: staged, destination, invalid })).toThrow('invalid:');
  });

  it('refuses an externally writable publication directory before it can reserve a target leaf', () => {
    if (process.platform === 'win32') return;
    const dataDir = root();
    const outputRoot = root();
    chmodSync(outputRoot, 0o777);

    expect(() => createManagedDestination({
      dataDir,
      requested: join(outputRoot, 'portable.sappa'),
      defaultPath: () => join(outputRoot, 'unused.sappa'),
      invalid,
      requiredExtension: '.sappa',
    })).toThrow('publication directory is not safe');
  });

  it('rejects every non-canonical portable target leaf before native target probing', () => {
    const dataDir = root();
    const outputRoot = root();
    for (const leafName of ['CON.sappa', 'portable:alternate.sappa', 'portable.sappa.', 'portable.sappa ']) {
      expect(() => createManagedDestination({
        dataDir,
        requested: join(outputRoot, leafName),
        defaultPath: () => join(outputRoot, 'unused.sappa'),
        invalid,
        requiredExtension: '.sappa',
      })).toThrow('invalid:');
    }
  });

  it('refuses cleanup when a staged regular file changed after its identity was captured', async () => {
    const parent = directoryIdentity(root(), invalid);
    const writer = createOwnerOnlyRegularFileWriter({ parent, leafName: '.portable.staging', invalid });
    await writer.write(Buffer.from('archive bytes'));
    const staged = writer.finish();
    writeFileSync(staged.path, 'changed bytes', { encoding: 'utf8', flag: 'w' });

    expect(() => unlinkRegularFileNoFollow(staged.path, staged, invalid)).toThrow('invalid:');
  });

  it('owns bounded staging writes and an identity-pinned reopen through the same filesystem owner', async () => {
    const parent = directoryIdentity(root(), invalid);
    const writer = createOwnerOnlyRegularFileWriter({ parent, leafName: '.portable.staging', invalid });

    await writer.write(Buffer.from('portable '));
    await writer.write(Buffer.from('archive'));
    const identity = writer.finish();

    const chunks: Buffer[] = [];
    for await (const chunk of readOwnerOnlyRegularFileChunks({ expected: identity, invalid, chunkBytes: 3 })) chunks.push(chunk);
    expect(Buffer.concat(chunks)).toEqual(Buffer.from('portable archive'));
    expect(() => createOwnerOnlyRegularFileWriter({ parent, leafName: '.portable.staging', invalid })).toThrow('already exists');
  });

  it('discards an unfinished owner-only file through the same pinned owner', async () => {
    const parent = directoryIdentity(root(), invalid);
    const writer = createOwnerOnlyRegularFileWriter({ parent, leafName: '.portable-abort', invalid });

    await writer.write(Buffer.from('incomplete'));
    writer.discard();

    expect(existsSync(join(parent.path, '.portable-abort'))).toBe(false);
  });

  it('persists a non-existent portable target as one identity-checked filesystem binding', () => {
    const dataDir = root();
    const outputRoot = root();
    const destination = createManagedDestination({
      dataDir,
      requested: join(outputRoot, 'portable.sappa'),
      defaultPath: () => join(outputRoot, 'unused.sappa'),
      invalid,
      requiredExtension: '.sappa',
    });
    const binding = portableTargetBinding(destination, invalid);
    const reopened = reopenPortableTarget({ binding, invalid });

    expect(reopened).toMatchObject({ path: destination.path, parent: destination.parent, managed: false });
    expect(() => reopenPortableTarget({
      binding: { ...binding, pathToken: `${binding.pathToken}x` },
      invalid,
    })).toThrow('invalid:');
  });

  it('seals the portable root, leaf and every owned sidecar despite a 0755 data directory and umask 022', async () => {
    const dataDir = root();
    chmodSync(dataDir, 0o755);
    const previousUmask = process.umask(0o022);
    try {
      const leaf = createPortableScratchLeaf(dataDir, randomUUID(), invalid);
      const snapshot = createOwnerOnlyRegularFileWriter({
        parent: leaf.identity,
        leafName: 'snapshot.sqlite',
        scratch: true,
        invalid,
      });
      const sidecar = createOwnerOnlyRegularFileWriter({
        parent: leaf.identity,
        leafName: 'snapshot.sqlite-wal',
        scratch: true,
        invalid,
      });
      await snapshot.write(Buffer.from('snapshot'));
      snapshot.finish();
      sidecar.finish();

      expect(statSync(leaf.root.path).mode & 0o777).toBe(0o700);
      expect(statSync(leaf.path).mode & 0o777).toBe(0o700);
      expect(statSync(join(leaf.path, 'snapshot.sqlite')).mode & 0o777).toBe(0o600);
      expect(statSync(join(leaf.path, 'snapshot.sqlite-wal')).mode & 0o777).toBe(0o600);

      cleanupPortableScratchLeaf({
        leaf,
        ownedLeafNames: ['snapshot.sqlite', 'snapshot.sqlite-wal'],
        invalid,
      });
      expect(existsSync(leaf.path)).toBe(false);
    } finally {
      process.umask(previousUmask);
    }
  });
});
