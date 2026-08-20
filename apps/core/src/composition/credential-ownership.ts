import { randomBytes } from 'node:crypto';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import type { CredentialAccountRegistry } from './registered-credentials.js';

export interface CredentialOwnershipRegistry extends CredentialAccountRegistry {
  listCredentialAccounts(): Array<{ service: string; account: string }>;
}

export interface OwnedBootstrapCredential {
  readonly secret: string;
  readonly created: boolean;
}

function newCredentialSecret(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Establishes the one path-derived bootstrap credential owned by this data
 * directory. Clean global runtime has no installation-id compatibility path.
 */
export async function ensureOwnedBootstrapCredential(input: {
  credentials: SecureCredentialStore;
  registry: CredentialOwnershipRegistry;
  service: string;
  scopedAccount: string;
}): Promise<OwnedBootstrapCredential> {
  let secret = await input.credentials.read(input.service, input.scopedAccount);
  let created = false;
  if (secret !== null && secret.length < 32) {
    throw new Error('BOOTSTRAP_CREDENTIAL_INVALID');
  }
  if (secret === null) {
    secret = newCredentialSecret();
    await input.credentials.create(input.service, input.scopedAccount, secret);
    created = true;
  }
  input.registry.recordCredentialAccount(input.service, input.scopedAccount);
  return { secret, created };
}

/** Activation consumes an already-materialized store ref; it never repairs or creates one. */
export async function requireOwnedBootstrapCredential(input: {
  credentials: SecureCredentialStore;
  registry: CredentialOwnershipRegistry;
  service: string;
  scopedAccount: string;
}): Promise<string> {
  if (!input.registry.listCredentialAccounts().some(
    ({ service, account }) => service === input.service && account === input.scopedAccount,
  )) throw new Error('BOOTSTRAP_CREDENTIAL_REFERENCE_ABSENT');
  const secret = await input.credentials.read(input.service, input.scopedAccount);
  if (secret === null || secret.length < 32) throw new Error('BOOTSTRAP_CREDENTIAL_INVALID');
  return secret;
}
