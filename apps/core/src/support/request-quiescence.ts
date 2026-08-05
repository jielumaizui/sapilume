/**
 * Request lease gate used by online restore. Ordinary requests hold a lease;
 * restore blocks new leases and waits until its own request is the only one
 * left before any database handle is closed or swapped.
 */
export class RequestQuiescenceGate {
  private readonly active = new Set<string>();
  private readonly pending = new Set<string>();
  private exclusiveOwner: string | null = null;
  private openWaiters: Array<() => void> = [];
  private drainWaiters: Array<() => void> = [];

  async enter(requestId: string, signal?: AbortSignal): Promise<void> {
    if (this.active.has(requestId) || this.pending.has(requestId)) {
      throw new Error('request lease already exists');
    }
    if (signal?.aborted) {
      throw new RequestLeaseCancelled();
    }
    this.pending.add(requestId);
    try {
      while (this.exclusiveOwner !== null) {
        await this.waitUntilOpen(signal);
      }
      if (signal?.aborted) {
        throw new RequestLeaseCancelled();
      }
      this.active.add(requestId);
    } finally {
      this.pending.delete(requestId);
    }
  }

  leave(requestId: string): void {
    if (!this.active.delete(requestId)) {
      return;
    }
    const waiters = this.drainWaiters.splice(0);
    waiters.forEach((resolve) => resolve());
  }

  async runExclusive<T>(requestId: string, operation: () => Promise<T>): Promise<T> {
    if (!this.active.has(requestId)) {
      throw new Error('exclusive request does not hold a lease');
    }
    if (this.exclusiveOwner !== null) {
      throw new Error('an exclusive request is already active');
    }
    this.exclusiveOwner = requestId;
    try {
      while (this.active.size !== 1 || !this.active.has(requestId)) {
        await new Promise<void>((resolve) => this.drainWaiters.push(resolve));
      }
      return await operation();
    } finally {
      this.exclusiveOwner = null;
      const waiters = this.openWaiters.splice(0);
      waiters.forEach((resolve) => resolve());
    }
  }

  private waitUntilOpen(signal: AbortSignal | undefined): Promise<void> {
    return new Promise<void>((resolveWait, rejectWait) => {
      let settled = false;
      const settle = (operation: () => void): void => {
        if (settled) {
          return;
        }
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        operation();
      };
      const waiter = (): void => settle(resolveWait);
      const onAbort = (): void => {
        const index = this.openWaiters.indexOf(waiter);
        if (index >= 0) {
          this.openWaiters.splice(index, 1);
        }
        settle(() => rejectWait(new RequestLeaseCancelled()));
      };
      this.openWaiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
      }
    });
  }
}

export class RequestLeaseCancelled extends Error {
  readonly code = 'REQUEST_LEASE_CANCELLED';

  constructor() {
    super('request ended before it could acquire a restore lease');
    this.name = 'RequestLeaseCancelled';
  }
}
