import { describe, expect, it, vi } from 'vitest';
import { macosRealKeychainPath, readMacosKeychainCredential } from './core-client.js';

describe('macOS Keychain bridge reader', () => {
  it('selects only the dedicated real-test Keychain and never an ambient login Keychain', () => {
    const root = '/private/tmp/sapilume-macos-real-p509test1';
    const keychain = `${root}/isolated-test.keychain-db`;
    expect(macosRealKeychainPath({})).toBeNull();
    expect(
      macosRealKeychainPath({
        SAPILUME_MACOS_REAL_TESTS: '1',
        SAPILUME_MACOS_REAL_TEMP_ROOT: root,
        SAPILUME_MACOS_REAL_KEYCHAIN: keychain,
      }),
    ).toBe(keychain);
    expect(() => macosRealKeychainPath({ SAPILUME_MACOS_REAL_KEYCHAIN: keychain })).toThrow('isolated macOS-real Keychain scope is invalid');
    expect(() =>
      macosRealKeychainPath({
        SAPILUME_MACOS_REAL_TESTS: '1',
        SAPILUME_MACOS_REAL_TEMP_ROOT: root,
        SAPILUME_MACOS_REAL_KEYCHAIN: '/Users/owner/Library/Keychains/login.keychain-db',
      }),
    ).toThrow('isolated macOS-real Keychain scope is invalid');
  });

  it('uses the shared native owner and preserves missing credentials', async () => {
    const read = vi.fn(() => null);

    await expect(readMacosKeychainCredential('service', 'account', { read })).resolves.toBeNull();
    expect(read).toHaveBeenCalledWith('service', 'account');
  });

  it('keeps native read failures visible through the bridge contract', async () => {
    await expect(
      readMacosKeychainCredential('service', 'account', {
        read: () => {
          throw new Error('Keychain unavailable');
        },
      }),
    ).rejects.toMatchObject({
      code: 'CONNECTOR_BOOTSTRAP_CREDENTIAL_UNREADABLE',
    });
  });
});
