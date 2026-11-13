/**
 * The single in-process admission owner for every online Core writer.
 * READ leases remain available during a short portable cut; an ALL lease is
 * reserved for a database-handle switch such as online SAPBK02 restore.
 */
export type ApplicationAdmission = 'READ' | 'MUTATION';
export type ApplicationAdmissionScope = ApplicationAdmission | 'ALL';

/**
 * An opaque, gate-issued capability for owner work that must complete inside
 * the exclusive operation which issued it. Object identity makes a copied
 * owner id insufficient to impersonate the exclusive request.
 */
export interface ApplicationExclusiveAdmission {
  readonly ownerId: string;
  readonly scope: ApplicationAdmissionScope;
}

export class ApplicationAdmissionGate {
  private admissionOpen: boolean;
  private readonly active = new Map<
    string,
    {
      admission: ApplicationAdmission;
      backupStatusWindow: ApplicationExclusiveAdmission | undefined;
    }
  >();
  private activeMutations = 0;
  private readonly pending = new Set<string>();
  private exclusive: {
    ownerId: string;
    scope: ApplicationAdmissionScope;
    admission: ApplicationExclusiveAdmission;
    backupStatusWindow: 'NOT_OPENED' | 'OPEN' | 'CLOSED';
  } | null = null;
  private openWaiters: Array<() => void> = [];
  private drainWaiters: Array<() => void> = [];

  constructor(
    initiallyOpen = true,
    private readonly onExclusiveRequested?: ((scope: ApplicationAdmissionScope) => void) | undefined,
  ) {
    this.admissionOpen = initiallyOpen;
  }

  open(): void {
    if (this.admissionOpen) return;
    this.admissionOpen = true;
    this.wakeOpenWaiters();
  }

  close(): void {
    this.admissionOpen = false;
  }

  async enter(
    leaseId: string,
    admission: ApplicationAdmission,
    signal?: AbortSignal,
    inheritedExclusive?: ApplicationExclusiveAdmission,
    purpose?: 'BACKUP_STATUS',
  ): Promise<void> {
    if (this.active.has(leaseId) || this.pending.has(leaseId)) {
      throw new Error('application admission lease already exists');
    }
    if (signal?.aborted) throw new ApplicationAdmissionCancelled('before-acquire');
    if (purpose === 'BACKUP_STATUS' && (admission !== 'READ' || inheritedExclusive !== undefined)) {
      throw new Error('backup status requires an ordinary read lease');
    }
    this.pending.add(leaseId);
    try {
      if (inheritedExclusive !== undefined && this.exclusive?.admission !== inheritedExclusive) {
        throw new Error('exclusive application admission is not active for this inherited lease');
      }
      while (
        !this.admissionOpen ||
        (this.exclusive !== null &&
          this.exclusive.admission !== inheritedExclusive &&
          this.blocks(this.exclusive.scope, admission) &&
          !(purpose === 'BACKUP_STATUS' && this.exclusive.scope === 'ALL' && this.exclusive.backupStatusWindow === 'OPEN'))
      ) {
        await this.waitUntilOpen(signal);
      }
      if (signal?.aborted) throw new ApplicationAdmissionCancelled('while-waiting');
      const backupStatusWindow =
        purpose === 'BACKUP_STATUS' && this.exclusive?.scope === 'ALL' && this.exclusive.backupStatusWindow === 'OPEN' ? this.exclusive.admission : undefined;
      this.active.set(leaseId, { admission, backupStatusWindow });
      if (admission === 'MUTATION') this.activeMutations += 1;
    } finally {
      this.pending.delete(leaseId);
    }
  }

  leave(leaseId: string): void {
    const active = this.active.get(leaseId);
    if (active === undefined) return;
    this.active.delete(leaseId);
    if (active.admission === 'MUTATION') this.activeMutations -= 1;
    const waiters = this.drainWaiters.splice(0);
    waiters.forEach((resolve) => {
      resolve();
    });
  }

  openBackupStatusWindow(admission: ApplicationExclusiveAdmission): void {
    const exclusive = this.requireBackupStatusOwner(admission);
    if (exclusive.backupStatusWindow !== 'NOT_OPENED') throw new Error('backup status window cannot reopen');
    exclusive.backupStatusWindow = 'OPEN';
    this.wakeOpenWaiters();
  }

