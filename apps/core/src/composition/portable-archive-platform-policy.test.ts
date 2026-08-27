import { describe, expect, it } from 'vitest';

import { baselinePortableArchivePlatformPolicy, createPortableArchivePlatformPolicy } from './portable-archive-platform-policy.js';

describe('PortableArchivePlatformPolicy', () => {
  it('selects the Windows continuation safeguards without changing baseline archive behavior', () => {
    const baseline = createPortableArchivePlatformPolicy('darwin', 'arm64');
    const windows = createPortableArchivePlatformPolicy('win32', 'x64');

    expect(baseline.producer).toEqual({ platform: 'darwin', arch: 'arm64' });
    expect(baseline.deferActiveScratchSweep).toBe(false);
    expect(baseline.strictCleanupReceipts).toBe(false);
    expect(baseline.databaseReplacementRequiresStoppedLifecycle).toBe(false);
    expect(windows.producer).toEqual({ platform: 'win32', arch: 'x64' });
    expect(windows.deferActiveScratchSweep).toBe(true);
    expect(windows.strictCleanupReceipts).toBe(true);
    expect(windows.databaseReplacementRequiresStoppedLifecycle).toBe(true);
    expect(windows.snapshot).not.toBe(baseline.snapshot);
    expect(windows.cancellation).not.toBe(baseline.cancellation);
    expect(windows.staging).not.toBe(baseline.staging);
    expect(windows.cleanup).not.toBe(baseline.cleanup);
  });

  it('rejects unsupported portable archive producer targets', () => {
    expect(() => createPortableArchivePlatformPolicy('linux', 'x64')).toThrow('PORTABLE_ARCHIVE_PLATFORM_UNSUPPORTED');
    expect(() => createPortableArchivePlatformPolicy('win32', 'ia32')).toThrow('PORTABLE_ARCHIVE_PLATFORM_UNSUPPORTED');
  });

  it('keeps baseline staging recovery path-based without invoking the Windows post-create identity seam', () => {
    let identityCalls = 0;
    let persistenceCalls = 0;

    baselinePortableArchivePlatformPolicy.staging.recordCreated({
      operationId: 'baseline',
      createdIdentity: () => {
        identityCalls += 1;
        throw new Error('WINDOWS_IDENTITY_SEAM_INVOKED');
      },
      operationStore: {
        recordStagingIdentity: () => {
          persistenceCalls += 1;
          return false;
        },
      },
      nowMs: 1,
      invalid: (detail) => new Error(detail),
    });

    expect(identityCalls).toBe(0);
    expect(persistenceCalls).toBe(0);
  });
});
