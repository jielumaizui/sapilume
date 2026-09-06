import { describe, expect, it } from 'vitest';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import {
  type LifecycleExternalEffect,
  LifecycleExternalEffectApplyFailed,
  type LifecycleExternalEffectNativeOwner,
  LifecycleExternalEffectRegistry,
} from './lifecycle-external-effects.js';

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

type FailureStage = 'before' | 'after' | 'attest';
class MatrixOwner implements LifecycleExternalEffectNativeOwner {
  private current: LifecycleExternalEffect | null = null;
  private applied = false;
  private attestFailed = false;
  readonly failure: Error;

  constructor(
    readonly kind: LifecycleExternalEffect['kind'],
    private readonly objectRef: string,
    private readonly events: string[],
    private readonly failureStage?: FailureStage,
    private readonly onBeforeFailure?: () => void,
  ) {
    this.failure = new Error(`failure:${kind}:${failureStage ?? 'none'}`);
  }

  plan(): Promise<LifecycleExternalEffect> {
    return Promise.resolve({ kind: this.kind, objectRef: this.objectRef, definitionDigest: `sha256:${'a'.repeat(64)}` });
  }
  apply(expected: LifecycleExternalEffect): Promise<void> {
    this.events.push(`apply:${this.kind}`);
    if (this.failureStage === 'before') {
      this.onBeforeFailure?.();
      return Promise.reject(this.failure);
    }
    this.current = expected;
    this.applied = true;
    return this.failureStage === 'after' ? Promise.reject(this.failure) : Promise.resolve();
  }
  query(objectRef: string): Promise<LifecycleExternalEffect | null> {
    this.events.push(`query:${this.kind}`);
    if (this.failureStage === 'attest' && this.applied && !this.attestFailed) {
      this.attestFailed = true;
      return Promise.reject(this.failure);
    }
    return Promise.resolve(this.current?.objectRef === objectRef ? this.current : null);
  }
  remove(): Promise<void> {
    this.events.push(`remove:${this.kind}`);
    this.current = null;
    return Promise.resolve();
  }
  seed(effect: LifecycleExternalEffect): void {
    this.current = effect;
  }
  replaceWithForeign(): void {
    this.current = { kind: this.kind, objectRef: this.objectRef, definitionDigest: `sha256:${'b'.repeat(64)}` };
  }
  observation(): LifecycleExternalEffect | null {
    return this.current;
  }
}

const matrixKinds = ['codex-marketplace', 'codex-plugin', 'claude-code-hooks'] as const;
const failureMatrix = matrixKinds.flatMap((_kind, ordinal) => (['before', 'after', 'attest'] as const).map((stage) => ({ ordinal, stage })));

describe('lifecycle external effect registry', () => {
  it('plans in frozen ordinal order and applies/removes through each exact native owner', async () => {
    const plugin = new FakeOwner('codex-plugin', '/profile/plugin');
    const marketplace = new FakeOwner('codex-marketplace', '/profile/marketplace');
    const registry = new LifecycleExternalEffectRegistry([plugin, marketplace]);
    const payload = lifecyclePayloadFixture('/tmp/lifecycle-effects', 'ACTIVE');
    const context = { installationId: payload.launcherControl.installationId };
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

  it('removes owned partial-conflict residue even when the exact-effect query is absent', async () => {
    const expected: LifecycleExternalEffect = {
      kind: 'claude-code-hooks',
      objectRef: '/profile/settings.json',
      definitionDigest: `sha256:${'a'.repeat(64)}`,
    };
    let state: 'PARTIAL_CONFLICT' | 'ABSENT' = 'PARTIAL_CONFLICT';
    let removeCalls = 0;
    const owner: LifecycleExternalEffectNativeOwner = {
      kind: 'claude-code-hooks',
      plan: () => Promise.resolve(expected),
      apply: () => Promise.resolve(),
      query: () => Promise.resolve(null),
      queryCleanupState: () => Promise.resolve(state),
      remove: () => {
        removeCalls += 1;
        state = 'ABSENT';
        return Promise.resolve();
      },
    };
    const registry = new LifecycleExternalEffectRegistry([owner]);

    await expect(registry.remove([expected], { installationId: 'installation-1' })).resolves.toBeUndefined();
    expect(removeCalls).toBe(1);
    expect(state).toBe('ABSENT');
  });

  it.each(failureMatrix)('reports and reverse-cleans the exact acquired prefix for ordinal $ordinal $stage failure', async ({ ordinal, stage }) => {
    const events: string[] = [];
    const owners = matrixKinds.map((kind, index) => new MatrixOwner(kind, `/profile/${index}`, events, index === ordinal ? stage : undefined));
    const registry = new LifecycleExternalEffectRegistry(owners);
    const context = { installationId: 'installation-1' };
    const planned = await registry.plan(context);
    let thrown: unknown;
    try {
      await registry.apply(planned, context);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(LifecycleExternalEffectApplyFailed);
    const failure = thrown as LifecycleExternalEffectApplyFailed;
    expect(failure.primaryError).toBe(owners[ordinal]!.failure);
    const acquired = ordinal + (stage === 'before' ? 0 : 1);
    expect(failure.createdEffects.map(({ kind }) => kind)).toEqual(matrixKinds.slice(0, acquired));
    expect(failure.cleanupFailures).toEqual([]);
    expect(events.filter((event) => event.startsWith('remove:'))).toEqual(
      matrixKinds
        .slice(0, acquired)
        .reverse()
        .map((kind) => `remove:${kind}`),
    );
    expect(owners.map((owner) => owner.observation())).toEqual([null, null, null]);
  });

  it('preserves pre-existing exact effects while continuing cleanup after a later foreign mismatch', async () => {
    const events: string[] = [];
    const preserved = new MatrixOwner('codex-marketplace', '/profile/preserved', events);
    const removable = new MatrixOwner('codex-plugin', '/profile/removable', events);
    const changed = new MatrixOwner('claude-code-hooks', '/profile/changed', events);
    const primary = new MatrixOwner('claude-code-installation-identity', '/profile/failure', events, 'before', () => changed.replaceWithForeign());
    const registry = new LifecycleExternalEffectRegistry([preserved, removable, changed, primary]);
    const context = { installationId: 'installation-1' };
    const planned = await registry.plan(context);
    preserved.seed(planned[0]!);
    const prepared = await registry.prepareApply(planned, context);
    expect(prepared.map(({ disposition }) => disposition)).toEqual(['PRESERVE', 'REGISTER', 'REGISTER', 'REGISTER']);

    let thrown: unknown;
    try {
      await registry.applyPreparedPlan(prepared, context);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(LifecycleExternalEffectApplyFailed);
    const failure = thrown as LifecycleExternalEffectApplyFailed;
    expect(failure.primaryError).toBe(primary.failure);
    expect(failure.createdEffects.map(({ kind }) => kind)).toEqual(['codex-plugin', 'claude-code-hooks']);
    expect(failure.cleanupFailures).toHaveLength(1);
    expect(preserved.observation()).toEqual(planned[0]);
    expect(removable.observation()).toBeNull();
    expect(changed.observation()?.definitionDigest).toBe(`sha256:${'b'.repeat(64)}`);
    expect(events).toContain('remove:codex-plugin');
    expect(events).not.toContain('remove:codex-marketplace');
  });
});
