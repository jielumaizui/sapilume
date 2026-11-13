import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DevelopmentExecutableInvalid, developmentExecutableContract, developmentExecutablePaths } from './development-executable-contract.js';

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const files = [
  { path: 'control-center/index.html', bytes: 2, sha256: sha256('ui'), modeClass: 'REGULAR_0644' as const },
  { path: 'core/main.mjs', bytes: 4, sha256: sha256('core'), modeClass: 'EXECUTABLE_0755' as const },
];

describe('development executable contract', () => {
  it('owns the cross-platform executable declarations used by every inventory walk', () => {
    expect([...developmentExecutablePaths('darwin')]).toEqual(['candidate/main.mjs', 'core/main.mjs', 'core/database-checkpoint']);
    const first = developmentExecutablePaths('win32');
    expect([...first]).toEqual(['candidate/main.mjs', 'core/main.mjs']);
    (first as Set<string>).delete('core/main.mjs');
    expect([...developmentExecutablePaths('win32')]).toEqual(['candidate/main.mjs', 'core/main.mjs']);
  });

  it('derives one deterministic length-framed build identity and final inventory digest', () => {
    const first = developmentExecutableContract({ platform: 'darwin', arch: 'arm64', files });
    const second = developmentExecutableContract({ platform: 'darwin', arch: 'arm64', files: [...files].reverse() });
    const withMaterializerMetadata = developmentExecutableContract({
      platform: 'darwin',
      arch: 'arm64',
      files: files.map((file) => ({ ...file, sourcePath: `/authenticated/source/${file.path}` })),
    });
    expect(first.buildIdentity).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(first).toEqual(second);
    expect(first.inventory).toMatchObject({
      schema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
      entrypointRelative: 'core/main.mjs',
      uiRootRelative: 'control-center',
      buildIdentity: first.buildIdentity,
    });
    expect(first.executableInventoryDigest).toBe(sha256(first.inventoryBytes.toString('utf8')));
    expect(withMaterializerMetadata).toEqual(first);
  });

  it('rejects incomplete or colliding authenticated denominators', () => {
    const candidates = [
      [{ ...files[1]!, modeClass: 'REGULAR_0644' as const }, files[0]!],
      [files[1]!, { ...files[0]!, path: 'Control-Center/INDEX.HTML' }],
      [files[1]!, files[0]!, { ...files[0]!, path: 'CONTROL-CENTER/index.html' }],
    ];
    for (const candidate of candidates) {
      expect(() => developmentExecutableContract({ platform: 'darwin', arch: 'arm64', files: candidate })).toThrow(DevelopmentExecutableInvalid);
    }
  });
});
