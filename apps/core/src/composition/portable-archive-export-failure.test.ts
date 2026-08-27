import { describe, expect, it, vi } from 'vitest';
import { baselinePortableArchivePlatformPolicy, windowsPortableArchivePlatformPolicy } from './portable-archive-platform-policy.js';
import { settlePortableArchiveExportFailure } from './portable-archive-export-failure.js';

describe('portable archive export failure settlement', () => {
  it('preserves baseline relationship cleanup replacement and fail-fast order', async () => {
    const primary = new Error('EXPORT_FAILED');
    const relationship = new Error('RELATIONSHIP_CLOSE_FAILED');
    const later = vi.fn();

    await expect(
      settlePortableArchiveExportFailure({
        primary,
        platformPolicy: baselinePortableArchivePlatformPolicy,
        publishingStarted: false,
        relationshipCleanups: [
          () => {
            throw relationship;
          },
          later,
        ],
        transientCleanups: [later],
        recoverPublication: async () => null,
        failAndCleanup: later,
      }),
    ).rejects.toBe(relationship);
    expect(later).not.toHaveBeenCalled();
  });

  it('keeps baseline transient cleanup best-effort before rethrowing the export failure', async () => {
    const primary = new Error('EXPORT_FAILED');
    const failAndCleanup = vi.fn();

    await expect(
      settlePortableArchiveExportFailure({
        primary,
        platformPolicy: baselinePortableArchivePlatformPolicy,
        publishingStarted: false,
        relationshipCleanups: [],
        transientCleanups: [
          () => {
            throw new Error('TRANSIENT_CLEANUP_FAILED');
          },
        ],
        recoverPublication: async () => null,
        failAndCleanup,
      }),
    ).rejects.toBe(primary);
    expect(failAndCleanup).toHaveBeenCalledOnce();
  });

  it('attempts every Windows pre-publication cleanup and keeps the primary first', async () => {
    const primary = new Error('EXPORT_FAILED');
    const relationship = new Error('RELATIONSHIP_CLOSE_FAILED');
    const transient = new Error('TRANSIENT_CLEANUP_FAILED');
    const fail = new Error('FAIL_RECEIPT_FAILED');
    const later = vi.fn();
    let thrown: unknown;

    try {
      await settlePortableArchiveExportFailure({
        primary,
        platformPolicy: windowsPortableArchivePlatformPolicy,
        publishingStarted: false,
        relationshipCleanups: [
          () => {
            throw relationship;
          },
          later,
        ],
        transientCleanups: [
          () => {
            throw transient;
          },
        ],
        recoverPublication: async () => null,
        failAndCleanup: () => {
          throw fail;
        },
      });
    } catch (error) {
      thrown = error;
    }

    expect(later).toHaveBeenCalledOnce();
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toEqual([primary, relationship, transient, fail]);
  });

  it('returns a recovered Windows publication only after relationship cleanup succeeds', async () => {
    const recovered = { sha256: 'a'.repeat(64), bytes: 7 };

    await expect(
      settlePortableArchiveExportFailure({
        primary: new Error('EXPORT_FAILED'),
        platformPolicy: windowsPortableArchivePlatformPolicy,
        publishingStarted: true,
        relationshipCleanups: [() => undefined],
        transientCleanups: [],
        recoverPublication: async () => recovered,
        failAndCleanup: vi.fn(),
      }),
    ).resolves.toEqual(recovered);
  });
});
