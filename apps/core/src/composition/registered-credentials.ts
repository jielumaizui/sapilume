import type { SecureCredentialStore } from '../platform/platform-adapter.js';

export interface CredentialAccountRegistry {
  listCredentialAccounts(): Array<{ service: string; account: string }>;
  recordCredentialAccount(service: string, account: string): void;
  forgetCredentialAccount(service: string, account: string): void;
}

/**
 * Keeps non-secret platform credential account references durable beside the data
 * directory. The registry entry is a creation intent: it is persisted before the
 * native create so a process exit can never leave an unenumerable credential.
 */
export class RegisteredSecureCredentialStore implements SecureCredentialStore {
  constructor(
    private readonly inner: SecureCredentialStore,
    private readonly registry: CredentialAccountRegistry,
  ) {}

  read(service: string, account: string): Promise<string | null> {
    return this.inner.read(service, account);
  }

  isPresent(service: string, account: string): boolean {
    return this.inner.isPresent?.(service, account) ?? false;
  }

  listCredentialAccounts(): Array<{ service: string; account: string }> {
    return this.registry.listCredentialAccounts();
  }

  async create(service: string, account: string, secret: string): Promise<void> {
    this.registry.recordCredentialAccount(service, account);
    try {
      await this.inner.create(service, account, secret);
    } catch (createError) {
      try {
        this.registry.forgetCredentialAccount(service, account);
      } catch (intentCleanupError) {
        throw new AggregateError([createError, intentCleanupError], 'CREDENTIAL_CREATE_FAILED_AND_INTENT_CLEANUP_FAILED');
      }
      throw createError;
    }
  }

  async delete(service: string, account: string): Promise<void> {
    await this.inner.delete(service, account);
    // A stale registry entry is safe (a later uninstall repeats an idempotent
    // delete), but callers still learn that registry persistence failed.
    this.registry.forgetCredentialAccount(service, account);
  }
}
