import { describe, expect, it } from 'vitest';
import { baselineDatabasePlatformPolicy, windowsDatabasePlatformPolicy } from './database-platform-policy.js';

interface GoldenCase {
  readonly name: string;
  readonly primary: boolean;
  readonly cleanupFailures: readonly number[];
  readonly expectedCalls: readonly string[];
  readonly expectedFailure: 'primary' | `cleanup-${number}` | 'none';
}

const primary = new Error('primary');

function exercise(
  policy: typeof baselineDatabasePlatformPolicy | typeof windowsDatabasePlatformPolicy,
  input: GoldenCase,
): { readonly calls: readonly string[]; readonly failure: unknown } {
  const calls: string[] = [];
  const cleanupErrors = [new Error('cleanup-0'), new Error('cleanup-1'), new Error('cleanup-2')];
  let failure: unknown;
  try {
    policy.settleOperation({
      failed: input.primary,
      primary: input.primary ? primary : undefined,
      cleanups: cleanupErrors.map((error, index) => () => {
        calls.push(`cleanup-${index}`);
        if (input.cleanupFailures.includes(index)) throw error;
      }),
    });
  } catch (error) {
    failure = error;
  }
  return { calls, failure };
}

/**
 * Golden copy of the d0dd recovery reference's sequential `finally` contract.
 * A cleanup failure replaces the body failure and prevents later cleanup work.
 */
describe('non-Windows backup/restore recovery-reference cleanup truth table', () => {
  const cases: readonly GoldenCase[] = [
    {
      name: 'successful body and successful cleanup',
      primary: false,
      cleanupFailures: [],
      expectedCalls: ['cleanup-0', 'cleanup-1', 'cleanup-2'],
      expectedFailure: 'none',
    },
    {
      name: 'failed body and successful cleanup',
      primary: true,
      cleanupFailures: [],
      expectedCalls: ['cleanup-0', 'cleanup-1', 'cleanup-2'],
      expectedFailure: 'primary',
    },
    {
      name: 'first cleanup replaces the body failure and stops the chain',
      primary: true,
      cleanupFailures: [0, 2],
      expectedCalls: ['cleanup-0'],
      expectedFailure: 'cleanup-0',
    },
    {
      name: 'later cleanup replaces the body failure after earlier cleanup succeeds',
      primary: true,
      cleanupFailures: [1],
      expectedCalls: ['cleanup-0', 'cleanup-1'],
      expectedFailure: 'cleanup-1',
    },
    {
      name: 'cleanup failure becomes the result of an otherwise successful body',
      primary: false,
      cleanupFailures: [2],
      expectedCalls: ['cleanup-0', 'cleanup-1', 'cleanup-2'],
      expectedFailure: 'cleanup-2',
    },
  ];

  for (const input of cases) {
    it(input.name, () => {
      const result = exercise(baselineDatabasePlatformPolicy, input);
      expect(result.calls).toEqual(input.expectedCalls);
      if (input.expectedFailure === 'none') expect(result.failure).toBeUndefined();
      else if (input.expectedFailure === 'primary') expect(result.failure).toBe(primary);
      else expect((result.failure as Error).message).toBe(input.expectedFailure);
    });
  }

  it('keeps Windows primary first and attempts every independent cleanup', () => {
    const result = exercise(windowsDatabasePlatformPolicy, {
      name: 'Windows all-attempt',
      primary: true,
      cleanupFailures: [0, 2],
      expectedCalls: ['cleanup-0', 'cleanup-1', 'cleanup-2'],
      expectedFailure: 'primary',
    });
    expect(result.calls).toEqual(['cleanup-0', 'cleanup-1', 'cleanup-2']);
    expect(result.failure).toBeInstanceOf(AggregateError);
    expect((result.failure as AggregateError).errors.map((error) => (error as Error).message)).toEqual(['primary', 'cleanup-0', 'cleanup-2']);
  });
});
