import { describe, expect, it } from 'vitest';
import {
  WINDOWS_OFFICE_SANDBOX_CLEANUP_FAILED,
  WINDOWS_OFFICE_SANDBOX_ROLLBACK_FAILED,
  isWindowsOfficeSandboxCleanupFailure,
  isWindowsOfficeSandboxRollbackFailure,
} from './secure-native-files.js';

describe('Windows Office sandbox rollback failure boundary', () => {
  it('accepts only an Error carrying the exact native rollback code', () => {
    expect(isWindowsOfficeSandboxRollbackFailure(Object.assign(new Error('native rollback failed'), { code: WINDOWS_OFFICE_SANDBOX_ROLLBACK_FAILED }))).toBe(
      true,
    );
    expect(isWindowsOfficeSandboxRollbackFailure(Object.assign(new Error('different failure'), { code: 'WINDOWS_OFFICE_SANDBOX_INVALID' }))).toBe(false);
    expect(isWindowsOfficeSandboxRollbackFailure({ code: WINDOWS_OFFICE_SANDBOX_ROLLBACK_FAILED })).toBe(false);
  });
});

describe('Windows Office sandbox cleanup failure boundary', () => {
  it('accepts only an Error carrying the exact native cleanup code', () => {
    expect(isWindowsOfficeSandboxCleanupFailure(Object.assign(new Error('native cleanup failed'), { code: WINDOWS_OFFICE_SANDBOX_CLEANUP_FAILED }))).toBe(true);
    expect(isWindowsOfficeSandboxCleanupFailure(Object.assign(new Error('different failure'), { code: 'WINDOWS_OFFICE_SANDBOX_INVALID' }))).toBe(false);
    expect(isWindowsOfficeSandboxCleanupFailure({ code: WINDOWS_OFFICE_SANDBOX_CLEANUP_FAILED })).toBe(false);
  });
});
