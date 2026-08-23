import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { stableRuntimeContract, stableRuntimeExecutablePaths, StableRuntimeInvalid } from './stable-runtime-contract.js';

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const node = { path: 'bin/node', bytes: 4, sha256: sha256('node'), modeClass: 'EXECUTABLE_0755' as const };
const license = { path: 'LICENSE', bytes: 7, sha256: sha256('license'), modeClass: 'REGULAR_0644' as const };

describe('stable runtime contract', () => {
  it('owns the executable declaration for each supported platform grammar', () => {
    expect([...stableRuntimeExecutablePaths('darwin')]).toEqual(['bin/node']);
    expect([...stableRuntimeExecutablePaths('win32')]).toEqual(['node.exe']);
  });

  it('binds the exact Node/platform/arch tree without an inventory sidecar', () => {
    const contract = stableRuntimeContract({
      nodeVersion: '24.19.0',
      platform: 'darwin',
      arch: 'arm64',
      files: [node, license],
    });
    expect(contract.entrypointRelative).toBe('bin/node');
    expect(contract.inventory).toMatchObject({ schema: 'SAPILUME_RUNTIME_INVENTORY_V1', nodeVersion: '24.19.0' });
    expect(contract.inventoryDigest).toBe(sha256(contract.inventoryBytes.toString('utf8')));
  });

  it('rejects a copied process executable and duplicate-case paths', () => {
    expect(() => stableRuntimeContract({ nodeVersion: '24.19.0', platform: 'darwin', arch: 'arm64', files: [node] })).toThrow(StableRuntimeInvalid);
    expect(() =>
      stableRuntimeContract({
        nodeVersion: '24.19.0',
        platform: 'darwin',
        arch: 'arm64',
        files: [node, license, { ...license, path: 'license' }],
      }),
    ).toThrow(StableRuntimeInvalid);
  });
});
