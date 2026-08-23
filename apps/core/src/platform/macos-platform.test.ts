import { describe, expect, it } from 'vitest';
import { type MacosCredentialOwner, MacosSecureCredentialStore } from './macos-platform.js';

describe('macOS SecureCredentialStore adapter', () => {
  it('keeps create, read and delete on the shared native owner', async () => {
    const calls: unknown[][] = [];
    const owner: MacosCredentialOwner = {
      create: (...values) => calls.push(['create', ...values]),
      read: (...values) => {
        calls.push(['read', ...values]);
        return 'top-secret';
      },
      delete: (...values) => calls.push(['delete', ...values]),
    };
    const store = new MacosSecureCredentialStore(owner);

    await store.create('service', 'account', 'top-secret');
    await expect(store.read('service', 'account')).resolves.toBe('top-secret');
    await store.delete('service', 'account');

    expect(calls).toEqual([
      ['create', 'service', 'account', 'top-secret'],
      ['read', 'service', 'account'],
      ['delete', 'service', 'account'],
    ]);
  });

  it('maps the native atomic duplicate result to create-only semantics', async () => {
    const owner: MacosCredentialOwner = {
      create: () => {
        throw Object.assign(new Error('duplicate'), { code: 'SECURE_CREDENTIAL_ALREADY_EXISTS' });
      },
      read: () => null,
      delete: () => undefined,
    };

    await expect(new MacosSecureCredentialStore(owner).create('service', 'account', 'secret')).rejects.toMatchObject({
      code: 'SECURE_CREDENTIAL_ALREADY_EXISTS',
    });
  });

  it('preserves native verification and mutation failures', async () => {
    const nativeFailure = Object.assign(new Error('Security.framework rejected the write'), { code: 'MACOS_KEYCHAIN_CREATE_FAILED' });
    const owner: MacosCredentialOwner = {
      create: () => {
        throw nativeFailure;
      },
      read: () => null,
      delete: () => undefined,
    };

    await expect(new MacosSecureCredentialStore(owner).create('service', 'account', 'secret')).rejects.toBe(nativeFailure);
  });

  it('does not turn an existing empty or whitespace-bearing credential into not-found', async () => {
    const outputs = ['', '  damaged value  '];
    const owner: MacosCredentialOwner = {
      create: () => undefined,
      read: () => outputs.shift() as string,
      delete: () => undefined,
    };
    const store = new MacosSecureCredentialStore(owner);

    await expect(store.read('service', 'empty')).resolves.toBe('');
    await expect(store.read('service', 'spaced')).resolves.toBe('  damaged value  ');
  });
});
