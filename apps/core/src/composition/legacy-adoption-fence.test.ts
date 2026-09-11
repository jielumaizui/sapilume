import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertLegacyAdoptionFenceAbsent, LEGACY_ADOPTION_FENCE_FILENAME, LegacyAdoptionFenced } from './legacy-adoption-fence.js';

const roots: string[] = [];
afterEach(() => {
  productionResourceCleanupPolicy.run(
    'fixture directory cleanup failed',
    roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  );
});

describe('legacy adoption fence', () => {
  it('blocks legacy entrypoints before their lock or database mutation', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-legacy-fence-'));
    roots.push(root);
    expect(() => assertLegacyAdoptionFenceAbsent(root)).not.toThrow();
    writeFileSync(join(root, LEGACY_ADOPTION_FENCE_FILENAME), '{}', { mode: 0o600 });
    expect(() => assertLegacyAdoptionFenceAbsent(root)).toThrow(LegacyAdoptionFenced);
  });

  it('rejects a link at the reserved fence path instead of treating it as absent', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-legacy-fence-link-'));
    roots.push(root);
    writeFileSync(join(root, 'foreign'), '{}', { mode: 0o600 });
    symlinkSync(join(root, 'foreign'), join(root, LEGACY_ADOPTION_FENCE_FILENAME));
    expect(() => assertLegacyAdoptionFenceAbsent(root)).toThrow(/CONNECTOR_PATH/u);
  });
});
