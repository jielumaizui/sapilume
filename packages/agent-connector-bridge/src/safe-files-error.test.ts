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
});
