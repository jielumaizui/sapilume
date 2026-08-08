import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AGENT_BINDING_CREDENTIAL_SERVICE } from '@sapilume/contracts/connector-contract';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import type {
  AgentConnection,
  LocalAgentBinding,
} from '../modules/user-control/user-control-contract.js';
import { RegisteredSecureCredentialStore } from './registered-credentials.js';
import {
  ensureOwnedBootstrapCredential,
  migrateBindingCredentialOwnership,
  type BindingCredentialOwner,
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

function hash(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

function bindingOwner(
  initial: LocalAgentBinding,
  replace: (next: LocalAgentBinding) => void = () => undefined,
): BindingCredentialOwner & { current(): LocalAgentBinding } {
  let binding = initial;
  const connection: AgentConnection = {
    agentRegistrationId: initial.agentRegistrationId,
    agentType: 'codex',
    agentInstanceKey: 'primary',
    preference: 'enabled',
    defaultProjectId: null,
  };
  return {
    listAgentConnections: () => [connection],
    getActiveLocalAgentBinding: () => binding,
    replaceLocalAgentBindingCredential: (_bindingId, keychainAccount, secretHash) => {
      const next = { ...binding, keychainAccount, secretHash };
      replace(next);
      binding = next;
    },
    current: () => binding,
  };
}

describe('credential ownership migration', () => {
  it('moves bootstrap ownership before deleting the installationId account', async () => {
    const inner = new InMemorySecureCredentialStore();
    const registry = new MemoryOwnershipRegistry();
    const credentials = new RegisteredSecureCredentialStore(inner, registry);
    const secret = 'legacy-bootstrap-secret-that-is-long-enough';
    await inner.create('bootstrap-service', 'installation-id', secret);
    registry.recordCredentialAccount('bootstrap-service', 'installation-id');

    const migrated = await ensureOwnedBootstrapCredential({
      credentials,
      registry,
      service: 'bootstrap-service',
      scopedAccount: 'path-derived-account',
      legacyInstallationAccount: 'installation-id',
    });

    expect(migrated).toEqual({ secret, created: true });
    expect(await inner.read('bootstrap-service', 'path-derived-account')).toBe(secret);
    expect(await inner.read('bootstrap-service', 'installation-id')).toBeNull();
    expect(registry.listCredentialAccounts()).toEqual([
      { service: 'bootstrap-service', account: 'path-derived-account' },
    ]);
    await expect(
      ensureOwnedBootstrapCredential({
        credentials,
        registry,
        service: 'bootstrap-service',
        scopedAccount: 'path-derived-account',
        legacyInstallationAccount: 'installation-id',
      }),
    ).resolves.toEqual({ secret, created: false });
  });

  it('moves an active Binding and removes every obsolete registered account', async () => {
    const inner = new InMemorySecureCredentialStore();
    const registry = new MemoryOwnershipRegistry();
    const credentials = new RegisteredSecureCredentialStore(inner, registry);
    const secret = 'binding-secret-that-is-long-enough';
    await inner.create(AGENT_BINDING_CREDENTIAL_SERVICE, 'binding-random-id', secret);
    await inner.create(AGENT_BINDING_CREDENTIAL_SERVICE, 'binding-stale-id', 'stale-secret');
    registry.recordCredentialAccount(AGENT_BINDING_CREDENTIAL_SERVICE, 'binding-random-id');
    registry.recordCredentialAccount(AGENT_BINDING_CREDENTIAL_SERVICE, 'binding-stale-id');
    const owner = bindingOwner({
      bindingId: 'binding-1',
      agentRegistrationId: 'registration-1',
      agentInstallationId: 'codex-installation-1',
      keychainAccount: 'binding-random-id',
      secretHash: hash(secret),
      observedPluginDefinitionDigest: null,
      status: 'active',
    });

    await migrateBindingCredentialOwnership({
      credentials,
      registry,
      owner,
      accountForAgent: () => 'path-derived-codex-account',
    });

    expect(owner.current()).toMatchObject({
      keychainAccount: 'path-derived-codex-account',
      secretHash: hash(secret),
    });
    expect(await inner.read(AGENT_BINDING_CREDENTIAL_SERVICE, 'path-derived-codex-account'))
      .toBe(secret);
    expect(await inner.read(AGENT_BINDING_CREDENTIAL_SERVICE, 'binding-random-id')).toBeNull();
    expect(await inner.read(AGENT_BINDING_CREDENTIAL_SERVICE, 'binding-stale-id')).toBeNull();
    expect(registry.listCredentialAccounts()).toEqual([
      {
        service: AGENT_BINDING_CREDENTIAL_SERVICE,
        account: 'path-derived-codex-account',
      },
    ]);
  });

  it('rolls back the replacement Keychain item when SQLite ownership cannot move', async () => {
    const inner = new InMemorySecureCredentialStore();
    const registry = new MemoryOwnershipRegistry();
    const credentials = new RegisteredSecureCredentialStore(inner, registry);
    const secret = 'binding-secret-that-is-long-enough';
    await inner.create(AGENT_BINDING_CREDENTIAL_SERVICE, 'binding-random-id', secret);
    registry.recordCredentialAccount(AGENT_BINDING_CREDENTIAL_SERVICE, 'binding-random-id');
    const owner = bindingOwner(
      {
        bindingId: 'binding-1',
        agentRegistrationId: 'registration-1',
        agentInstallationId: 'codex-installation-1',
        keychainAccount: 'binding-random-id',
        secretHash: hash(secret),
        observedPluginDefinitionDigest: null,
        status: 'active',
      },
      () => {
        throw new Error('sqlite update rejected');
      },
    );

    await expect(
      migrateBindingCredentialOwnership({
        credentials,
        registry,
        owner,
        accountForAgent: () => 'path-derived-codex-account',
      }),
    ).rejects.toThrow('sqlite update rejected');
    expect(await inner.read(AGENT_BINDING_CREDENTIAL_SERVICE, 'path-derived-codex-account'))
      .toBeNull();
    expect(await inner.read(AGENT_BINDING_CREDENTIAL_SERVICE, 'binding-random-id')).toBe(secret);
  });
});
