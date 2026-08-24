import { describe, expect, it } from 'vitest';
import { FakePlatformAdapter, InMemorySecureCredentialStore } from './platform-adapter.js';

describe('SecureCredentialStore seam', () => {
  it('provides create-only credential semantics through the Fake Platform', async () => {
    const platform = new FakePlatformAdapter('/tmp/sapilume-test');

    expect(await platform.credentials.read('service', 'account')).toBeNull();
    await expect(new InMemorySecureCredentialStore().inspect('service', 'account')).resolves.toEqual({
      presence: 'ABSENT',
      accessPolicy: 'CURRENT',
    });
    await platform.credentials.create('service', 'account', 'secret');
    expect(await platform.credentials.read('service', 'account')).toBe('secret');
    await expect(platform.credentials.create('service', 'account', 'replacement')).rejects.toThrow('SECURE_CREDENTIAL_ALREADY_EXISTS');
    await platform.credentials.delete('service', 'account');
    expect(await platform.credentials.read('service', 'account')).toBeNull();
  });

  it('lets isolated process adapters share the same system credential boundary', async () => {
    const systemCredentials = new InMemorySecureCredentialStore();
    const corePlatform = new FakePlatformAdapter('/tmp/sapilume-test', systemCredentials);
    const launcherPlatform = new FakePlatformAdapter('/tmp/sapilume-test', systemCredentials);

    await corePlatform.credentials.create('service', 'account', 'secret');

    expect(await launcherPlatform.credentials.read('service', 'account')).toBe('secret');
  });
});
