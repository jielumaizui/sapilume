import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { snapshotLegacyExternalEffects } from './legacy-external-effect-snapshot.js';
import { LifecycleExternalEffectRegistry, type LifecycleExternalEffect, type LifecycleExternalEffectNativeOwner } from './lifecycle-external-effects.js';

class EffectOwner implements LifecycleExternalEffectNativeOwner {
  private current: LifecycleExternalEffect | null = null;

  constructor(
    readonly kind: LifecycleExternalEffect['kind'],
    private readonly objectRef: string,
  ) {}

  plan(): Promise<LifecycleExternalEffect> {
    return Promise.resolve({
      kind: this.kind,
      objectRef: this.objectRef,
      definitionDigest: `sha256:${createHash('sha256').update(this.objectRef).digest('hex')}`,
    });
  }

  apply(expected: LifecycleExternalEffect): Promise<void> {
    this.current = expected;
    return Promise.resolve();
  }

  query(objectRef: string): Promise<LifecycleExternalEffect | null> {
    return Promise.resolve(this.current?.objectRef === objectRef ? this.current : null);
  }

  remove(): Promise<void> {
    this.current = null;
    return Promise.resolve();
  }
}

const roots: string[] = [];
afterEach(() => {
  productionResourceCleanupPolicy.run(
    'fixture directory cleanup failed',
    roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  );
});

describe('legacy external-effect snapshot', () => {
  it('accepts an exact observed legacy subset while preserving the full canonical registry denominator', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-legacy-effects-'));
    roots.push(root);
    const servicePath = join(root, 'com.sapilume.core.plist');
    const codex = new EffectOwner('codex-plugin', '/legacy/codex/plugin');
    const claude = new EffectOwner('claude-code-hooks', '/legacy/claude/settings.json');
    await codex.apply(await codex.plan());
    const registry = new LifecycleExternalEffectRegistry([codex, claude]);
    const inventoryPath = join(root, 'external-change-inventory.json');
    writeFileSync(
      inventoryPath,
      JSON.stringify({
        version: 1,
        updatedAtMs: 1,
        entries: [
          { kind: 'codex-plugin', objectRef: '/legacy/codex/plugin', action: 'installed', revertAction: 'remove' },
          { kind: 'core-launch-agent', objectRef: servicePath, action: 'installed', revertAction: 'remove' },
        ],
      }),
      { mode: 0o600 },
    );
    const payload = lifecyclePayloadFixture(root, 'ACTIVE');
    const observed = await snapshotLegacyExternalEffects({
      inventoryPath,
      registry,
      context: { installationId: payload.launcherControl.installationId },
      serviceEntry: { kind: 'core-launch-agent', objectRef: servicePath },
    });

    expect(observed.map(({ kind }) => kind)).toEqual(['codex-plugin']);
    expect(await registry.querySubset(observed, { installationId: payload.launcherControl.installationId })).toBe(true);
  });
});
