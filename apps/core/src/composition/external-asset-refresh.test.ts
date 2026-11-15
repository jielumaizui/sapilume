import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { attestExternalAssets, materializeExternalAssets } from './external-asset-inventory.js';
import { applyExternalAssetRefresh, finalizeExternalAssetRefresh, prepareExternalAssetRefresh } from './external-asset-refresh.js';
import { resolveInstallLayout } from './install-layout.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-asset-refresh-'));
  roots.push(root);
  const layout = resolveInstallLayout({ HOME: join(root, 'home') }, join(root, 'installation'));
  const sourceRoot = join(root, 'source');
  mkdirSync(sourceRoot, { mode: 0o700 });
  writeFileSync(join(sourceRoot, 'bridge.js'), 'old bridge', { mode: 0o600 });
  const platform = process.platform === 'win32' ? 'win32' : 'darwin';
  const before = await materializeExternalAssets({ layout, sourceRoot, platform });
  const operationId = randomUUID();
  return { layout, sourceRoot, before, operationId, platform } as const;
}

describe('journaled external asset refresh', () => {
  it('preserves an exact old tree until the new inventory verifies, and resumes publication idempotently', async () => {
    const input = await fixture();
    expect(await prepareExternalAssetRefresh(input)).toBeNull();
    writeFileSync(join(input.sourceRoot, 'bridge.js'), 'current bridge', { mode: 0o600 });
    const plan = (await prepareExternalAssetRefresh(input))!;
    expect(plan).not.toBeNull();
    expect(readFileSync(join(input.layout.externalAssetsRoot, 'bridge.js'), 'utf8')).toBe('old bridge');
    applyExternalAssetRefresh(input.layout, input.operationId, plan);
    applyExternalAssetRefresh(input.layout, input.operationId, plan);
    expect(attestExternalAssets(plan.after, input.layout).toString('utf8')).toBe(plan.afterInventory);
    expect(readFileSync(join(input.layout.externalAssetsRoot, 'bridge.js'), 'utf8')).toBe('current bridge');
    const retired = join(input.layout.controlRoot, `agent-assets-${input.operationId}-previous`);
    expect(readFileSync(join(retired, 'bridge.js'), 'utf8')).toBe('old bridge');
    finalizeExternalAssetRefresh(input.layout, input.operationId, plan);
    finalizeExternalAssetRefresh(input.layout, input.operationId, plan);
    expect(existsSync(retired)).toBe(false);
  });

  it('refuses foreign old bytes before staging, and rechecks the old tree after planning', async () => {
    const input = await fixture();
    writeFileSync(join(input.sourceRoot, 'bridge.js'), 'current bridge', { mode: 0o600 });
    writeFileSync(join(input.layout.externalAssetsRoot, 'bridge.js'), 'foreign bridge');
    await expect(prepareExternalAssetRefresh(input)).rejects.toThrow();
    writeFileSync(join(input.layout.externalAssetsRoot, 'bridge.js'), 'old bridge');
    const plan = (await prepareExternalAssetRefresh(input))!;
    writeFileSync(join(input.layout.externalAssetsRoot, 'bridge.js'), 'foreign bridge');
    expect(() => applyExternalAssetRefresh(input.layout, input.operationId, plan)).toThrow();
    expect(readFileSync(join(input.layout.externalAssetsRoot, 'bridge.js'), 'utf8')).toBe('foreign bridge');
  });
  it.each(['old-retired', 'new-published'] as const)('resumes after the %s publication boundary', async (phase) => {
    const input = await fixture();
    writeFileSync(join(input.sourceRoot, 'bridge.js'), 'current bridge');
    const plan = (await prepareExternalAssetRefresh(input))!;
    const staged = join(input.layout.controlRoot, `agent-assets-${input.operationId}-next`);
    const retired = join(input.layout.controlRoot, `agent-assets-${input.operationId}-previous`);
    renameSync(input.layout.externalAssetsRoot, retired);
    if (phase === 'new-published') renameSync(staged, input.layout.externalAssetsRoot);
    applyExternalAssetRefresh(input.layout, input.operationId, plan);
    expect(attestExternalAssets(plan.after, input.layout).toString('utf8')).toBe(plan.afterInventory);
    // Simulate a cleanup interruption after an exact retired file was removed.
    rmSync(join(retired, 'bridge.js'));
    finalizeExternalAssetRefresh(input.layout, input.operationId, plan);
    expect(existsSync(retired)).toBe(false);
  });

  it('rejects changed staged bytes without retiring the old root', async () => {
    const input = await fixture();
    writeFileSync(join(input.sourceRoot, 'bridge.js'), 'current bridge');
    const plan = (await prepareExternalAssetRefresh(input))!;
    const staged = join(input.layout.controlRoot, `agent-assets-${input.operationId}-next`);
    writeFileSync(join(staged, 'bridge.js'), 'foreign staged bytes');
    expect(() => applyExternalAssetRefresh(input.layout, input.operationId, plan)).toThrow(/inventory/u);
    expect(attestExternalAssets(input.before, input.layout).toString('utf8')).toBe(plan.beforeInventory);
  });
});
