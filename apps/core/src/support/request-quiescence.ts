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
      inheritedExclusive: ApplicationExclusiveAdmission | undefined;
    }
  >();
  private readonly pending = new Set<string>();
  private exclusive: {
    ownerId: string;
    scope: ApplicationAdmissionScope;
    admission: ApplicationExclusiveAdmission;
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
    const waiters = this.openWaiters.splice(0);
    waiters.forEach((resolve) => {
      resolve();
    });
  }

  close(): void {
    this.admissionOpen = false;
  }

  async enter(leaseId: string, admission: ApplicationAdmission, signal?: AbortSignal, inheritedExclusive?: ApplicationExclusiveAdmission): Promise<void> {
    if (this.active.has(leaseId) || this.pending.has(leaseId)) {
      throw new Error('application admission lease already exists');
    }
    if (signal?.aborted) throw new ApplicationAdmissionCancelled('before-acquire');
    this.pending.add(leaseId);
    try {
      if (inheritedExclusive !== undefined && this.exclusive?.admission !== inheritedExclusive) {
        throw new Error('exclusive application admission is not active for this inherited lease');
      }
      while (
        !this.admissionOpen ||
        (this.exclusive !== null && this.exclusive.admission !== inheritedExclusive && this.blocks(this.exclusive.scope, admission))
      ) {
        await this.waitUntilOpen(signal);
      }
      if (signal?.aborted) throw new ApplicationAdmissionCancelled('while-waiting');
      this.active.set(leaseId, { admission, inheritedExclusive });
    } finally {
      this.pending.delete(leaseId);
    }
  }

  leave(leaseId: string): void {
    if (!this.active.delete(leaseId)) return;
    const waiters = this.drainWaiters.splice(0);
    waiters.forEach((resolve) => {
      resolve();
    });
  }

  async runExclusive<T>(leaseId: string, scope: ApplicationAdmissionScope, operation: (admission: ApplicationExclusiveAdmission) => Promise<T>): Promise<T> {
    if (this.active.get(leaseId)?.admission !== 'MUTATION') {
      throw new Error('exclusive application admission requires a mutation lease');
    }
    if (this.exclusive !== null) {
      throw new Error('an exclusive application admission is already active');
    }
    const admission: ApplicationExclusiveAdmission = Object.freeze({ ownerId: leaseId, scope });
    this.exclusive = { ownerId: leaseId, scope, admission };
    this.onExclusiveRequested?.(scope);
    try {
      while (this.hasBlockingLease(leaseId, scope)) {
        await new Promise<void>((resolve) => this.drainWaiters.push(resolve));
      }
      if (this.active.get(leaseId)?.admission !== 'MUTATION') {
        throw new Error('exclusive application admission lost its mutation lease while draining');
      }
      return await operation(admission);
    } finally {
      this.exclusive = null;
      const waiters = this.openWaiters.splice(0);
      waiters.forEach((resolve) => {
        resolve();
      });
    }
  }

  private blocks(scope: ApplicationAdmissionScope, admission: ApplicationAdmission): boolean {
    return scope === 'ALL' || admission === 'MUTATION';
  }

  private hasBlockingLease(ownerId: string, scope: ApplicationAdmissionScope): boolean {
    for (const [leaseId, active] of this.active) {
      if (leaseId === ownerId || active.inheritedExclusive === this.exclusive?.admission) continue;
      if (this.blocks(scope, active.admission)) return true;
    }
    return false;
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
