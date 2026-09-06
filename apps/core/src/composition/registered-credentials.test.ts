import { describe, expect, it, vi } from 'vitest';
import { InMemorySecureCredentialStore, type SecureCredentialStore } from '../platform/platform-adapter.js';
import { type CredentialAccountRegistry, RegisteredSecureCredentialStore } from './registered-credentials.js';

class MemoryCredentialAccountRegistry implements CredentialAccountRegistry {
  private readonly entries = new Map<string, { service: string; account: string }>();

  listCredentialAccounts(): Array<{ service: string; account: string }> {
    return [...this.entries.values()];
  }

  recordCredentialAccount(service: string, account: string): void {
    this.entries.set(`${service}\u0000${account}`, { service, account });
  }

  forgetCredentialAccount(service: string, account: string): void {
    this.entries.delete(`${service}\u0000${account}`);
  }
}

describe('RegisteredSecureCredentialStore', () => {
  it('persists the exact creation intent before entering the native store', async () => {
    const inner = new InMemorySecureCredentialStore();
    const registry = new MemoryCredentialAccountRegistry();
    const create = vi.spyOn(inner, 'create').mockImplementation(async (service, account, secret) => {
      expect(registry.listCredentialAccounts()).toEqual([{ service, account }]);
      create.mockRestore();
      await inner.create(service, account, secret);
    });
    const store = new RegisteredSecureCredentialStore(inner, registry);

    await store.create('service', 'account', 'secret');

    expect(registry.listCredentialAccounts()).toEqual([{ service: 'service', account: 'account' }]);
    await expect(store.read('service', 'account')).resolves.toBe('secret');
  });

  it('does not enter native create or depend on native rollback when the durable intent cannot be recorded', async () => {
    const inner: SecureCredentialStore = {
      read: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockRejectedValue(new Error('must not create')),
      delete: vi.fn().mockRejectedValue(new Error('must not delete')),
    };
    const store = new RegisteredSecureCredentialStore(inner, {
      listCredentialAccounts: () => [],
      recordCredentialAccount: () => {
        throw new Error('registry unavailable');
      },
      forgetCredentialAccount: vi.fn(),
    });

    await expect(store.create('service', 'account', 'secret')).rejects.toThrow('registry unavailable');
    expect(inner.create).not.toHaveBeenCalled();
    expect(inner.delete).not.toHaveBeenCalled();
  });

  it('rolls back the durable intent when native creation fails normally', async () => {
    const registry = new MemoryCredentialAccountRegistry();
    const createError = new Error('native create failed');
    const store = new RegisteredSecureCredentialStore(
      {
        read: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockRejectedValue(createError),
        delete: vi.fn().mockResolvedValue(undefined),
      },
      registry,
    );

    await expect(store.create('service', 'account', 'secret')).rejects.toBe(createError);
    expect(registry.listCredentialAccounts()).toEqual([]);
  });

  it('preserves native-create and intent-cleanup failures in order', async () => {
    const createError = new Error('native create failed');
    const cleanupError = new Error('intent cleanup failed');
    const registry: CredentialAccountRegistry = {
      listCredentialAccounts: () => [{ service: 'service', account: 'account' }],
      recordCredentialAccount: vi.fn(),
      forgetCredentialAccount: () => {
        throw cleanupError;
      },
    };
    const store = new RegisteredSecureCredentialStore(
      {
        read: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockRejectedValue(createError),
        delete: vi.fn().mockResolvedValue(undefined),
      },
      registry,
    );

    await expect(store.create('service', 'account', 'secret')).rejects.toSatisfy(
      (error: unknown) => error instanceof AggregateError && error.errors[0] === createError && error.errors[1] === cleanupError,
    );
    expect(store.listCredentialAccounts()).toEqual([{ service: 'service', account: 'account' }]);
  });

  it('lets a restarted owner enumerate and clean a credential created after its durable intent', async () => {
    const inner = new InMemorySecureCredentialStore();
    const registry = new MemoryCredentialAccountRegistry();
    const firstProcess = new RegisteredSecureCredentialStore(inner, registry);
    await firstProcess.create('model-service', 'random-profile-version-account', 'secret');

    const restartedProcess = new RegisteredSecureCredentialStore(inner, registry);
    for (const { service, account } of restartedProcess.listCredentialAccounts()) {
      await restartedProcess.delete(service, account);
    }

    await expect(inner.read('model-service', 'random-profile-version-account')).resolves.toBeNull();
    expect(registry.listCredentialAccounts()).toEqual([]);
  });
});
