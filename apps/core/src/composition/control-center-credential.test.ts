import { describe, expect, it } from 'vitest';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import {
  CONTROL_CENTER_BOOTSTRAP_SERVICE,
  ensureBootstrapCredential,
} from './control-center-credential.js';

describe('Control Center credential lifecycle', () => {
  it('creates one strong credential and then reuses the same secure-store item', async () => {
    const store = new InMemorySecureCredentialStore();

    const created = await ensureBootstrapCredential(store, 'installation-1');
    const reused = await ensureBootstrapCredential(store, 'installation-1');

    expect(created.created).toBe(true);
    expect(created.secret.length).toBeGreaterThanOrEqual(32);
    expect(reused).toEqual({ secret: created.secret, created: false });
  });

  it('fails on an existing invalid credential instead of treating it as missing', async () => {
    const store = new InMemorySecureCredentialStore();
    await store.create(CONTROL_CENTER_BOOTSTRAP_SERVICE, 'installation-1', '');

    await expect(ensureBootstrapCredential(store, 'installation-1')).rejects.toThrow(
      'CONTROL_CENTER_BOOTSTRAP_CREDENTIAL_INVALID',
    );
    expect(
      await store.read(CONTROL_CENTER_BOOTSTRAP_SERVICE, 'installation-1'),
    ).toBe('');
  });
});
