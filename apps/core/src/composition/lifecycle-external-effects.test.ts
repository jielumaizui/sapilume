import { describe, expect, it } from 'vitest';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import {
  type LifecycleExternalEffect,
  LifecycleExternalEffectApplyFailed,
  type LifecycleExternalEffectNativeOwner,
  LifecycleExternalEffectRegistry,
} from './lifecycle-external-effects.js';
import { decodeInstallExternalEffectApplyPlan } from './lifecycle-install-artifact.js';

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
  it.skipIf(process.platform !== 'win32')('requires bound durable absence evidence when decoding a registration for recovery', () => {
    const effect: LifecycleExternalEffect = { kind: 'hermes-plugin', objectRef: 'isolated-hermes', definitionDigest: `sha256:${'a'.repeat(64)}` };
    const bytes = (value: unknown) => Buffer.from(canonicalJsonScj1(value, (detail) => new Error(detail)));
    const action = {
      ordinal: 0,
      ownerKind: 'EXTERNAL_EFFECT',
      actionKind: 'REPLACE',
      objectRef: effect.objectRef,
      before: bytes({ schema: 'EXTERNAL_EFFECT_ABSENT_PRESTATE_V1', effect }),
      after: bytes(effect),
    };
    expect(decodeInstallExternalEffectApplyPlan([action])).toEqual([{ effect, disposition: 'REGISTER' }]);
    expect(() => decodeInstallExternalEffectApplyPlan([{ ...action, actionKind: 'REGISTER', before: null }])).toThrow('no persisted absence evidence');
    expect(() =>
      decodeInstallExternalEffectApplyPlan([
        {
          ...action,
          before: bytes({
            schema: 'EXTERNAL_EFFECT_ABSENT_PRESTATE_V1',
            effect: { ...effect, objectRef: 'foreign' },
          }),
        },
      ]),
    ).toThrow('absence prestate differs');
    expect(() =>
      decodeInstallExternalEffectApplyPlan([
        {
          ...action,
          before: bytes({
            schema: 'EXTERNAL_EFFECT_ABSENT_PRESTATE_V1',
            effect,
            unrecognized: true,
          }),
        },
      ]),
    ).toThrow('prestate differs');
  });

  it.skipIf(process.platform !== 'win32').each(['ABSENT', 'PARTIAL_CONFLICT', 'EXACT'] as const)(
    'resumes a durable registration from %s and retains its original rollback disposition',
    async (initialState) => {
      const effect: LifecycleExternalEffect = { kind: 'hermes-plugin', objectRef: 'isolated-hermes', definitionDigest: `sha256:${'a'.repeat(64)}` };
      const context = { installationId: 'installation-1' };
      let state: 'ABSENT' | 'PARTIAL_CONFLICT' | 'EXACT' = initialState;
      let applied = 0;
      let removed = 0;
      const owner: LifecycleExternalEffectNativeOwner = {
        kind: effect.kind,
        plan: async () => effect,
        query: async () => (state === 'EXACT' ? effect : null),
        queryCleanupState: async () => state,
        apply: async () => {
          applied += 1;
          state = 'EXACT';
        },
        remove: async () => {
          removed += 1;
          state = 'ABSENT';
        },
      };
      const bytes = (value: unknown) => Buffer.from(canonicalJsonScj1(value, (detail) => new Error(detail)));
      const plan = decodeInstallExternalEffectApplyPlan([
        {
          ordinal: 0,
          ownerKind: 'EXTERNAL_EFFECT',
          actionKind: 'REPLACE',
          objectRef: effect.objectRef,
          before: bytes({ schema: 'EXTERNAL_EFFECT_ABSENT_PRESTATE_V1', effect }),
          after: bytes(effect),
        },
      ]);
      await new LifecycleExternalEffectRegistry([owner]).applyPreparedPlan(plan, context, 'RESUME');
      expect(state).toBe('EXACT');
      expect(applied).toBe(initialState === 'EXACT' ? 0 : 1);
      await new LifecycleExternalEffectRegistry([owner]).rollbackPreparedPlan(plan, context);
      expect(state).toBe('ABSENT');
      expect(removed).toBe(1);
    },
  );

  it('does not reapply an already exact effect when resuming a prepared registration', async () => {
    const effect: LifecycleExternalEffect = {
      kind: 'hermes-plugin',
      objectRef: 'isolated-hermes',
      definitionDigest: `sha256:${'a'.repeat(64)}`,
    };
    let applied = 0;
    const owner: LifecycleExternalEffectNativeOwner = {
      kind: effect.kind,
      plan: async () => effect,
      query: async () => effect,
      apply: async () => {
        applied += 1;
      },
      remove: async () => undefined,
    };

    await expect(
      new LifecycleExternalEffectRegistry([owner]).applyPreparedPlan([{ effect, disposition: 'REGISTER' }], { installationId: 'installation-1' }, 'RESUME'),
    ).resolves.toEqual([effect]);
    expect(applied).toBe(0);
  });

  it.skipIf(process.platform !== 'win32')('keeps the original replacement prestate across resume and rejects foreign completed effects', async () => {
    const effect: LifecycleExternalEffect = { kind: 'hermes-plugin', objectRef: 'isolated-hermes', definitionDigest: `sha256:${'a'.repeat(64)}` };
    const context = { installationId: 'installation-1' };
    let state = 'owned-partial-disabled';
    let foreign = false;
    let applied = 0;
    const owner: LifecycleExternalEffectNativeOwner = {
      kind: effect.kind,
      plan: async () => effect,
      query: async () => (state === 'ready' ? { ...effect, definitionDigest: foreign ? `sha256:${'b'.repeat(64)}` : effect.definitionDigest } : null),
      queryCleanupState: async () => (state === 'ready' ? 'EXACT' : 'PARTIAL_CONFLICT'),
      captureState: async () => state,
      restoreState: async (_effect, before) => {
        state = before;
      },
      apply: async () => {
        applied += 1;
        state = 'ready';
      },
      remove: async () => {
        throw new Error('replacement must restore its prestate');
      },
    };
    const plan = await new LifecycleExternalEffectRegistry([owner]).prepareApply([effect], context);
    state = 'ready';
    foreign = true;
    await expect(new LifecycleExternalEffectRegistry([owner]).applyPreparedPlan(plan, context, 'RESUME')).rejects.toThrow('changed before mutation');
    expect(applied).toBe(0);
    foreign = false;
    await new LifecycleExternalEffectRegistry([owner]).applyPreparedPlan(plan, context, 'RESUME');
    expect(applied).toBe(0);
    await new LifecycleExternalEffectRegistry([owner]).rollbackPreparedPlan(plan, context);
    expect(state).toBe('owned-partial-disabled');
    expect(plan[0]).toEqual({ effect, disposition: 'REPLACE', beforeState: 'owned-partial-disabled' });
  });

  it.skipIf(process.platform !== 'win32')('restores a replaced prestate through decoded actions after apply failure and later rollback', async () => {
    const effect: LifecycleExternalEffect = { kind: 'hermes-plugin', objectRef: 'isolated-hermes', definitionDigest: `sha256:${'a'.repeat(64)}` };
    const context = { installationId: 'installation-1' };
    let state = 'owned-partial-disabled';
    let removed = 0;
    const primary = new Error('failed after enabling plugin');
    const owner: LifecycleExternalEffectNativeOwner = {
      kind: effect.kind,
      plan: async () => effect,
      query: async () => (state === 'ready' ? effect : null),
      queryCleanupState: async () => (state === 'ready' ? 'EXACT' : 'PARTIAL_CONFLICT'),
      captureState: async () => state,
      restoreState: async (_effect, beforeState) => {
        state = beforeState;
      },
      apply: async () => {
        state = 'ready';
        throw primary;
      },
      remove: async () => {
        removed += 1;
      },
    };
    const registry = new LifecycleExternalEffectRegistry([owner]);
    const prepared = await registry.prepareApply([effect], context);
    expect(prepared).toEqual([{ effect, disposition: 'REPLACE', beforeState: 'owned-partial-disabled' }]);
    let failure: unknown;
    try {
      await registry.applyPreparedPlan(prepared, context);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(LifecycleExternalEffectApplyFailed);
    expect((failure as LifecycleExternalEffectApplyFailed).primaryError).toBe(primary);
    expect((failure as LifecycleExternalEffectApplyFailed).createdEffects).toEqual([]);
    expect((failure as LifecycleExternalEffectApplyFailed).cleanupFailures).toEqual([]);
    expect(state).toBe('owned-partial-disabled');
    const bytes = (value: unknown) => Buffer.from(canonicalJsonScj1(value, (detail) => new Error(detail)));
    const action = {
      ordinal: 0,
      ownerKind: 'EXTERNAL_EFFECT',
      actionKind: 'REPLACE',
      objectRef: effect.objectRef,
      before: bytes({ schema: 'EXTERNAL_EFFECT_NATIVE_PRESTATE_V1', effect, nativeState: 'owned-partial-disabled' }),
      after: bytes(effect),
    };
    const decoded = decodeInstallExternalEffectApplyPlan([action]);
    expect(decoded).toEqual(prepared);
    state = 'ready';
    await new LifecycleExternalEffectRegistry([owner]).rollbackPreparedPlan(decoded, context);
    expect(state).toBe('owned-partial-disabled');
    expect(removed).toBe(0);
    expect(() =>
      decodeInstallExternalEffectApplyPlan([
        {
          ...action,
          before: bytes({
            schema: 'EXTERNAL_EFFECT_NATIVE_PRESTATE_V1',
            effect: { ...effect, objectRef: 'foreign' },
            nativeState: 'owned-partial-disabled',
          }),
        },
      ]),
    ).toThrow('external effect prestate differs');
  });

  it.each([0, 1, 2])('checks absence across the full subset with %s effects remaining', async (remaining) => {
    const owners = [new FakeOwner('codex-plugin', '/profile/plugin'), new FakeOwner('claude-code-hooks', '/profile/hooks')];
    const registry = new LifecycleExternalEffectRegistry(owners);
    const context = { installationId: 'installation-1' };
    const planned = await registry.plan(context);
    for (const effect of planned.slice(0, remaining)) await owners.find((owner) => owner.kind === effect.kind)!.apply(effect);

    await expect(registry.queryAbsent(planned, context)).resolves.toBe(remaining === 0);
    await expect(registry.queryAbsent([], context)).resolves.toBe(true);
    await expect(registry.querySubset([], context)).resolves.toBe(true);
  });

  it('does not mistake an absent exact observation for absent partial-conflict residue', async () => {
    const owner = Object.assign(new FakeOwner('codex-plugin', '/profile/plugin'), {
      queryCleanupState: async () => 'PARTIAL_CONFLICT' as const,
    });
    const registry = new LifecycleExternalEffectRegistry([owner]);
    const context = { installationId: 'installation-1' };
    const planned = await registry.plan(context);

    await expect(registry.querySubset(planned, context)).resolves.toBe(false);
    await expect(registry.queryAbsent(planned, context)).resolves.toBe(false);
  });

  it('rejects foreign definitions without changing them while checking absence', async () => {
    const owner = new MatrixOwner('codex-plugin', '/profile/plugin', []);
    const registry = new LifecycleExternalEffectRegistry([owner]);
    const context = { installationId: 'installation-1' };
    const planned = await registry.plan(context);
    owner.seed(planned[0]!);
    owner.replaceWithForeign();

    await expect(registry.queryAbsent(planned, context)).rejects.toThrow('changed before mutation');
    expect(owner.observation()?.definitionDigest).toBe(`sha256:${'b'.repeat(64)}`);
  });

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

  it('blocks observation and rollback until an unresolved CLI mutation reports its exact late settlement', async () => {
    const effect: LifecycleExternalEffect = {
      kind: 'openclaw-plugin-registration',
      objectRef: 'isolated-openclaw-registration',
      definitionDigest: `sha256:${'a'.repeat(64)}`,
    };
    let releaseSettlement!: () => void;
    const settlement = new Promise<void>((resolve) => {
      releaseSettlement = resolve;
    });
    const failure = Object.assign(new Error('AGENT_CLI_PROCESS_CLOSE_TIMEOUT'), { processSettlement: settlement });
    let current: LifecycleExternalEffect | null = null;
    let queries = 0;
    let queriesAtMutation: number | null = null;
    let removals = 0;
    const owner: LifecycleExternalEffectNativeOwner = {
      kind: effect.kind,
      plan: async () => effect,
      apply: async () => {
        queriesAtMutation = queries;
        current = effect;
        throw failure;
      },
      query: async () => {
        queries += 1;
        return current;
      },
      remove: async () => {
        removals += 1;
        current = null;
      },
    };
    const registry = new LifecycleExternalEffectRegistry([owner]);
    const context = { installationId: 'installation-1' };
    const prepared = await registry.prepareApply([effect], context);
    const queriesBeforeApply = queries;

    await expect(registry.applyPreparedPlan(prepared, context)).rejects.toMatchObject({
      primaryError: failure,
      createdEffects: [],
      cleanupFailures: [],
    });
    expect(queriesAtMutation).toBe(queriesBeforeApply + 1);
    expect(queries).toBe(queriesAtMutation);
    expect(removals).toBe(0);
    await expect(registry.query([effect], context)).rejects.toThrow('native CLI mutation has not settled');
    await expect(registry.queryAbsent([effect], context)).rejects.toThrow('native CLI mutation has not settled');
    await expect(registry.rollbackPreparedPlan(prepared, context)).rejects.toThrow('native CLI mutation has not settled');
    expect(queries).toBe(queriesAtMutation);
    expect(removals).toBe(0);

    releaseSettlement();
    await settlement;
    await expect(registry.applyPreparedPlan(prepared, context, 'RESUME')).resolves.toEqual([effect]);
    expect(await registry.query([effect], context)).toBe(true);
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

    if (process.platform === 'win32') {
      await expect(registry.prepareApply([expected], { installationId: 'installation-1' })).rejects.toThrow('requires a persisted replacement prestate');
      expect(removeCalls).toBe(0);
      expect(state).toBe('PARTIAL_CONFLICT');
    }
    await expect(registry.remove([expected], { installationId: 'installation-1' })).resolves.toBeUndefined();
    expect(removeCalls).toBe(1);
    expect(state).toBe('ABSENT');
  });

  it.skipIf(process.platform !== 'win32')('does not acquire or remove an effect that appeared after an absent preflight', async () => {
    const owner = new FakeOwner('hermes-plugin', 'isolated-hermes-plugin');
    const registry = new LifecycleExternalEffectRegistry([owner]);
    const context = { installationId: 'installation-1' };
    const planned = await registry.plan(context);
    const prepared = await registry.prepareApply(planned, context);
    expect(prepared[0]?.disposition).toBe('REGISTER');
    await owner.apply(planned[0]!);
    await expect(registry.applyPreparedPlan(prepared, context)).rejects.toThrow('appeared after apply preflight');
    expect(await owner.query(planned[0]!.objectRef)).toEqual(planned[0]);
  });

  it.skipIf(process.platform !== 'win32')('preserves an unobservable failed effect without calling it created', async () => {
    const effect: LifecycleExternalEffect = { kind: 'hermes-plugin', objectRef: 'isolated-hermes-plugin', definitionDigest: `sha256:${'a'.repeat(64)}` };
    const primary = new Error('native apply failed');
    const observation = new Error('native state could not be observed');
    let attempted = false;
    let removed = 0;
    const owner: LifecycleExternalEffectNativeOwner = {
      kind: effect.kind,
      plan: async () => effect,
      apply: async () => {
        attempted = true;
        throw primary;
      },
      query: async () => {
        if (attempted) throw observation;
        return null;
      },
      remove: async () => {
        removed += 1;
      },
    };
    const registry = new LifecycleExternalEffectRegistry([owner]);
    let failure: unknown;
    try {
      await registry.apply([effect], { installationId: 'installation-1' });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(LifecycleExternalEffectApplyFailed);
    const result = failure as LifecycleExternalEffectApplyFailed;
    expect(result.primaryError).toBe(primary);
    expect(result.createdEffects).toEqual([]);
    expect(result.cleanupFailures).toEqual([observation]);
    expect(removed).toBe(0);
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

  it.skipIf(process.platform !== 'win32')(
    'rolls back a resumed completed registration after a later failure while preserving original exact effects',
    async () => {
      const events: string[] = [];
      const preserved = new MatrixOwner('codex-marketplace', 'isolated-preserved', events);
      const completed = new MatrixOwner('codex-plugin', 'isolated-completed', events);
      const failing = new MatrixOwner('claude-code-hooks', 'isolated-failing', events, 'before');
      const context = { installationId: 'installation-1' };
      const registry = new LifecycleExternalEffectRegistry([preserved, completed, failing]);
      const effects = await registry.plan(context);
      preserved.seed(effects[0]!);
      const plan = await registry.prepareApply(effects, context);
      completed.seed(effects[1]!);
      events.length = 0;
      let failure: unknown;
      try {
        await new LifecycleExternalEffectRegistry([preserved, completed, failing]).applyPreparedPlan(plan, context, 'RESUME');
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(LifecycleExternalEffectApplyFailed);
      expect((failure as LifecycleExternalEffectApplyFailed).primaryError).toBe(failing.failure);
      expect((failure as LifecycleExternalEffectApplyFailed).createdEffects).toEqual([effects[1]]);
      expect((failure as LifecycleExternalEffectApplyFailed).cleanupFailures).toEqual([]);
      expect(events.filter((event) => event.startsWith('apply:'))).toEqual(['apply:claude-code-hooks']);
      expect(events.filter((event) => event.startsWith('remove:'))).toEqual(['remove:codex-plugin']);
      expect(preserved.observation()).toEqual(effects[0]);
      expect(completed.observation()).toBeNull();
      expect(failing.observation()).toBeNull();
    },
  );
});
