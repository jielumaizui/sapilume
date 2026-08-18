import type { SecureCredentialStore } from '../platform/platform-adapter.js';

export interface CredentialAccountRegistry {
  recordCredentialAccount(service: string, account: string): void;
  forgetCredentialAccount(service: string, account: string): void;
}

/**
 * Keeps non-secret platform credential account references durable beside the data
 * directory. A credential is never reported as created unless both native store
 * and the registry commit; on registry failure the new credential item is
 * removed again.
 */
export class RegisteredSecureCredentialStore implements SecureCredentialStore {
  constructor(
    private readonly inner: SecureCredentialStore,
    private readonly registry: CredentialAccountRegistry,
  ) {}

  read(service: string, account: string): Promise<string | null> {
    return this.inner.read(service, account);
  }

  async create(service: string, account: string, secret: string): Promise<void> {
    await this.inner.create(service, account, secret);
    try {
      this.registry.recordCredentialAccount(service, account);
    } catch (error) {
      try {
        await this.inner.delete(service, account);
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          'CREDENTIAL_CREATED_BUT_REGISTRY_AND_ROLLBACK_FAILED',
        );
      }
      throw error;
    }
  }

  async delete(service: string, account: string): Promise<void> {
    await this.inner.delete(service, account);
    // A stale registry entry is safe (a later uninstall repeats an idempotent
    // delete), but callers still learn that registry persistence failed.
    this.registry.forgetCredentialAccount(service, account);
  }
}
