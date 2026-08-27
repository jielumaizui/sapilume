import { describe, expect, it, vi } from 'vitest';
import { baselineResourceCleanupPolicy, resourceCleanupPolicyFor, windowsResourceCleanupPolicy } from './resource-cleanup.js';

describe('resource cleanup platform policy', () => {
  it('preserves the baseline sequential order and first cleanup failure', () => {
    const failure = new Error('FIRST_CLEANUP_FAILED');
    const later = vi.fn();

    expect(() =>
      baselineResourceCleanupPolicy.run('unused', [
        () => undefined,
        () => {
          throw failure;
        },
        later,
      ]),
    ).toThrow(failure);
    expect(later).not.toHaveBeenCalled();
  });

  it('preserves baseline finally semantics where cleanup failure replaces the primary failure', () => {
    const primary = new Error('PRIMARY_FAILED');
    const cleanup = new Error('CLEANUP_FAILED');

    expect(() =>
      baselineResourceCleanupPolicy.rethrow(primary, 'unused', [
        () => {
          throw cleanup;
        },
      ]),
    ).toThrow(cleanup);
  });

  it('keeps the primary Windows failure first while attempting every cleanup', () => {
    const primary = new Error('PRIMARY_FAILED');
    const first = new Error('FIRST_CLEANUP_FAILED');
    const later = vi.fn();
    let thrown: unknown;

    try {
      windowsResourceCleanupPolicy.rethrow(primary, 'cleanup incomplete', [
        () => {
          throw first;
        },
        later,
      ]);
    } catch (error) {
      thrown = error;
    }

    expect(later).toHaveBeenCalledOnce();
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toEqual([primary, first]);
  });

  it('selects Windows cleanup only for Windows platform names', () => {
    expect(resourceCleanupPolicyFor('darwin')).toBe(baselineResourceCleanupPolicy);
    expect(resourceCleanupPolicyFor('linux')).toBe(baselineResourceCleanupPolicy);
    expect(resourceCleanupPolicyFor('windows')).toBe(windowsResourceCleanupPolicy);
    expect(resourceCleanupPolicyFor('win32')).toBe(windowsResourceCleanupPolicy);
  });
});
