import { describe, expect, it, vi } from 'vitest';
import {
  ArtifactMaterializationRetirementPending,
  finishArtifactMaterializationScope,
  artifactMaterializationRetirements,
} from './artifact-materialization-retirement.js';

describe('artifact preparation resource retirement', () => {
  it('bounds cyclic, duplicate and oversized causal errors without losing a pending reader', async () => {
    let close!: () => void;
    const reader = new ArtifactMaterializationRetirementPending(
      new Promise<void>((resolve) => {
        close = resolve;
      }),
      new Error('probe failed'),
    );
    const cyclic = new Error('cycle');
    cyclic.cause = cyclic;
    const error = new AggregateError([cyclic, reader, reader], 'multiple branches');
    expect(artifactMaterializationRetirements(error)).toEqual({ retirements: [reader], inspectionIncomplete: false });
    const overflow = new AggregateError(
      Array.from({ length: 65 }, () => new Error('branch')),
      'overflow',
    );
    const release = vi.fn();
    expect(() => finishArtifactMaterializationScope({ error: overflow }, release)).toThrow('INSPECTION_INCOMPLETE');
    expect(release).not.toHaveBeenCalled();
    close();
    await reader.retirement;
    expect(artifactMaterializationRetirements(error)).toEqual({ retirements: [reader], inspectionIncomplete: false });
  });

  it('preserves primary and deferred cleanup failures and releases only once', async () => {
    let close!: () => void;
    const primary = new ArtifactMaterializationRetirementPending(
      new Promise<void>((resolve) => {
        close = resolve;
      }),
      new Error('probe timed out'),
    );
    const cleanup = new Error('lock release failed');
    const release = vi.fn(() => {
      throw cleanup;
    });
    let failure: unknown;
    try {
      finishArtifactMaterializationScope({ error: primary }, release);
    } catch (error) {
      failure = error;
    }
    expect(release).not.toHaveBeenCalled();
    const pending = artifactMaterializationRetirements(failure);
    expect(pending.retirements).toHaveLength(1);
    close();
    await expect(pending.retirements[0]!.retirement).rejects.toMatchObject({ errors: [primary, cleanup] });
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('joins an already failed cleanup before releasing the outer scope exactly once', async () => {
    const cleanup = new Error('inner cleanup failed before outer observation');
    const primary = new ArtifactMaterializationRetirementPending(Promise.reject(cleanup), new Error('probe timed out'));
    await expect(primary.retirement).rejects.toBe(cleanup);
    const release = vi.fn();
    let failure: unknown;
    try {
      finishArtifactMaterializationScope({ error: primary }, release);
    } catch (error) {
      failure = error;
    }
    const outcomes = artifactMaterializationRetirements(failure);
    expect(outcomes.retirements).toHaveLength(1);
    await expect(outcomes.retirements[0]!.retirement).rejects.toMatchObject({ errors: [primary, cleanup] });
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('releases ordinary scopes and preserves their original errors', () => {
    const release = vi.fn();
    finishArtifactMaterializationScope(null, release);
    const primary = new Error('ordinary preparation failure');
    expect(() => finishArtifactMaterializationScope({ error: primary }, release)).toThrow(primary);
    expect(release).toHaveBeenCalledTimes(2);
  });
});
