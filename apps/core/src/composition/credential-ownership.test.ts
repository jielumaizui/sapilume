import { describe, expect, it } from 'vitest';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { RegisteredSecureCredentialStore } from './registered-credentials.js';
import {
  ensureOwnedBootstrapCredential,
  type CredentialOwnershipRegistry,
} from './credential-ownership.js';

class MemoryOwnershipRegistry implements CredentialOwnershipRegistry {
  private readonly entries = new Map<string, { service: string; account: string }>();

  recordCredentialAccount(service: string, account: string): void {
    this.entries.set(`${service}\u0000${account}`, { service, account });
  }

  forgetCredentialAccount(service: string, account: string): void {
    this.entries.delete(`${service}\u0000${account}`);
  }

  listCredentialAccounts(): Array<{ service: string; account: string }> {
    return [...this.entries.values()];
  }
}

describe('clean bootstrap credential ownership', () => {
  it('creates and reuses only the path-derived account', async () => {
    const registry = new MemoryOwnershipRegistry();
    const credentials = new RegisteredSecureCredentialStore(
      new InMemorySecureCredentialStore(),
      registry,
    );
    const input = {
      credentials,
      registry,
      service: 'bootstrap-service',
      scopedAccount: 'path-derived-account',
    };

    const created = await ensureOwnedBootstrapCredential(input);
    const reused = await ensureOwnedBootstrapCredential(input);

    expect(created.created).toBe(true);
    expect(created.secret.length).toBeGreaterThanOrEqual(32);
    expect(reused).toEqual({ secret: created.secret, created: false });
    expect(registry.listCredentialAccounts()).toEqual([
      { service: 'bootstrap-service', account: 'path-derived-account' },
    ]);
  });

  it('fails closed when the canonical account contains an invalid secret', async () => {
    const inner = new InMemorySecureCredentialStore();
    const registry = new MemoryOwnershipRegistry();
    const credentials = new RegisteredSecureCredentialStore(inner, registry);
    await inner.create('bootstrap-service', 'path-derived-account', 'short');

    await expect(ensureOwnedBootstrapCredential({
      credentials,
      registry,
      service: 'bootstrap-service',
      scopedAccount: 'path-derived-account',
    })).rejects.toThrow('BOOTSTRAP_CREDENTIAL_INVALID');
    expect(await inner.read('bootstrap-service', 'path-derived-account')).toBe('short');
  });
});
