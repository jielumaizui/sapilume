import type { CredentialAccountRegistry } from './registered-credentials.js';
import type { InstallationLifecycleLockBaton } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

/** The lifecycle store is the only non-secret credential-reference registry. */
export class LifecycleCredentialRegistry implements CredentialAccountRegistry {
  constructor(
    private readonly store: InstallationLifecycleStore,
    private readonly baton: InstallationLifecycleLockBaton,
  ) {}

  listCredentialAccounts(): Array<{ service: string; account: string }> {
    return [...(this.store.read()?.coordinatorPayload.credentialRefs ?? [])];
  }

  recordCredentialAccount(service: string, account: string): void {
    this.update(service, account, true);
  }

  forgetCredentialAccount(service: string, account: string): void {
    this.update(service, account, false);
  }

  private update(service: string, account: string, present: boolean): void {
    const current = this.store.read();
    if (current === null) throw new Error('INSTALLATION_LIFECYCLE_STORE_ABSENT');
    const without = current.coordinatorPayload.credentialRefs.filter(
      (entry) => entry.service !== service || entry.account !== account,
    );
    const credentialRefs = present
      ? [...without, { service, account }].sort((left, right) =>
          compareUtf8(left.service, right.service) || compareUtf8(left.account, right.account))
      : without;
    if (credentialRefs.length === current.coordinatorPayload.credentialRefs.length
      && credentialRefs.every((entry, index) => {
        const existing = current.coordinatorPayload.credentialRefs[index];
        return existing?.service === entry.service && existing.account === entry.account;
      })) return;
    this.store.compareAndSwap(current.launcherControl.storeRevision, this.baton, (value) => ({
      ...value,
      launcherControl: { ...value.launcherControl, storeRevision: value.launcherControl.storeRevision + 1 },
      coordinatorPayload: { ...value.coordinatorPayload, credentialRefs },
    }));
  }
}
