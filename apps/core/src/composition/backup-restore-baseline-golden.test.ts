import { describe, expect, it } from 'vitest';
import { baselineDatabasePlatformPolicy, windowsDatabasePlatformPolicy } from './database-platform-policy.js';

/** R07 replaces the old baseline finally behavior which discarded primary failures. */
describe.each([
  ['baseline', baselineDatabasePlatformPolicy],
  ['Windows', windowsDatabasePlatformPolicy],
] as const)('%s backup settlement truth table', (_name, policy) => {
  it.each([
    { primary: false, cleanupFailures: [] },
    { primary: true, cleanupFailures: [] },
    { primary: true, cleanupFailures: [0, 2] },
    { primary: true, cleanupFailures: [1] },
    { primary: false, cleanupFailures: [2] },
  ])('preserves causal failure and attempts all independent cleanup: $primary / $cleanupFailures', (input) => {
    const primary = new Error('primary');
    const cleanupErrors = [new Error('cleanup-0'), new Error('cleanup-1'), new Error('cleanup-2')];
    const calls: number[] = [];
    let failure: unknown;
    try {
      policy.settleOperation({
        failed: input.primary,
        primary: input.primary ? primary : undefined,
        cleanups: cleanupErrors.map((error, index) => () => {
          calls.push(index);
          if (input.cleanupFailures.includes(index)) throw error;
        }),
      });
    } catch (error) {
      failure = error;
    }
    expect(calls).toEqual([0, 1, 2]);
    const failures = [...(input.primary ? [primary] : []), ...input.cleanupFailures.map((index) => cleanupErrors[index])];
    if (failures.length === 0) expect(failure).toBeUndefined();
    else if (input.primary && input.cleanupFailures.length === 0) expect(failure).toBe(primary);
    else {
      expect(failure).toBeInstanceOf(AggregateError);
      expect((failure as AggregateError).errors).toEqual(failures);
    }
  });
});
