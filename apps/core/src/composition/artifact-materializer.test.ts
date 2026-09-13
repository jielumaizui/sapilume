import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterEach, describe, expect, it } from 'vitest';
import { windowsResourceCleanupPolicy } from '../support/resource-cleanup.js';
import {
  type ArtifactCopySecurity,
  baselineArtifactCopySecurity,
  materializeArtifactRoot,
  removeAuthorizedArtifactTree,
  removeOwnedArtifactTree,
} from './artifact-materializer.js';
import { directoryIdentity } from './fs-target-discipline.js';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});
const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
const sealWindowsOwnerOnlyFixturePath = (path: string, directory: boolean): void => {
  if (process.platform === 'win32') secureNativeFiles.sealWindowsOwnerOnlyPath(path, directory);
};

describe('artifact root materializer', () => {
  it('verifies source bytes, rebuilds the exhaustive inventory and publishes once', () => {
    const source = mkdtempSync(join(tmpdir(), 'sapilume-artifact-source-'));
    const installation = mkdtempSync(join(tmpdir(), 'sapilume-artifact-installation-'));
    roots.push(source, installation);
    mkdirSync(join(source, 'core'), { mode: 0o700 });
    writeFileSync(join(source, 'core', 'main.mjs'), 'entry', { mode: 0o600 });
    writeFileSync(join(source, 'node'), 'runtime', { mode: 0o700 });
    chmodSync(join(source, 'node'), 0o700);
    const parentRoot = join(installation, 'generations', 'executable');
    const files = [
      {
        sourcePath: join(source, 'core', 'main.mjs'),
        path: 'core/main.mjs',
        bytes: 5,
        sha256: digest('entry'),
        modeClass: 'REGULAR_0644' as const,
      },
      {
        sourcePath: join(source, 'node'),
        path: 'node',
        bytes: 7,
        sha256: digest('runtime'),
        modeClass: 'EXECUTABLE_0755' as const,
      },
    ];
    const materialized = materializeArtifactRoot({
      parentRoot,
      destinationLeaf: 'generation',
      files,
      inventorySchema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
      inventoryFields: {
        buildIdentity: 'build',
        platform: 'darwin',
        arch: 'arm64',
        entrypointRelative: 'core/main.mjs',
        uiRootRelative: 'ui',
      },
      copySecurity: baselineArtifactCopySecurity,
      platform: 'darwin',
    });

    expect(materialized.root).toBe(join(parentRoot, 'generation'));
    expect(materialized.files).toEqual(files.map(({ sourcePath: _sourcePath, ...file }) => file));
    expect(materialized.inventoryDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(createHash('sha256').update(materialized.inventoryBytes).digest('hex')).toBe(materialized.inventoryDigest);
    expect(JSON.parse(Buffer.from(materialized.inventoryBytes).toString('utf8'))).toEqual({
      schema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
      buildIdentity: 'build',
      platform: 'darwin',
      arch: 'arm64',
      entrypointRelative: 'core/main.mjs',
      uiRootRelative: 'ui',
      files: materialized.files,
    });
    expect(readFileSync(join(materialized.root, 'node'), 'utf8')).toBe('runtime');
    expect(() =>
      materializeArtifactRoot({
        parentRoot,
        destinationLeaf: 'generation',
        files,
        inventorySchema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
        inventoryFields: {},
        copySecurity: baselineArtifactCopySecurity,
        platform: 'darwin',
      }),
    ).toThrow('destination already exists');
  });

  it('rejects source drift before publishing a generation', () => {
    const source = mkdtempSync(join(tmpdir(), 'sapilume-artifact-source-'));
    const installation = mkdtempSync(join(tmpdir(), 'sapilume-artifact-installation-'));
    roots.push(source, installation);
    const sourcePath = join(source, 'main.mjs');
    writeFileSync(sourcePath, 'changed', { mode: 0o600 });

    const parentRoot = join(installation, 'generations');
    expect(() =>
      materializeArtifactRoot({
        parentRoot,
        destinationLeaf: 'generation',
        files: [{ sourcePath, path: 'main.mjs', bytes: 7, sha256: digest('expected'), modeClass: 'REGULAR_0644' }],
        inventorySchema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
        inventoryFields: {},
        copySecurity: baselineArtifactCopySecurity,
        platform: 'darwin',
      }),
    ).toThrow('source digest differs');
    expect(readdirSync(parentRoot)).toEqual([]);
  });

  it('copies an authenticated byte range without treating its package container as the file', () => {
    const source = mkdtempSync(join(tmpdir(), 'sapilume-artifact-source-'));
    const installation = mkdtempSync(join(tmpdir(), 'sapilume-artifact-installation-'));
    roots.push(source, installation);
    const sourcePath = join(source, 'candidate.sapkg');
    writeFileSync(sourcePath, 'prefix-entry-suffix', { mode: 0o600 });

    const materialized = materializeArtifactRoot({
      parentRoot: join(installation, 'generations'),
      destinationLeaf: 'generation',
      files: [
        {
          sourcePath,
          sourceOffset: 7,
          sourceContainerBytes: 19,
          path: 'main.mjs',
          bytes: 5,
          sha256: digest('entry'),
          modeClass: 'EXECUTABLE_0755',
        },
      ],
      inventorySchema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
      inventoryFields: {},
      copySecurity: baselineArtifactCopySecurity,
      platform: 'darwin',
    });

    expect(readFileSync(join(materialized.root, 'main.mjs'), 'utf8')).toBe('entry');
    expect(materialized.files).toEqual([{ path: 'main.mjs', bytes: 5, sha256: digest('entry'), modeClass: 'EXECUTABLE_0755' }]);
  });

  it.runIf(process.platform !== 'win32')('preserves the baseline owner-only mode for regular and executable files', () => {
    const source = mkdtempSync(join(tmpdir(), 'sapilume-artifact-source-'));
    const installation = mkdtempSync(join(tmpdir(), 'sapilume-artifact-installation-'));
    roots.push(source, installation);
    const regular = join(source, 'regular');
    const executable = join(source, 'executable');
    writeFileSync(regular, 'regular');
    writeFileSync(executable, 'executable');

    const materialized = materializeArtifactRoot({
      parentRoot: join(installation, 'generations'),
      destinationLeaf: 'generation',
      files: [
        { sourcePath: regular, path: 'regular', bytes: 7, sha256: digest('regular'), modeClass: 'REGULAR_0644' },
        { sourcePath: executable, path: 'executable', bytes: 10, sha256: digest('executable'), modeClass: 'EXECUTABLE_0755' },
      ],
      inventorySchema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
      inventoryFields: {},
      copySecurity: baselineArtifactCopySecurity,
      platform: 'darwin',
    });

    expect(statSync(join(materialized.root, 'regular')).mode & 0o777).toBe(0o600);
    expect(statSync(join(materialized.root, 'executable')).mode & 0o777).toBe(0o700);
  });

  it('fails closed and cleans staging when the injected closed-file finalizer rejects a copy', () => {
    const source = mkdtempSync(join(tmpdir(), 'sapilume-artifact-source-'));
    const installation = mkdtempSync(join(tmpdir(), 'sapilume-artifact-installation-'));
    roots.push(source, installation);
    const sourcePath = join(source, 'main.mjs');
    writeFileSync(sourcePath, 'entry', { mode: 0o600 });
    let finalizedPath: string | null = null;
    const rejectingSecurity: ArtifactCopySecurity = {
      ...baselineArtifactCopySecurity,
      begin(input) {
        const baseline = baselineArtifactCopySecurity.begin(input);
        return {
          ...baseline,
          finalizeClosedFile(path) {
            finalizedPath = path;
            expect(readFileSync(path, 'utf8')).toBe('entry');
            throw new Error('closed-file finalization failed');
          },
        };
      },
    };
    const parentRoot = join(installation, 'generations');

    expect(() =>
      materializeArtifactRoot({
        parentRoot,
        destinationLeaf: 'generation',
        files: [{ sourcePath, path: 'main.mjs', bytes: 5, sha256: digest('entry'), modeClass: 'REGULAR_0644' }],
        inventorySchema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
        inventoryFields: {},
        copySecurity: rejectingSecurity,
        platform: 'darwin',
      }),
    ).toThrow('closed-file finalization failed');
    expect(finalizedPath).not.toBeNull();
    expect(readdirSync(parentRoot)).toEqual([]);
  });

  it('begins one copy-security session before materializing an explicit empty-directory denominator', () => {
    const installation = mkdtempSync(join(tmpdir(), 'sapilume-artifact-installation-'));
    roots.push(installation);
    let session: ReturnType<ArtifactCopySecurity['begin']> | null = null;
    const security: ArtifactCopySecurity = {
      ...baselineArtifactCopySecurity,
      begin(input) {
        session = baselineArtifactCopySecurity.begin(input);
        return session;
      },
    };

    const materialized = materializeArtifactRoot({
      parentRoot: join(installation, 'generations'),
      destinationLeaf: 'empty-generation',
      files: [],
      inventorySchema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
      inventoryFields: {},
      copySecurity: security,
      platform: 'darwin',
      allowEmpty: true,
      directories: ['empty-owner'],
    });

    expect(session).not.toBeNull();
    const firstChunk = session!.copyChunk();
    expect(session!.copyChunk()).not.toBe(firstChunk);
    expect(firstChunk).toHaveLength(1024 * 1024);
    expect(readdirSync(materialized.root)).toEqual(['empty-owner']);
  });

  it('rejects duplicate and file-colliding explicit directory denominators before staging exists', () => {
    const source = mkdtempSync(join(tmpdir(), 'sapilume-artifact-source-'));
    const installation = mkdtempSync(join(tmpdir(), 'sapilume-artifact-installation-'));
    roots.push(source, installation);
    const sourcePath = join(source, 'entry');
    writeFileSync(sourcePath, 'entry');
    const common = {
      parentRoot: join(installation, 'generations'),
      destinationLeaf: 'generation',
      files: [{ sourcePath, path: 'nested/entry', bytes: 5, sha256: digest('entry'), modeClass: 'REGULAR_0644' as const }],
      inventorySchema: 'SAPILUME_EXECUTABLE_GENERATION_V1' as const,
      inventoryFields: {},
      copySecurity: baselineArtifactCopySecurity,
      platform: 'darwin' as const,
    };

    expect(() => materializeArtifactRoot({ ...common, directories: ['empty', 'EMPTY'] })).toThrow('directory denominator contains a duplicate');
    expect(() => materializeArtifactRoot({ ...common, directories: ['nested/entry/child'] })).toThrow('file and directory denominators collide');
    expect(() => readdirSync(common.parentRoot)).toThrow();
  });

  it('allows an explicit owner directory to coincide with a file-derived parent', () => {
    const source = mkdtempSync(join(tmpdir(), 'sapilume-artifact-source-'));
    const installation = mkdtempSync(join(tmpdir(), 'sapilume-artifact-installation-'));
    roots.push(source, installation);
    const sourcePath = join(source, 'entry');
    writeFileSync(sourcePath, 'entry');

    const result = materializeArtifactRoot({
      parentRoot: join(installation, 'generations'),
      destinationLeaf: 'generation',
      files: [{ sourcePath, path: 'owner/entry', bytes: 5, sha256: digest('entry'), modeClass: 'REGULAR_0644' }],
      inventorySchema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
      inventoryFields: {},
      copySecurity: baselineArtifactCopySecurity,
      platform: 'darwin',
      directories: ['owner'],
    });

    expect(readFileSync(join(result.root, 'owner', 'entry'), 'utf8')).toBe('entry');
  });

  it('keeps the Windows production failure first when identity-pinned staging cleanup also fails', () => {
    const source = mkdtempSync(join(tmpdir(), 'sapilume-artifact-source-'));
    const installation = mkdtempSync(join(tmpdir(), 'sapilume-artifact-installation-'));
    roots.push(source, installation);
    const sourcePath = join(source, 'main.mjs');
    writeFileSync(sourcePath, 'entry', { mode: 0o600 });
    const primary = new Error('closed-file finalization failed');
    const rejectingSecurity: ArtifactCopySecurity = {
      ...baselineArtifactCopySecurity,
      cleanup: windowsResourceCleanupPolicy,
      cleanupPublishedFailure: true,
      begin(input) {
        const baseline = baselineArtifactCopySecurity.begin(input);
        return {
          ...baseline,
          finalizeClosedFile(path) {
            const stagingRoot = dirname(path);
            renameSync(stagingRoot, `${stagingRoot}.displaced`);
            mkdirSync(stagingRoot, { mode: 0o700 });
            throw primary;
          },
        };
      },
    };

    let thrown: unknown;
    try {
      materializeArtifactRoot({
        parentRoot: join(installation, 'generations'),
        destinationLeaf: 'generation',
        files: [{ sourcePath, path: 'main.mjs', bytes: 5, sha256: digest('entry'), modeClass: 'REGULAR_0644' }],
        inventorySchema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
        inventoryFields: {},
        copySecurity: rejectingSecurity,
        platform: 'win32',
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors[0]).toBe(primary);
    expect((thrown as AggregateError).errors[1]).toBeInstanceOf(Error);
  });

  it('attempts every identity-pinned child cleanup before reporting the compound failure', () => {
    const installation = mkdtempSync(join(tmpdir(), 'sapilume-artifact-installation-'));
    roots.push(installation);
    secureNativeFiles.ensureOwnerOnlyDirectory(installation);
    const parent = directoryIdentity(installation, (detail) => new Error(detail));
    const created = secureNativeFiles.createOwnerOnlyDirectory(parent.path, BigInt(parent.dev), BigInt(parent.ino), 'staging');
    const staging = { path: created.path, dev: created.dev, ino: created.ino };
    for (const leaf of ['first.bin', 'second.bin']) {
      const fd = secureNativeFiles.createOwnerOnlyRegularFile(staging.path, BigInt(staging.dev), BigInt(staging.ino), leaf);
      try {
        writeSync(fd, Buffer.from(leaf));
      } finally {
        closeSync(fd);
      }
    }
    linkSync(join(staging.path, 'first.bin'), join(staging.path, 'first-link.bin'));

    expect(() => removeOwnedArtifactTree(staging, parent, windowsResourceCleanupPolicy)).toThrow('artifact tree cleanup failed');
    expect(readdirSync(staging.path).sort()).toEqual(['first-link.bin', 'first.bin']);
  });

  it.each(['before-checkpoint', 'after-checkpoint'] as const)(
    'resumes an authorized nested deletion after a crash %s and rejects a completed-path replacement',
    (crashPoint) => {
      const installation = mkdtempSync(join(tmpdir(), 'sapilume-authorized-delete-'));
      roots.push(installation);
      secureNativeFiles.ensureOwnerOnlyDirectory(installation);
      const parent = directoryIdentity(installation, (detail) => new Error(detail));
      const created = secureNativeFiles.createOwnerOnlyDirectory(parent.path, BigInt(parent.dev), BigInt(parent.ino), 'owned');
      const root = { path: created.path, dev: created.dev, ino: created.ino };
      mkdirSync(join(root.path, 'nested'), { mode: 0o700 });
      writeFileSync(join(root.path, 'a.bin'), 'alpha', { mode: 0o600 });
      writeFileSync(join(root.path, 'nested', 'b.bin'), 'beta', { mode: 0o600 });
      sealWindowsOwnerOnlyFixturePath(join(root.path, 'nested'), true);
      sealWindowsOwnerOnlyFixturePath(join(root.path, 'a.bin'), false);
      sealWindowsOwnerOnlyFixturePath(join(root.path, 'nested', 'b.bin'), false);
      const files = [
        { path: 'a.bin', bytes: 5, sha256: digest('alpha'), modeClass: 'REGULAR_0644' as const },
        { path: 'nested/b.bin', bytes: 4, sha256: digest('beta'), modeClass: 'REGULAR_0644' as const },
      ];
      let nextOrdinal = 0;
      expect(() =>
        removeAuthorizedArtifactTree(root, parent, files, {
          nextOrdinal,
          checkpoint: (next) => {
            if (crashPoint === 'after-checkpoint') nextOrdinal = next;
            throw new Error('simulated crash');
          },
        }),
      ).toThrow('simulated crash');
      expect(nextOrdinal).toBe(crashPoint === 'after-checkpoint' ? 1 : 0);
      expect(() => readFileSync(join(root.path, 'a.bin'))).toThrow();

      writeFileSync(join(root.path, 'a.bin'), 'foreign', { mode: 0o600 });
      sealWindowsOwnerOnlyFixturePath(join(root.path, 'a.bin'), false);
      expect(() =>
        removeAuthorizedArtifactTree(root, parent, files, {
          nextOrdinal: 1,
          checkpoint: () => undefined,
        }),
      ).toThrow('unowned or completed file');
      rmSync(join(root.path, 'a.bin'));

      removeAuthorizedArtifactTree(root, parent, files, {
        nextOrdinal,
        checkpoint: (next) => {
          nextOrdinal = next;
        },
      });
      expect(nextOrdinal).toBe(files.length);
      expect(() => statSync(root.path)).toThrow();
    },
  );

  it('does not advance the deletion receipt when the authorized file fails closed before unlink', () => {
    const installation = mkdtempSync(join(tmpdir(), 'sapilume-authorized-delete-before-'));
    roots.push(installation);
    secureNativeFiles.ensureOwnerOnlyDirectory(installation);
    const parent = directoryIdentity(installation, (detail) => new Error(detail));
    const created = secureNativeFiles.createOwnerOnlyDirectory(parent.path, BigInt(parent.dev), BigInt(parent.ino), 'owned');
    const root = { path: created.path, dev: created.dev, ino: created.ino };
    writeFileSync(join(root.path, 'a.bin'), 'changed', { mode: 0o600 });
    sealWindowsOwnerOnlyFixturePath(join(root.path, 'a.bin'), false);
    const files = [{ path: 'a.bin', bytes: 5, sha256: digest('alpha'), modeClass: 'REGULAR_0644' as const }];
    let nextOrdinal = 0;
    expect(() =>
      removeAuthorizedArtifactTree(root, parent, files, {
        nextOrdinal,
        checkpoint: (next) => {
          nextOrdinal = next;
        },
      }),
    ).toThrow('changed before cleanup');
    expect(nextOrdinal).toBe(0);
    writeFileSync(join(root.path, 'a.bin'), 'alpha', { mode: 0o600 });
    sealWindowsOwnerOnlyFixturePath(join(root.path, 'a.bin'), false);
    removeAuthorizedArtifactTree(root, parent, files, {
      nextOrdinal,
      checkpoint: (next) => {
        nextOrdinal = next;
      },
    });
    expect(nextOrdinal).toBe(1);
  });

  it('cleans staging when pre-publication attestation fails', () => {
    const source = mkdtempSync(join(tmpdir(), 'sapilume-artifact-source-'));
    const installation = mkdtempSync(join(tmpdir(), 'sapilume-artifact-installation-'));
    roots.push(source, installation);
    const sourcePath = join(source, 'main.mjs');
    writeFileSync(sourcePath, 'entry', { mode: 0o600 });
    const parentRoot = join(installation, 'generations');
    expect(() =>
      materializeArtifactRoot({
        parentRoot,
        destinationLeaf: 'generation',
        files: [{ sourcePath, path: 'main.mjs', bytes: 5, sha256: digest('entry'), modeClass: 'REGULAR_0644' }],
        inventorySchema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
        inventoryFields: {},
        copySecurity: baselineArtifactCopySecurity,
        platform: 'darwin',
        validateStaging: () => {
          throw new Error('attestation failed');
        },
      }),
    ).toThrow('attestation failed');
    expect(readdirSync(parentRoot)).toEqual([]);
  });
});
