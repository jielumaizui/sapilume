import { describe, expect, it, vi } from 'vitest';
import { cleanupAndRethrow, runAllCleanups } from './resource-cleanup.js';

describe('resource cleanup', () => {
  it('attempts every cleanup and keeps the primary failure first', () => {
    const calls: string[] = [];
    const primary = new Error('primary');
    let failure: unknown;
    try {
      cleanupAndRethrow(primary, 'cleanup failed', [
        () => {
          calls.push('first');
          throw new Error('cleanup one');
        },
        () => calls.push('second'),
        () => {
          calls.push('third');
          throw new Error('cleanup three');
        },
      ]);
    } catch (error) {
      failure = error;
    }

    expect(calls).toEqual(['first', 'second', 'third']);
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toEqual([
      primary,
      expect.objectContaining({ message: 'cleanup one' }),
      expect.objectContaining({ message: 'cleanup three' }),
    ]);
  });

  it('rethrows the original object unchanged when cleanup succeeds', () => {
    const primary = new Error('primary');
    expect(() => cleanupAndRethrow(primary, 'unused', [vi.fn()])).toThrow(primary);
  });

  it('runs every standalone cleanup before reporting failures', () => {
    const calls: string[] = [];
    expect(() =>
      runAllCleanups('standalone cleanup failed', [
        () => {
          calls.push('first');
          throw new Error('one');
        },
        () => calls.push('second'),
      ]),
    ).toThrow(AggregateError);
    expect(calls).toEqual(['first', 'second']);
  });
});
