import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupAndRethrow, runAllCleanups } from '../support/resource-cleanup.js';
import { walkArtifactFilesV1 } from './artifact-tree.js';
import { createExportDestination } from './export-target.js';
import {
  createManagedDestination,
  createOwnerOnlyRegularFileWriter,
  directoryIdentity,
  enforceOwnerOnlyUmask,
  parseArtifactPathV1,
  portableTargetBinding,
  publishOwnerOnlyDirectory,
  publishRegularFileNoFollow,
  readOwnerOnlyRegularFileChunks,
  reopenPortableTarget,
  rootIdentityV1,
  unlinkPublishedStagingRegularFileNoFollow,
  unlinkRegularFileNoFollow,
  validateArtifactPathSetV1,
  verifyRootIdentityV1,
} from './fs-target-discipline.js';
import {
  cleanupPortableScratchLeaf,
  createPortableScratchLeaf,
  listPortableScratchLeafNames,
  verifyPortableScratchFiles,
} from './portable-scratch-discipline.js';

const roots: string[] = [];

function root(): string {
  const value = mkdtempSync(join(tmpdir(), 'sapilume-fs-discipline-'));
  roots.push(value);
  return value;
}

const invalid = (detail: string): Error => new Error(`invalid: ${detail}`);
const hostPlatform = process.platform === 'win32' ? ('win32' as const) : ('darwin' as const);

describe.runIf(process.platform === 'win32')('Windows destination directory ancestry', () => {
  it('applies the same containment rule to the human-readable export target owner', () => {
    const base = root();
    const dataDir = join(base, 'Data');
    const outside = join(base, 'Data-other');
    mkdirSync(dataDir);
    mkdirSync(outside);
    expect(() => createExportDestination(dataDir, join(dataDir.toUpperCase(), 'export'))).toThrow('custom destination must be outside');
    expect(createExportDestination(dataDir, join(outside, 'export')).path).toBe(join(outside, 'export'));
  });
  it('rejects the same directory and descendants through differently cased paths, but accepts prefix siblings', () => {
    const base = root();
    const dataDir = join(base, 'Data');
    const child = join(dataDir, 'Child');
    const sibling = join(base, 'Data-other');
    mkdirSync(child, { recursive: true });
    mkdirSync(sibling);
    for (const requested of [
      join(dataDir, 'export.scj1'),
      join(child, 'export.scj1'),
      join(dataDir.toUpperCase(), 'export.scj1'),
      join(child.toUpperCase(), 'export.scj1'),
      `${child.replaceAll('\\', '/')}/export.scj1`,
    ]) {
      expect(() =>
        createManagedDestination({
          dataDir,
          requested,
          defaultPath: () => {
            throw new Error('custom target must not use a default');
          },
          invalid,
        }),
      ).toThrow('custom destination must be outside');
    }
    expect(
      createManagedDestination({
        dataDir,
        requested: join(sibling, 'export.scj1'),
        defaultPath: () => {
          throw new Error('custom target must not use a default');
        },
        invalid,
      }).path,
    ).toBe(join(sibling, 'export.scj1'));
  });

  it('rejects stale directory identities instead of returning an outside result', () => {
    const base = root();
    const dataDir = join(base, 'Data');
    const outside = join(base, 'Outside');
    mkdirSync(dataDir);
    mkdirSync(outside);
    const data = directoryIdentity(dataDir, invalid);
    const destination = directoryIdentity(outside, invalid);
    expect(
      secureNativeFiles.windowsDirectoryIsWithin(outside, BigInt(destination.dev), BigInt(destination.ino), dataDir, BigInt(data.dev), BigInt(data.ino)),
    ).toBe(false);
    expect(() =>
      secureNativeFiles.windowsDirectoryIsWithin(outside, BigInt(destination.dev), BigInt(destination.ino) + 1n, dataDir, BigInt(data.dev), BigInt(data.ino)),
    ).toThrow();
    expect(() =>
      secureNativeFiles.windowsDirectoryIsWithin(outside, BigInt(destination.dev), BigInt(destination.ino), dataDir, BigInt(data.dev), BigInt(data.ino) + 1n),
    ).toThrow();
  });

  it('recognizes the volume root as an ancestor without a textual prefix assumption', () => {
    const directory = root();
    const volumeRoot = parse(directory).root;
    const volume = directoryIdentity(volumeRoot, invalid);
    const child = directoryIdentity(directory, invalid);
    expect(
      secureNativeFiles.windowsDirectoryIsWithin(directory, BigInt(child.dev), BigInt(child.ino), volumeRoot, BigInt(volume.dev), BigInt(volume.ino)),
    ).toBe(true);
    expect(
      secureNativeFiles.windowsDirectoryIsWithin(volumeRoot, BigInt(volume.dev), BigInt(volume.ino), directory, BigInt(child.dev), BigInt(child.ino)),
    ).toBe(false);
    expect(
      secureNativeFiles.windowsDirectoryIsWithin(volumeRoot, BigInt(volume.dev), BigInt(volume.ino), volumeRoot, BigInt(volume.dev), BigInt(volume.ino)),
    ).toBe(true);
  });

  it('releases ancestry handles so an isolated ancestor can be renamed after success or rejection', () => {
    const base = root();
    const tree = join(base, 'Tree');
    const leaf = join(tree, 'Nested', 'Leaf');
    const other = join(base, 'Other');
    mkdirSync(leaf, { recursive: true });
    mkdirSync(other);
    const parent = directoryIdentity(other, invalid);
    const child = directoryIdentity(leaf, invalid);
    for (const stale of [false, true]) {
      const inspect = () =>
        secureNativeFiles.windowsDirectoryIsWithin(
          leaf,
          BigInt(child.dev),
          BigInt(child.ino),
          other,
          BigInt(parent.dev),
          BigInt(parent.ino) + (stale ? 1n : 0n),
        );
      if (stale) expect(inspect).toThrow();
      else expect(inspect()).toBe(false);
      const moved = join(base, 'Moved');
      renameSync(tree, moved);
      renameSync(moved, tree);
    }
  });

  it('keeps an unsupported extended input path fail-closed without changing the native path protocol', () => {
    const directory = root();
    const identity = directoryIdentity(directory, invalid);
    expect(() =>
      secureNativeFiles.windowsDirectoryIsWithin(
        `\\\\?\\${directory}`,
        BigInt(identity.dev),
        BigInt(identity.ino),
        directory,
        BigInt(identity.dev),
        BigInt(identity.ino),
      ),
    ).toThrow();
  });
});

