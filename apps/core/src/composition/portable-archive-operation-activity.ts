type PortableArchiveActivityState = 'ACTIVE' | 'DEFERRED';
type PortableArchiveActivityLifecycle = 'OPEN' | 'STOPPING' | 'STOPPED';

interface PortableArchiveActivityEntry {
  primary: PortableArchiveActivityState | null;
  controller: AbortController | null;
  settlement: boolean;
}

/** The sole process-local executor/deferred-child lifecycle; durable operation truth remains in DataLifecycle. */
export class PortableArchiveOperationActivity {
  private readonly operations = new Map<string, PortableArchiveActivityEntry>();
  private readonly allIdleWaiters = new Set<() => void>();
  private readonly activeIdleWaiters = new Set<() => void>();
  private readonly primaryIdleWaiters = new Map<string, Array<() => void>>();
  private lifecycle: PortableArchiveActivityLifecycle = 'OPEN';

  constructor(private readonly conflict: () => Error) {}

  has(operationId: string): boolean {
    return this.operations.has(operationId);
  }

  assertOpen(): void {
    if (this.lifecycle !== 'OPEN') throw this.conflict();
  }

  assertStopped(): void {
    if (this.lifecycle !== 'STOPPED') throw this.conflict();
  }

  resume(): void {
    if (this.lifecycle === 'STOPPING') throw this.conflict();
    this.lifecycle = 'OPEN';
  }

  activate(operationId: string, controller: AbortController | null): void {
    this.assertOpen();
    if (this.operations.has(operationId)) throw this.conflict();
    this.operations.set(operationId, { primary: 'ACTIVE', controller, settlement: false });
  }

  defer(operationId: string): void {
    const operation = this.operations.get(operationId);
    if (operation?.primary !== 'ACTIVE') throw this.conflict();
    operation.primary = 'DEFERRED';
    operation.controller = null;
    this.resolveActiveIdle();
  }

  deactivate(operationId: string): void {
    const operation = this.operations.get(operationId);
    if (operation === undefined || operation.primary === null) return;
    operation.primary = null;
    operation.controller = null;
    for (const resolve of this.primaryIdleWaiters.get(operationId) ?? []) resolve();
    this.primaryIdleWaiters.delete(operationId);
    if (operation.settlement) {
      this.resolveActiveIdle();
      return;
    }
    this.remove(operationId);
  }

  /** Retains cancellation cleanup across an executor/deferred-owner handoff. */
  retainSettlement(operationId: string): boolean {
    this.assertOpen();
    const operation = this.operations.get(operationId);
    if (operation === undefined) {
      this.operations.set(operationId, { primary: null, controller: null, settlement: true });
      return false;
    }
    if (operation.settlement) throw this.conflict();
    operation.settlement = true;
    return operation.primary !== null;
  }

  releaseSettlement(operationId: string): void {
    const operation = this.operations.get(operationId);
    if (operation === undefined || !operation.settlement) return;
    operation.settlement = false;
    if (operation.primary === null) this.remove(operationId);
  }

  waitForPrimaryIdle(operationId: string): Promise<void> {
    const operation = this.operations.get(operationId);
    if (operation === undefined || operation.primary === null) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const waiters = this.primaryIdleWaiters.get(operationId);
      if (waiters === undefined) this.primaryIdleWaiters.set(operationId, [resolve]);
      else waiters.push(resolve);
    });
  }

  private remove(operationId: string): void {
    this.operations.delete(operationId);
    for (const resolve of this.primaryIdleWaiters.get(operationId) ?? []) resolve();
    this.primaryIdleWaiters.delete(operationId);
    this.resolveActiveIdle();
    if (this.operations.size === 0) {
      for (const resolve of this.allIdleWaiters) resolve();
      this.allIdleWaiters.clear();
    }
  }

  abort(operationId: string): void {
    this.operations.get(operationId)?.controller?.abort();
  }

  private abortAll(): void {
    for (const operation of this.operations.values()) operation.controller?.abort();
  }

  beginStopping(): void {
    if (this.lifecycle === 'OPEN') this.lifecycle = 'STOPPING';
    this.abortAll();
  }

  finishStopping(): void {
    if (this.lifecycle === 'STOPPED') return;
    if (this.lifecycle !== 'STOPPING' || this.operations.size !== 0) throw this.conflict();
    this.lifecycle = 'STOPPED';
  }

  waitForAllIdle(): Promise<void> {
    if (this.operations.size === 0) return Promise.resolve();
    return new Promise<void>((resolve) => this.allIdleWaiters.add(resolve));
  }

  waitForActiveIdle(): Promise<void> {
    if (![...this.operations.values()].some((operation) => operation.primary !== 'DEFERRED')) return Promise.resolve();
    return new Promise<void>((resolve) => this.activeIdleWaiters.add(resolve));
  }

  private resolveActiveIdle(): void {
    if ([...this.operations.values()].some((operation) => operation.primary !== 'DEFERRED')) return;
    for (const resolve of this.activeIdleWaiters) resolve();
    this.activeIdleWaiters.clear();
  }
}
