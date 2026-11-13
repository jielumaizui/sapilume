import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveInstallLayout } from './install-layout.js';
import { attestExternalAssets, materializeExternalAssets, removeExternalAssets } from './external-asset-inventory.js';

const roots: string[] = [];
afterEach(() => {
  productionResourceCleanupPolicy.run(
    'fixture directory cleanup failed',
    roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  );
});

describe('external asset inventory owner', () => {
  it('materializes, exhaustively attests and idempotently removes the store-bound tree', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-external-assets-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, join(root, 'installation'));
    const sourceRoot = join(root, 'source');
    mkdirSync(join(sourceRoot, 'nested'), { recursive: true, mode: 0o700 });
    writeFileSync(join(sourceRoot, 'nested', 'bridge.js'), 'export {};', { mode: 0o600 });
    chmodSync(sourceRoot, 0o700);
    chmodSync(join(sourceRoot, 'nested'), 0o700);

    const descriptor = await materializeExternalAssets({ layout, sourceRoot, platform: process.platform === 'win32' ? 'win32' : 'darwin' });
    expect(attestExternalAssets(descriptor, layout)).toBeInstanceOf(Buffer);
    writeFileSync(join(descriptor.root, 'foreign.js'), 'foreign', { mode: 0o600 });
    expect(() => attestExternalAssets(descriptor, layout)).toThrow(/reconstructed inventory/u);
    rmSync(join(descriptor.root, 'foreign.js'));
    removeExternalAssets(descriptor, layout);
    expect(() => attestExternalAssets(descriptor, layout)).toThrow();
  });
});
