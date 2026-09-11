import { beforeEach, describe, expect, it, vi } from 'vitest';

const nativeFailure = vi.hoisted(() => ({
  error: undefined as (Error & { code?: string }) | undefined,
}));

vi.mock('./secure-native-files.js', () => ({
  secureNativeFiles: {
    replaceOwnerOnlyFile() {
      throw nativeFailure.error;
    },
  },
}));

import { replaceOwnerOnlyUtf8RegularFileNoFollow } from './safe-files.js';

describe('connector native error boundary', () => {
  beforeEach(() => {
    nativeFailure.error = Object.assign(new Error('WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE: C:\\launcher.cjs (Windows error 5)'), {
      code: 'WINDOWS_OWNER_ONLY_DACL_UNAVAILABLE',
    });
  });

  it('preserves the native Windows error detail when owner-only publication fails', () => {
    expect(() => replaceOwnerOnlyUtf8RegularFileNoFollow('C:\\launcher.cjs', '// candidate launcher\n')).toThrow(/Windows error 5/u);
  });

  it.runIf(process.platform === 'win32')('retains both the primary native failure and its cleanup failure', () => {
    const cleanupError = new Error('temporary cleanup denied');
    const primary = Object.assign(new Error('write failed'), { code: 'CONNECTOR_PATH_WRITE_FAILED', cleanupError });
    nativeFailure.error = primary;
    expect(() => replaceOwnerOnlyUtf8RegularFileNoFollow('C:\\launcher.cjs', 'candidate')).toThrow(
      expect.objectContaining({ code: primary.code, cause: primary }),
    );
    expect(primary.cleanupError).toBe(cleanupError);
  });
});
