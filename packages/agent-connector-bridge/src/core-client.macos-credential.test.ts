import { describe, expect, it, vi } from 'vitest';
import { readMacosKeychainCredential } from './core-client.js';

describe('macOS Keychain bridge reader', () => {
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