afterEach(() => {
  runAllCleanups(
    'filesystem discipline root cleanup failed',
    roots
      .splice(0)
      .reverse()
      .map((ownedRoot) => () => rmSync(ownedRoot, { recursive: true, force: true })),
  );
});

describe('SAPILUME_OWNER_ONLY_V1 filesystem discipline', () => {
  it('persists and reopens one canonical ROOT_IDENTITY_V1 without storing its path', () => {
    const path = root();
    const identity = rootIdentityV1(path, invalid, hostPlatform);

    expect(identity).toEqual({
      schema: 'ROOT_IDENTITY_V1',
      platform: hostPlatform,
      canonicalPathSha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
      deviceIdDecimal: expect.stringMatching(/^[1-9][0-9]*$/u),
      inodeDecimal: expect.stringMatching(/^[1-9][0-9]*$/u),
    });
    expect(JSON.stringify(identity)).not.toContain(path);
    expect(verifyRootIdentityV1(path, identity, invalid, hostPlatform)).toEqual(identity);
    expect(() => verifyRootIdentityV1(path, { ...identity, inodeDecimal: `0${identity.inodeDecimal}` }, invalid, hostPlatform)).toThrow('fields are invalid');
    expect(() => verifyRootIdentityV1(path, { ...identity, extra: true }, invalid, hostPlatform)).toThrow('keys are not exact');
  });

  it('keeps Darwin root identity valid when the boot-scoped device number changes', () => {
    const path = root();
    const darwin = rootIdentityV1(path, invalid, 'darwin');
    const changedDevice = darwin.deviceIdDecimal === '1' ? '2' : '1';

    expect(verifyRootIdentityV1(path, { ...darwin, deviceIdDecimal: changedDevice }, invalid, 'darwin')).toEqual(darwin);
    expect(() => verifyRootIdentityV1(path, { ...darwin, inodeDecimal: `${BigInt(darwin.inodeDecimal) + 1n}` }, invalid, 'darwin')).toThrow(
      'does not match the canonical directory',
    );

    const windows = rootIdentityV1(path, invalid, 'win32');
    expect(() => verifyRootIdentityV1(path, { ...windows, deviceIdDecimal: changedDevice }, invalid, 'win32')).toThrow(
      'does not match the canonical directory',
    );
  });

  it('owns the cross-platform SAPILUME_ARTIFACT_PATH_V1 grammar and collision key', () => {
    expect(parseArtifactPathV1('core/main.mjs', invalid)).toEqual({
      path: 'core/main.mjs',
      pathComparisonKey: 'core/main.mjs',
      components: ['core', 'main.mjs'],
    });
    for (const path of ['/absolute', 'C:/drive', 'a\\b', 'a//b', '../escape', '.hidden', 'dir/NUL.txt', 'space here']) {
      expect(() => parseArtifactPathV1(path, invalid), path).toThrow('invalid:');
    }
    expect(() => validateArtifactPathSetV1(['Core/main.mjs', 'core/MAIN.mjs'], invalid)).toThrow('collides');
    expect(() => validateArtifactPathSetV1(['core', 'core/main.mjs'], invalid)).toThrow('collides');
  });

  it('walks an exhaustive owner-only artifact inventory without following links', () => {
    const artifactRoot = root();
    mkdirSync(join(artifactRoot, 'core'), { mode: 0o700 });
    writeFileSync(join(artifactRoot, 'core', 'main.mjs'), 'main', { mode: 0o600 });
    writeFileSync(join(artifactRoot, 'node'), 'node', { mode: 0o700 });

    expect(
      walkArtifactFilesV1({
        root: artifactRoot,
        invalid,
        executablePaths: process.platform === 'win32' ? new Set(['node']) : undefined,
      }),
    ).toEqual([
      {
        path: 'core/main.mjs',
        bytes: 4,
        sha256: '0d6e4079e36703ebd37c00722f5891d28b0e2811dc114b129215123adcce3605',
        modeClass: 'REGULAR_0644',
      },
      {
        path: 'node',
        bytes: 4,
        sha256: '545ea538461003efdc8c81c244531b003f6f26cfccf6c0073b3239fdedf49446',
        modeClass: 'EXECUTABLE_0755',
      },
    ]);
    symlinkSync(join(artifactRoot, 'node'), join(artifactRoot, 'linked-node'));
    expect(() => walkArtifactFilesV1({ root: artifactRoot, invalid })).toThrow('link or reparse');
  });

  it('publishes an owner-only directory atomically and never replaces a collision', () => {
    const parent = root();
    const nativeParent = secureNativeFiles.ensureOwnerOnlyDirectory(parent);
    const parentIdentity = directoryIdentity(parent, invalid);
    const stagingPath = join(parent, 'generation.staging');
    secureNativeFiles.createOwnerOnlyDirectory(parent, nativeParent.dev, nativeParent.ino, 'generation.staging');
    const staging = directoryIdentity(stagingPath, invalid);
    const destinationPath = join(parent, 'generation');

    expect(publishOwnerOnlyDirectory({ staging, destinationPath, parent: parentIdentity, invalid }).path).toBe(destinationPath);
    const secondStagingPath = join(parent, 'second.staging');
    secureNativeFiles.createOwnerOnlyDirectory(parent, nativeParent.dev, nativeParent.ino, 'second.staging');
    expect(() =>
      publishOwnerOnlyDirectory({
        staging: directoryIdentity(secondStagingPath, invalid),
        destinationPath,
        parent: parentIdentity,
        invalid,
      }),
    ).toThrow('invalid:');
    expect(existsSync(secondStagingPath)).toBe(true);
  });

  it('converges the process umask to 077 before any portable operation can create plaintext', () => {
    const previousUmask = process.umask(0o022);
    try {
      enforceOwnerOnlyUmask();
      expect(process.umask()).toBe(process.platform === 'win32' ? 0 : 0o077);
    } finally {
      process.umask(previousUmask);
    }
  });

  it('creates a unique owner-only portable scratch leaf beneath the canonical data directory', () => {
    const dataDir = root();
    const leaf = createPortableScratchLeaf(dataDir, randomUUID(), invalid);

    expect(leaf.path).toBe(join(dataDir, '.sapilume-portable-scratch', leaf.token));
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
    const writer = createOwnerOnlyRegularFileWriter({
      parent: leaf.identity,
      leafName: 'snapshot.sqlite',
      scratch: true,
      invalid,
    });
    const snapshot = writer.finish();

    expect(
      verifyPortableScratchFiles({
        leaf,
        ownedLeafNames: ['snapshot.sqlite', 'snapshot.sqlite-wal'],
        requiredLeafNames: ['snapshot.sqlite'],
        invalid,
      }).get('snapshot.sqlite'),
    ).toMatchObject({
      path: snapshot.path,
      dev: snapshot.dev,
      ino: snapshot.ino,
      size: snapshot.size,
      mtimeNs: snapshot.mtimeNs,
      changeNs: snapshot.changeNs,
    });
    writeFileSync(join(leaf.path, 'foreign'), 'not an operation artifact');
    expect(() =>
      verifyPortableScratchFiles({
        leaf,
        ownedLeafNames: ['snapshot.sqlite', 'snapshot.sqlite-wal'],
        requiredLeafNames: ['snapshot.sqlite'],
        invalid,
      }),
    ).toThrow('unowned entry');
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
    try {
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
      unlinkPublishedStagingRegularFileNoFollow(staged.path, published, invalid);
      expect(existsSync(staged.path)).toBe(false);
      expect(existsSync(published.path)).toBe(true);
    } finally {
      stagingWriter.discard();
    }
  });

  it('accepts a user-spelled uppercase portable extension without changing the durable leaf', () => {
    const dataDir = root();
    const outputRoot = root();
    const destination = createManagedDestination({
      dataDir,
      requested: join(outputRoot, 'Portable.SAPPA'),
      defaultPath: () => join(outputRoot, 'unused.sappa'),
      invalid,
      requiredExtension: '.sappa',
    });

    expect(destination.path).toBe(join(outputRoot, 'Portable.SAPPA'));
  });

  it.skipIf(process.platform === 'win32')('refuses an externally writable publication directory before it can reserve a target leaf', () => {
    expect.assertions(1);
    const dataDir = root();
    const outputRoot = root();
    chmodSync(outputRoot, 0o777);

    expect(() =>
      createManagedDestination({
        dataDir,
        requested: join(outputRoot, 'portable.sappa'),
        defaultPath: () => join(outputRoot, 'unused.sappa'),
        invalid,
        requiredExtension: '.sappa',
      }),
    ).toThrow('publication directory is not safe');
  });

  it('rejects every non-canonical portable target leaf before native target probing', () => {
    const dataDir = root();
    const outputRoot = root();
    for (const leafName of ['CON.sappa', 'portable:alternate.sappa', 'portable.sappa.', 'portable.sappa ']) {
      expect(() =>
        createManagedDestination({
          dataDir,
          requested: join(outputRoot, leafName),
          defaultPath: () => join(outputRoot, 'unused.sappa'),
          invalid,
          requiredExtension: '.sappa',
        }),
      ).toThrow('invalid:');
    }
  });

  it('refuses cleanup when a staged regular file changed after its identity was captured', async () => {
    const parent = directoryIdentity(root(), invalid);
    const writer = createOwnerOnlyRegularFileWriter({ parent, leafName: '.portable.staging', invalid });
    try {
      await writer.write(Buffer.from('archive bytes'));
      const staged = writer.finish();
      writeFileSync(staged.path, 'changed bytes', { encoding: 'utf8', flag: 'w' });

      expect(() => unlinkRegularFileNoFollow(staged.path, staged, invalid)).toThrow('invalid:');
    } finally {
      writer.discard();
    }
  });

  it('owns bounded staging writes and an identity-pinned reopen through the same filesystem owner', async () => {
    const parent = directoryIdentity(root(), invalid);
    const writer = createOwnerOnlyRegularFileWriter({ parent, leafName: '.portable.staging', invalid });
    try {
      await writer.write(Buffer.from('portable '));
      await writer.write(Buffer.from('archive'));
      const identity = writer.finish();

      const chunks: Buffer[] = [];
      for await (const chunk of readOwnerOnlyRegularFileChunks({ expected: identity, invalid, chunkBytes: 3 })) chunks.push(chunk);
      expect(Buffer.concat(chunks)).toEqual(Buffer.from('portable archive'));
      expect(() => createOwnerOnlyRegularFileWriter({ parent, leafName: '.portable.staging', invalid })).toThrow('already exists');
    } finally {
      writer.discard();
    }
  });

  it('discards an unfinished owner-only file through the same pinned owner', async () => {
    const parent = directoryIdentity(root(), invalid);
    const writer = createOwnerOnlyRegularFileWriter({ parent, leafName: '.portable-abort', invalid });
    try {
      await writer.write(Buffer.from('incomplete'));
      writer.discard();
      expect(existsSync(join(parent.path, '.portable-abort'))).toBe(false);
    } catch (error) {
      cleanupAndRethrow(error, 'unfinished writer test and cleanup failed', [() => writer.discard()]);
    }
  });

  it('never finishes or discards a replacement of the file created by its held descriptor', async () => {
    const parent = directoryIdentity(root(), invalid);
    const path = join(parent.path, '.portable-replaced');
    const displaced = join(parent.path, '.portable-displaced');
    const writer = createOwnerOnlyRegularFileWriter({ parent, leafName: '.portable-replaced', invalid });
    let discardReached = false;
    try {
      await writer.write(Buffer.from('owned bytes'));
      renameSync(path, displaced);
      writeFileSync(path, 'replacement bytes', { mode: 0o600 });
      if (process.platform === 'win32') secureNativeFiles.sealWindowsOwnerOnlyPath(path, false);
      else chmodSync(path, 0o600);

      expect(() => writer.finish()).toThrow('invalid:');
      expect(() => {
        discardReached = true;
        writer.discard();
      }).toThrow('invalid:');
      expect(readFileSync(path, 'utf8')).toBe('replacement bytes');
      expect(readFileSync(displaced, 'utf8')).toBe('owned bytes');
    } catch (error) {
      if (!discardReached) cleanupAndRethrow(error, 'replaced writer test and cleanup failed', [() => writer.discard()]);
      throw error;
    }
  });

  it('rejects a replaced post-create path before returning a persistable identity', () => {
    const parent = directoryIdentity(root(), invalid);
    const path = join(parent.path, '.portable-created');
    const displaced = join(parent.path, '.portable-created-displaced');
    const writer = createOwnerOnlyRegularFileWriter({ parent, leafName: '.portable-created', invalid });
    let discardReached = false;
    try {
      renameSync(path, displaced);
      writeFileSync(path, 'replacement bytes', { mode: 0o600 });
      if (process.platform === 'win32') secureNativeFiles.sealWindowsOwnerOnlyPath(path, false);
      else chmodSync(path, 0o600);

      expect(() => writer.createdIdentity()).toThrow('invalid:');
      expect(() => {
        discardReached = true;
        writer.discard();
      }).toThrow('invalid:');
      expect(readFileSync(path, 'utf8')).toBe('replacement bytes');
    } catch (error) {
      if (!discardReached) cleanupAndRethrow(error, 'created identity test and cleanup failed', [() => writer.discard()]);
      throw error;
    }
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
    expect(() =>
      reopenPortableTarget({
        binding: { ...binding, pathToken: `${binding.pathToken}x` },
        invalid,
      }),
    ).toThrow('invalid:');
  });

  it('seals the portable root, leaf and every owned sidecar despite a 0755 data directory and umask 022', async () => {
    const dataDir = root();
    chmodSync(dataDir, 0o755);
    const previousUmask = process.umask(0o022);
    let snapshot: ReturnType<typeof createOwnerOnlyRegularFileWriter> | undefined;
    let sidecar: ReturnType<typeof createOwnerOnlyRegularFileWriter> | undefined;
    try {
      const leaf = createPortableScratchLeaf(dataDir, randomUUID(), invalid);
      snapshot = createOwnerOnlyRegularFileWriter({
        parent: leaf.identity,
        leafName: 'snapshot.sqlite',
        scratch: true,
        invalid,
      });
      sidecar = createOwnerOnlyRegularFileWriter({
        parent: leaf.identity,
        leafName: 'snapshot.sqlite-wal',
        scratch: true,
        invalid,
      });
      await snapshot.write(Buffer.from('snapshot'));
      snapshot.finish();
      sidecar.finish();

      if (process.platform === 'win32') {
        secureNativeFiles.assertWindowsOwnerOnlyPath(leaf.root.path, true);
        secureNativeFiles.assertWindowsOwnerOnlyPath(leaf.path, true);
        secureNativeFiles.assertWindowsOwnerOnlyPath(join(leaf.path, 'snapshot.sqlite'), false);
        secureNativeFiles.assertWindowsOwnerOnlyPath(join(leaf.path, 'snapshot.sqlite-wal'), false);
      } else {
        expect(statSync(leaf.root.path).mode & 0o777).toBe(0o700);
        expect(statSync(leaf.path).mode & 0o777).toBe(0o700);
        expect(statSync(join(leaf.path, 'snapshot.sqlite')).mode & 0o777).toBe(0o600);
        expect(statSync(join(leaf.path, 'snapshot.sqlite-wal')).mode & 0o777).toBe(0o600);
      }

      cleanupPortableScratchLeaf({
        leaf,
        ownedLeafNames: ['snapshot.sqlite', 'snapshot.sqlite-wal'],
        invalid,
      });
      expect(existsSync(leaf.path)).toBe(false);
    } finally {
      runAllCleanups('filesystem writer fixture cleanup failed', [
        ...((sidecar === undefined ? [] : [() => sidecar!.discard()]) as Array<() => void>),
        ...((snapshot === undefined ? [] : [() => snapshot!.discard()]) as Array<() => void>),
        () => process.umask(previousUmask),
      ]);
    }
  });
});