  async closeBackupStatusWindow(admission: ApplicationExclusiveAdmission): Promise<void> {
    const exclusive = this.requireBackupStatusOwner(admission);
    if (exclusive.backupStatusWindow === 'NOT_OPENED') throw new Error('backup status window has not opened');
    // Close synchronously before the first wait, including repeated close calls.
    // Only the HTTP leases admitted by this window participate in this drain.
    exclusive.backupStatusWindow = 'CLOSED';
    while (this.hasBackupStatusLease(admission)) {
      await new Promise<void>((resolve) => this.drainWaiters.push(resolve));
    }
  }

  private hasBackupStatusLease(admission: ApplicationExclusiveAdmission): boolean {
    for (const active of this.active.values()) if (active.backupStatusWindow === admission) return true;
    return false;
  }

  private requireBackupStatusOwner(admission: ApplicationExclusiveAdmission): NonNullable<ApplicationAdmissionGate['exclusive']> {
    const exclusive = this.exclusive;
    if (exclusive?.admission !== admission || exclusive.scope !== 'ALL' || this.active.get(exclusive.ownerId)?.admission !== 'MUTATION') {
      throw new Error('backup status window requires the active ALL admission');
    }
    return exclusive;
  }

  private wakeOpenWaiters(): void {
    for (const resolve of this.openWaiters.splice(0)) resolve();
  }

  async runExclusive<T>(leaseId: string, scope: ApplicationAdmissionScope, operation: (admission: ApplicationExclusiveAdmission) => Promise<T>): Promise<T> {
    if (this.active.get(leaseId)?.admission !== 'MUTATION') {
      throw new Error('exclusive application admission requires a mutation lease');
    }
    if (this.exclusive !== null) {
      throw new Error('an exclusive application admission is already active');
    }
    const admission: ApplicationExclusiveAdmission = Object.freeze({ ownerId: leaseId, scope });
    this.exclusive = { ownerId: leaseId, scope, admission, backupStatusWindow: 'NOT_OPENED' };
    try {
      this.onExclusiveRequested?.(scope);
      for (;;) {
        const owner = this.active.get(leaseId);
        // No current capability is exposed until operation starts. Every
        // other active lease in the requested scope therefore blocks this cut.
        const blockers = scope === 'ALL' ? this.active.size - Number(owner !== undefined) : this.activeMutations - Number(owner?.admission === 'MUTATION');
        if (blockers === 0) {
          if (owner?.admission !== 'MUTATION') {
            throw new Error('exclusive application admission lost its mutation lease while draining');
          }
          break;
        }
        await new Promise<void>((resolve) => this.drainWaiters.push(resolve));
      }
      return await operation(admission);
    } finally {
      this.exclusive = null;
      this.wakeOpenWaiters();
    }
  }

  private blocks(scope: ApplicationAdmissionScope, admission: ApplicationAdmission): boolean {
    return scope === 'ALL' || admission === 'MUTATION';
  }

  private waitUntilOpen(signal: AbortSignal | undefined): Promise<void> {
    return new Promise<void>((resolveWait, rejectWait) => {
      let settled = false;
      const settle = (operation: () => void): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        operation();
      };
      const waiter = (): void => settle(resolveWait);
      const onAbort = (): void => {
        const index = this.openWaiters.indexOf(waiter);
        if (index >= 0) this.openWaiters.splice(index, 1);
        settle(() => rejectWait(new ApplicationAdmissionCancelled()));
      };
      this.openWaiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }
}

export class ApplicationAdmissionCancelled extends Error {
  readonly code = 'APPLICATION_ADMISSION_CANCELLED';

  constructor(stage: 'before-acquire' | 'while-waiting' | 'signal-after-release' = 'while-waiting') {
    super(
      stage === 'signal-after-release'
        ? 'request admission signal was requested after its lease had released'
        : `request ended ${stage === 'before-acquire' ? 'before' : 'while waiting to'} acquire an application admission lease`,
    );
    this.name = 'ApplicationAdmissionCancelled';
  }
}
