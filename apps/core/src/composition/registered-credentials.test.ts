import { describe, expect, it, vi } from 'vitest';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { RegisteredSecureCredentialStore } from './registered-credentials.js';

describe('RegisteredSecureCredentialStore', () => {
  it('records only credentials that were actually created', async () => {
    const inner = new InMemorySecureCredentialStore();
    const record = vi.fn();
    const store = new RegisteredSecureCredentialStore(inner, {
      recordCredentialAccount: record,
      forgetCredentialAccount: vi.fn(),
    });

    await store.create('service', 'account', 'secret');

    expect(record).toHaveBeenCalledWith('service', 'account');
    await expect(store.read('service', 'account')).resolves.toBe('secret');
  });

  it('rolls the Keychain item back when its account cannot be registered', async () => {
    const inner = new InMemorySecureCredentialStore();
    const store = new RegisteredSecureCredentialStore(inner, {
      recordCredentialAccount: () => {
        throw new Error('registry unavailable');
      },
      forgetCredentialAccount: vi.fn(),
    });

    await expect(store.create('service', 'account', 'secret')).rejects.toThrow(
      'registry unavailable',
    );
    await expect(inner.read('service', 'account')).resolves.toBeNull();
  });
});
