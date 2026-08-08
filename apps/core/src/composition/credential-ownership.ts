import { createHash, randomBytes } from 'node:crypto';
import { AGENT_BINDING_CREDENTIAL_SERVICE } from '@sapilume/contracts/connector-contract';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import type {
  AgentConnection,
  LocalAgentBinding,
  SupportedAgentType,
} from '../modules/user-control/user-control-contract.js';
import { PRIMARY_AGENT_INSTANCE_KEY } from '../modules/user-control/user-control-contract.js';
import type { CredentialAccountRegistry } from './registered-credentials.js';

export interface CredentialOwnershipRegistry extends CredentialAccountRegistry {
  listCredentialAccounts(): Array<{ service: string; account: string }>;
}

export interface BindingCredentialOwner {
  listAgentConnections(): AgentConnection[];
  getActiveLocalAgentBinding(agentRegistrationId: string): LocalAgentBinding | null;
  replaceLocalAgentBindingCredential(
    bindingId: string,
    keychainAccount: string,
    secretHash: string,
  ): void;
}

export interface OwnedBootstrapCredential {
  readonly secret: string;
  readonly created: boolean;
}

function secretHash(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

function newCredentialSecret(): string {
  return randomBytes(32).toString('base64url');
}

async function deleteEveryCredential(
  credentials: SecureCredentialStore,
  accounts: Array<{ service: string; account: string }>,
  message: string,
): Promise<void> {
  const failures: unknown[] = [];
  for (const { service, account } of accounts) {
    try {
      await credentials.delete(service, account);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, message);
  }
}

/**
 * Moves a bootstrap secret from the historical installationId account to a
 * path-derived account, then removes every obsolete account owned by this
 * data directory. The new account is established before the old one is
 * touched, so a failed migration never removes the only usable credential.
 */
export async function ensureOwnedBootstrapCredential(input: {
  credentials: SecureCredentialStore;
  registry: CredentialOwnershipRegistry;
  service: string;
  scopedAccount: string;
  legacyInstallationAccount: string;
}): Promise<OwnedBootstrapCredential> {
  const existing = await input.credentials.read(input.service, input.scopedAccount);
  const legacy =
    input.legacyInstallationAccount === input.scopedAccount
      ? null
      : await input.credentials.read(input.service, input.legacyInstallationAccount);
  let secret = existing;
  let created = false;
  if (secret !== null && secret.length < 32) {
    throw new Error('BOOTSTRAP_CREDENTIAL_INVALID');
  }
  if (secret === null) {
    secret = legacy !== null && legacy.length >= 32 ? legacy : newCredentialSecret();
    await input.credentials.create(input.service, input.scopedAccount, secret);
    created = true;
  }
  input.registry.recordCredentialAccount(input.service, input.scopedAccount);

  const obsolete = new Map<string, { service: string; account: string }>();
  if (legacy !== null) {
    obsolete.set(input.legacyInstallationAccount, {
      service: input.service,
      account: input.legacyInstallationAccount,
    });
  }
  for (const entry of input.registry.listCredentialAccounts()) {
    if (entry.service === input.service && entry.account !== input.scopedAccount) {
      obsolete.set(entry.account, entry);
    }
  }
  await deleteEveryCredential(
    input.credentials,
    [...obsolete.values()],
    `obsolete ${input.service} credentials could not all be removed`,
  );
  return { secret, created };
}

/**
 * Refactors Binding accounts from random registration IDs to deterministic
 * data-directory/Agent identities. SQLite changes only after the replacement
 * secret exists; an SQLite failure removes that replacement again.
 */
export async function migrateBindingCredentialOwnership(input: {
  credentials: SecureCredentialStore;
  registry: CredentialOwnershipRegistry;
  owner: BindingCredentialOwner;
  accountForAgent: (agentType: SupportedAgentType) => string;
}): Promise<void> {
  const activeAccounts = new Set<string>();
  const cleanupFailures: unknown[] = [];
  for (const connection of input.owner.listAgentConnections()) {
    if (connection.agentInstanceKey !== PRIMARY_AGENT_INSTANCE_KEY) {
      continue;
    }
    const binding = input.owner.getActiveLocalAgentBinding(connection.agentRegistrationId);
    if (binding === null) {
      continue;
    }
    const expectedAccount = input.accountForAgent(connection.agentType);
    activeAccounts.add(expectedAccount);
    input.registry.recordCredentialAccount(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      binding.keychainAccount,
    );
    if (binding.keychainAccount === expectedAccount) {
      input.registry.recordCredentialAccount(
        AGENT_BINDING_CREDENTIAL_SERVICE,
        expectedAccount,
      );
      continue;
    }

    const oldSecret = await input.credentials.read(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      binding.keychainAccount,
    );
    const replacementSecret =
      oldSecret !== null && secretHash(oldSecret) === binding.secretHash
        ? oldSecret
        : newCredentialSecret();

    // The deterministic account is Sapilume-owned. Clearing an abandoned
    // pre-commit copy makes retries converge on the current binding secret.
    await input.credentials.delete(AGENT_BINDING_CREDENTIAL_SERVICE, expectedAccount);
    await input.credentials.create(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      expectedAccount,
      replacementSecret,
    );
    try {
      input.owner.replaceLocalAgentBindingCredential(
        binding.bindingId,
        expectedAccount,
        secretHash(replacementSecret),
      );
    } catch (error) {
      try {
        await input.credentials.delete(AGENT_BINDING_CREDENTIAL_SERVICE, expectedAccount);
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          'binding credential migration and rollback both failed',
        );
      }
      throw error;
    }
    try {
      await input.credentials.delete(
        AGENT_BINDING_CREDENTIAL_SERVICE,
        binding.keychainAccount,
      );
    } catch {
      // SQLite already points at a proven replacement and the registry still
      // names the old item. The final reconciliation below retries it once
      // and reports a failure only if the orphan actually remains.
    }
  }

  for (const entry of input.registry.listCredentialAccounts()) {
    if (
      entry.service === AGENT_BINDING_CREDENTIAL_SERVICE &&
      !activeAccounts.has(entry.account)
    ) {
      try {
        await input.credentials.delete(entry.service, entry.account);
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
  }
  if (cleanupFailures.length > 0) {
    throw new AggregateError(
      cleanupFailures,
      'obsolete Binding credentials could not all be removed',
    );
  }
}
