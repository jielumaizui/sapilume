import { describe, expect, it } from 'vitest';
import {
  type LifecycleExternalEffect,
  LifecycleExternalEffectApplyFailed,
  type LifecycleExternalEffectNativeOwner,
  LifecycleExternalEffectRegistry,
} from './lifecycle-external-effects.js';

const context = { installationId: 'isolated-settlement-installation' };
function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function fixture(failure: unknown) {
  const events: string[] = [];
  const effects: LifecycleExternalEffect[] = ['codex-marketplace', 'codex-plugin'].map((kind) => ({
    kind: kind as LifecycleExternalEffect['kind'],
    objectRef: `isolated:${kind}`,
    definitionDigest: `sha256:${'a'.repeat(64)}`,
  }));
  const current = new Set(effects);
  let fail = true;
  const owners: LifecycleExternalEffectNativeOwner[] = effects.map((effect, index) => {
    const remove = async () => {
      events.push(`remove:${index}`);
      if (index === 1 && fail) throw failure;
      current.delete(effect);
    };
    return {
      kind: effect.kind,
      plan: async () => effect,
      apply: async () => {
        current.add(effect);
      },
      query: async () => {
        events.push(`query:${index}`);
        return current.has(effect) ? effect : null;
      },
      remove,
      removeRetired: remove,
      captureState: async () => 'before',
      restoreState: remove,
      applyRefresh: remove,
    };
  });
  return {
    registry: new LifecycleExternalEffectRegistry(owners),
    effects,
    events,
    retry: () => {
      fail = false;
    },
  };
}

async function flushSettlement() {
  // Drain the aggregate Promise completion without timing or unbounded polling.
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe('external effect cleanup retains its native writer', () => {
  it.each(['remove', 'removeRetired', 'rollbackPreparedPlan'] as const)(
    'stops %s before the next effect and resumes only after late close',
    async (operation) => {
      const close = deferred();
      const primary = Object.assign(new Error('native child still writing'), { processSettlement: close.promise });
      const failure = new AggregateError([new Error('kill failed'), new Error('wrapped', { cause: primary })], 'cleanup failed');
      const f = fixture(failure);
      const remove = () =>
        operation === 'rollbackPreparedPlan'
          ? f.registry.rollbackPreparedPlan(
              f.effects.map((effect) => ({ effect, disposition: 'REGISTER' })),
              context,
            )
          : f.registry[operation](f.effects, context);
      const thrown = await remove().catch((error: unknown) => error);
      if (operation === 'removeRetired') expect(thrown).toBe(failure);
      else expect(thrown).toMatchObject({ errors: [failure] });
      expect(f.events.filter((event) => event.startsWith('remove'))).toEqual(['remove:1']);
      const stoppedEvents = [...f.events];
      await expect(f.registry.query(f.effects, context)).rejects.toThrow('native CLI mutation has not settled');
      await expect(remove()).rejects.toThrow('native CLI mutation has not settled');
      expect(f.events).toEqual(stoppedEvents);
      f.retry();
      close.resolve();
      await flushSettlement();
      await expect(remove()).resolves.toBeUndefined();
      await expect(f.registry.queryAbsent(f.effects, context)).resolves.toBe(true);
    },
  );

  it('waits for every distinct child in a cyclic aggregate and preserves the original failure', async () => {
    const first = deferred();
    const second = deferred();
    const nested = new AggregateError(
      [Object.assign(new Error('first'), { processSettlement: first.promise }), Object.assign(new Error('second'), { processSettlement: second.promise })],
      'children',
    );
    Object.defineProperty(nested, 'cause', { value: nested });
    const failure = new LifecycleExternalEffectApplyFailed(new Error('original'), [], [nested]);
    const f = fixture(failure);
    await expect(f.registry.removeRetired(f.effects, context)).rejects.toBe(failure);
    first.resolve();
    await flushSettlement();
    await expect(f.registry.plan(context)).rejects.toThrow('native CLI mutation has not settled');
    second.resolve();
    await flushSettlement();
    await expect(f.registry.plan(context)).resolves.toEqual(f.effects);
  });

  it('does not treat rejected retirement as a successful close', async () => {
    const close = deferred();
    const f = fixture(Object.assign(new Error('native failure'), { processSettlement: close.promise }));
    await expect(f.registry.remove(f.effects, context)).rejects.toThrow('CLEANUP_FAILED');
    close.reject(new Error('retirement could not be proved'));
    await flushSettlement();
    await expect(f.registry.queryAbsent(f.effects, context)).rejects.toThrow('native CLI mutation has not settled');
    expect(f.events.filter((event) => event.startsWith('remove'))).toEqual(['remove:1']);
  });

  it.each(['deep', 'wide'] as const)('bounds %s error inspection and does not permit a follow-up mutation', async (shape) => {
    let failure: Error = new Error('leaf');
    if (shape === 'deep') for (let index = 0; index < 300; index += 1) failure = new Error('wrapper', { cause: failure });
    else
      failure = new AggregateError(
        Array.from({ length: 300 }, () => new Error('child')),
        'wide',
      );
    const f = fixture(failure);
    await expect(f.registry.removeRetired(f.effects, context)).rejects.toBe(failure);
    await flushSettlement();
    await expect(f.registry.remove(f.effects, context)).rejects.toThrow('native CLI mutation has not settled');
    expect(f.events.filter((event) => event.startsWith('remove'))).toEqual(['remove:1']);
  });

  it('continues reverse cleanup for an ordinary settled error', async () => {
    const failure = new Error('foreign state mismatch');
    const f = fixture(failure);
    await expect(f.registry.remove(f.effects, context)).rejects.toMatchObject({ errors: [failure] });
    expect(f.events.filter((event) => event.startsWith('remove'))).toEqual(['remove:1', 'remove:0']);
    await expect(f.registry.plan(context)).resolves.toEqual(f.effects);
  });

  it('retains nested refresh failures until the same writer closes', async () => {
    const close = deferred();
    const failure = new AggregateError([Object.assign(new Error('refresh pending'), { processSettlement: close.promise })]);
    const f = fixture(failure);
    const effect = f.effects[1]!;
    await expect(f.registry.applyRefresh([{ before: effect, after: effect, beforeState: 'before' }], context)).rejects.toBe(failure);
    await expect(f.registry.remove(f.effects, context)).rejects.toThrow('native CLI mutation has not settled');
    close.resolve();
    await flushSettlement();
    await expect(f.registry.plan(context)).resolves.toEqual(f.effects);
  });

  it.skipIf(process.platform !== 'win32')('stops Windows prestate rollback when a restore writer remains alive', async () => {
    const close = deferred();
    const f = fixture(Object.assign(new Error('restore pending'), { processSettlement: close.promise }));
    const prepared = f.effects.map((effect) => ({ effect, disposition: 'REPLACE' as const, beforeState: 'before' }));
    await expect(f.registry.rollbackPreparedPlan(prepared, context)).rejects.toThrow('ROLLBACK_FAILED');
    expect(f.events.filter((event) => event.startsWith('remove'))).toEqual(['remove:1']);
    await expect(f.registry.rollbackPreparedPlan(prepared, context)).rejects.toThrow('native CLI mutation has not settled');
    f.retry();
    close.resolve();
    await flushSettlement();
    await expect(f.registry.rollbackPreparedPlan(prepared, context)).resolves.toBeUndefined();
  });
});
