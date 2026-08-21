import { describe, expect, it } from 'vitest';
import { LifecycleExternalEffectRegistry, type LifecycleExternalEffect, type LifecycleExternalEffectNativeOwner } from './lifecycle-external-effects.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';

class FakeOwner implements LifecycleExternalEffectNativeOwner {
  private current: LifecycleExternalEffect | null = null;
  constructor(
    readonly kind: LifecycleExternalEffect['kind'],
    private readonly objectRef: string,
  ) {}
  plan(): Promise<LifecycleExternalEffect> {
    return Promise.resolve({
      kind: this.kind,
      objectRef: this.objectRef,
      definitionDigest: `sha256:${'a'.repeat(64)}`,
    });
  }
  apply(expected: LifecycleExternalEffect): Promise<void> {
    this.current = expected;
    return Promise.resolve();
  }
  query(objectRef: string): Promise<LifecycleExternalEffect | null> {
    return Promise.resolve(this.current?.objectRef === objectRef ? this.current : null);
  }
  remove(expected: LifecycleExternalEffect): Promise<void> {
    if (this.current?.definitionDigest !== expected.definitionDigest) throw new Error('changed');
    this.current = null;
    return Promise.resolve();
  }
}

describe('lifecycle external effect registry', () => {
  it('plans in frozen ordinal order and applies/removes through each exact native owner', async () => {
    const plugin = new FakeOwner('codex-plugin', '/profile/plugin');
    const marketplace = new FakeOwner('codex-marketplace', '/profile/marketplace');
    const registry = new LifecycleExternalEffectRegistry([plugin, marketplace]);
    const payload = lifecyclePayloadFixture('/tmp/lifecycle-effects', 'ACTIVE');
    const pair = payload.launcherControl.installationState.activePair!;
    const context = { installationId: payload.launcherControl.installationId, pair };
    const planned = await registry.plan(context);
    expect(planned.map(({ kind }) => kind)).toEqual(['codex-marketplace', 'codex-plugin']);
    await expect(registry.apply(planned, context)).resolves.toEqual(planned);
    await expect(registry.remove(planned, context)).resolves.toBeUndefined();
  });

  it('rejects duplicate owners before any native mutation', () => {
    expect(() => new LifecycleExternalEffectRegistry([new FakeOwner('codex-plugin', 'a'), new FakeOwner('codex-plugin', 'b')])).toThrow(
      /duplicate native owner/u,
    );
  });
});
