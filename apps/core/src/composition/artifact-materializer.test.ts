import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { materializeArtifactRoot } from './artifact-materializer.js';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});
const digest = (value: string): string => createHash('sha256').update(value).digest('hex');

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
      platform: 'darwin',
    });

    expect(materialized.root).toBe(join(parentRoot, 'generation'));
    expect(materialized.files).toEqual(files.map(({ sourcePath: _sourcePath, ...file }) => file));
    expect(materialized.inventoryDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(readFileSync(join(materialized.root, 'node'), 'utf8')).toBe('runtime');
    expect(() =>
      materializeArtifactRoot({
        parentRoot,
        destinationLeaf: 'generation',
        files,
        inventorySchema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
        inventoryFields: {},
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
      platform: 'darwin',
    });

    expect(readFileSync(join(materialized.root, 'main.mjs'), 'utf8')).toBe('entry');
    expect(materialized.files).toEqual([{ path: 'main.mjs', bytes: 5, sha256: digest('entry'), modeClass: 'EXECUTABLE_0755' }]);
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
        platform: 'darwin',
        validateStaging: () => {
          throw new Error('attestation failed');
        },
      }),
    ).toThrow('attestation failed');
    expect(readdirSync(parentRoot)).toEqual([]);
  });
});
