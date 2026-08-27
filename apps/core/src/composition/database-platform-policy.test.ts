import { describe, expect, it, vi } from 'vitest';
import { baselineDatabasePlatformPolicy, databasePlatformPolicyFor, windowsDatabasePlatformPolicy } from './database-platform-policy.js';

describe('database platform policy', () => {
  it('keeps every non-Windows opener on the exact baseline owner', () => {
    expect(databasePlatformPolicyFor('darwin')).toBe(baselineDatabasePlatformPolicy);
    expect(databasePlatformPolicyFor('linux')).toBe(baselineDatabasePlatformPolicy);
    expect(databasePlatformPolicyFor('fake')).toBe(baselineDatabasePlatformPolicy);
  });

  it('selects the sole Windows writer, readonly and transient owner set', () => {
    expect(databasePlatformPolicyFor('win32')).toBe(windowsDatabasePlatformPolicy);
    expect(databasePlatformPolicyFor('windows')).toBe(windowsDatabasePlatformPolicy);
    expect(Object.isFrozen(windowsDatabasePlatformPolicy)).toBe(true);
  });

  it('routes backup resource observation only through the Windows snapshot port', async () => {
    const backup = vi.fn(async () => undefined);
    const onProgress = vi.fn();
    const onResourceUsage = vi.fn();
    const input = { database: { backup }, destinationPath: 'snapshot.db', onProgress, onResourceUsage };

    await windowsDatabasePlatformPolicy.backupSnapshot(input);
    expect(backup).toHaveBeenLastCalledWith('snapshot.db', onProgress, onResourceUsage);

    backup.mockClear();
    await baselineDatabasePlatformPolicy.backupSnapshot(input);
    expect(backup).toHaveBeenLastCalledWith('snapshot.db', onProgress);

    backup.mockClear();
    await baselineDatabasePlatformPolicy.backupSnapshot({ ...input, onProgress: undefined });
    expect(backup).toHaveBeenLastCalledWith('snapshot.db');
  });

  it('preserves the baseline validation close and cleanup replacement order', () => {
    const primary = new Error('validation failed');
    const closeFailure = new Error('close failed');
    const cleanupFailure = new Error('physical cleanup failed');
    const calls: string[] = [];

    let caught: unknown;
    try {
      baselineDatabasePlatformPolicy.rethrowValidationFailure({
        database: {
          close() {
            calls.push('close');
            throw closeFailure;
          },
        },
        primary,
        closeAttempted: false,
        failureCleanups: [
          () => {
            calls.push('physical');
            throw cleanupFailure;
          },
        ],
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(cleanupFailure);
    expect(calls).toEqual(['close', 'physical']);
  });

  it('preserves the baseline close failure when physical cleanup succeeds', () => {
    const primary = new Error('validation failed');
    const closeFailure = new Error('close failed');
    const calls: string[] = [];

    let caught: unknown;
    try {
      baselineDatabasePlatformPolicy.rethrowValidationFailure({
        database: {
          close() {
            calls.push('close');
            throw closeFailure;
          },
        },
        primary,
        closeAttempted: false,
        failureCleanups: [() => calls.push('physical')],
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(closeFailure);
    expect(calls).toEqual(['close', 'physical']);
  });

  it('preserves an already-attempted baseline close without retrying it', () => {
    const close = vi.fn();
    const cleanup = vi.fn();
    const primary = new Error('close failed');
    let caught: unknown;

    try {
      baselineDatabasePlatformPolicy.rethrowValidationFailure({
        database: { close },
        primary,
        closeAttempted: true,
        failureCleanups: [cleanup],
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(primary);
    expect(close).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('keeps the Windows validation primary first while attempting every cleanup', () => {
    const primary = new Error('validation failed');
    const closeFailure = new Error('close failed');
    const physicalFailure = new Error('physical cleanup failed');
    const siblingFailure = new Error('sibling cleanup failed');
    const calls: string[] = [];
    let caught: unknown;

    try {
      windowsDatabasePlatformPolicy.rethrowValidationFailure({
        database: {
          close() {
            calls.push('close');
            throw closeFailure;
          },
        },
        primary,
        closeAttempted: false,
        failureCleanups: [
          () => {
            calls.push('physical');
            throw physicalFailure;
          },
          () => {
            calls.push('sibling');
            throw siblingFailure;
          },
        ],
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AggregateError);
    expect((caught as AggregateError).errors).toEqual([primary, closeFailure, physicalFailure, siblingFailure]);
    expect(calls).toEqual(['close', 'physical', 'sibling']);
  });

  it('does not close a Windows validation database twice when close itself was the primary failure', () => {
    const close = vi.fn();
    const primary = new Error('close failed');

    expect(() =>
      windowsDatabasePlatformPolicy.rethrowValidationFailure({
        database: { close },
        primary,
        closeAttempted: true,
        failureCleanups: [],
      }),
    ).toThrow(primary);
    expect(close).not.toHaveBeenCalled();
  });
});
