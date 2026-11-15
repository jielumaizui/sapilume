import { readonlyDatabaseOpenerFor } from './readonly-database-platform-policy.js';
import { describe, expect, it, vi } from 'vitest';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { DatabaseIntegrityChildUnreapedError } from '../adapters/sqlite/database-integrity.js';
import { BackupFileRetirementFailed } from './database-switch-contract.js';
import {
  baselineDatabasePlatformPolicy,
  macOSDatabasePlatformPolicy,
  databasePlatformPolicyFor,
  windowsDatabasePlatformPolicy,
} from './database-platform-policy.js';

describe('database platform policy', () => {
  it.each(['darwin', 'macos', 'linux', 'fake', 'windows', 'win32'])('shares the exact readonly opener for %s', (platform) => {
    expect(readonlyDatabaseOpenerFor(platform)).toBe(databasePlatformPolicyFor(platform).openReadonlyDatabase);
  });

  it('selects the macOS checkpoint owner and retains the baseline for other hosts', () => {
    expect(databasePlatformPolicyFor('darwin')).toBe(macOSDatabasePlatformPolicy);
    expect(databasePlatformPolicyFor('macos')).toBe(macOSDatabasePlatformPolicy);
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

  describe.each([
    ['baseline', baselineDatabasePlatformPolicy],
    ['macOS', macOSDatabasePlatformPolicy],
    ['Windows', windowsDatabasePlatformPolicy],
  ] as const)('%s validation retirement', (_name, policy) => {
    it('retains the exact live handle, path and primary error when close fails', () => {
      const primary = new Error('validation failed');
      const closeFailure = new Error('close failed');
      const close = vi.fn(() => {
        throw closeFailure;
      });
      const database = { isOpen: true, close } as unknown as SqliteDatabase;
      const cleanup = vi.fn();
      let caught: unknown;
      try {
        policy.rethrowValidationFailure({ database, databasePath: 'snapshot.db', primary, closeAttempted: false, failureCleanups: [cleanup] });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(BackupFileRetirementFailed);
      expect(caught).toMatchObject({ database, databasePath: 'snapshot.db', errors: [primary, closeFailure], databaseFileRollbackSafe: false });
      expect(close).toHaveBeenCalledOnce();
      expect(cleanup).not.toHaveBeenCalled();
      expect(policy.backupCleanupRetained(caught)).toBe(true);
    });

    it('keeps primary and close failures before every physical cleanup failure once the handle is closed', () => {
      const primary = new Error('validation failed');
      const closeFailure = new Error('close failed after closing');
      const physicalFailure = new Error('physical cleanup failed');
      const siblingFailure = new Error('sibling cleanup failed');
      const calls: string[] = [];
      const database = {
        isOpen: true,
        close(this: { isOpen: boolean }) {
          calls.push('close');
          this.isOpen = false;
          throw closeFailure;
        },
      } as unknown as SqliteDatabase;
      let caught: unknown;
      try {
        policy.rethrowValidationFailure({
          database,
          databasePath: 'snapshot.db',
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

    it.each([false, true])('does not retry an already-attempted close (still open: %s)', (isOpen) => {
      const close = vi.fn();
      const cleanup = vi.fn();
      const primary = new Error('close failed');
      const database = { isOpen, close } as unknown as SqliteDatabase;
      let caught: unknown;
      try {
        policy.rethrowValidationFailure({ database, databasePath: 'snapshot.db', primary, closeAttempted: true, failureCleanups: [cleanup] });
      } catch (error) {
        caught = error;
      }
      expect(close).not.toHaveBeenCalled();
      expect(cleanup).toHaveBeenCalledTimes(isOpen ? 0 : 1);
      if (isOpen) expect(caught).toMatchObject({ database, errors: [primary], databaseFileRollbackSafe: false });
      else expect(caught).toBe(primary);
    });

    it('keeps a closed snapshot file while its integrity reader is still unconfirmed', async () => {
      let settle!: () => void;
      const reader = new DatabaseIntegrityChildUnreapedError(
        'snapshot.db',
        7335,
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
      );
      const database = { isOpen: false, close: vi.fn() } as unknown as SqliteDatabase;
      const cleanup = vi.fn();
      expect(() =>
        policy.rethrowValidationFailure({ database, databasePath: 'snapshot.db', primary: reader, closeAttempted: true, failureCleanups: [cleanup] }),
      ).toThrow(reader);
      expect(cleanup).not.toHaveBeenCalled();
      settle();
      await reader.settlement;
    });
  });
});
