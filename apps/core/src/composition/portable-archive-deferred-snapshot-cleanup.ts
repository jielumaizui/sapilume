import type { PortableArchiveOperationStore, PortableArchiveOperationView } from '../modules/data-lifecycle/portable-archive-operation-contract.js';
import type { PortableArchiveOperationActivity } from './portable-archive-operation-activity.js';
import type { PortableArchiveDeferredSnapshotCleanup } from './portable-archive-platform-policy.js';
import type { PortableArchiveRecovery } from './portable-archive-recovery.js';

interface PendingDeferredSnapshotCleanup {
  readonly cleanup: PortableArchiveDeferredSnapshotCleanup;
  durableReceipt: boolean;
  failure: Error | null;
}

function failure(code: string, cause?: unknown): Error {
  return new Error(code, cause === undefined ? undefined : { cause });
}

function attempt(code: string, operation: () => boolean): Error | null {
  try {
    return operation() ? null : failure(`${code}_REJECTED`);
  } catch (error) {
    return failure(`${code}_THREW`, error);
  }
}

/** Retains exact child settlement until an abandoned snapshot and its scratch are releasable. */
export class PortableArchiveDeferredSnapshotCleanupOwner {
  private readonly pending = new Map<string, PendingDeferredSnapshotCleanup>();

  constructor(
    private readonly dependencies: {
      readonly operationStore: Pick<PortableArchiveOperationStore, 'fail' | 'find' | 'markCleanupPending'>;
      readonly recovery: Pick<PortableArchiveRecovery, 'releaseResources'>;
      readonly activity: Pick<PortableArchiveOperationActivity, 'deactivate' | 'defer'>;
      readonly nowMs: () => number;
    },
  ) {}

  /** Registers the in-memory child fence before attempting either durable state CAS. */
  retain(operationId: string, cleanup: PortableArchiveDeferredSnapshotCleanup, nowMs: number): Error | null {
    if (this.pending.has(operationId)) return failure('PORTABLE_ARCHIVE_DEFERRED_CLEANUP_ALREADY_RETAINED');
    const pending: PendingDeferredSnapshotCleanup = { cleanup, durableReceipt: false, failure: null };
    this.dependencies.activity.defer(operationId);
    this.pending.set(operationId, pending);
    void cleanup.settlement
      .then(
        () => this.settle(operationId, pending),
        (error: unknown) => this.recordFailure(pending, failure('PORTABLE_ARCHIVE_DEFERRED_SETTLEMENT_REJECTED', error)),
      )
      .catch((error: unknown) => this.recordFailure(pending, failure('PORTABLE_ARCHIVE_DEFERRED_SETTLEMENT_HANDLER_FAILED', error)));

    const failFailure = attempt('PORTABLE_ARCHIVE_DEFERRED_FAIL_CAS', () => this.dependencies.operationStore.fail(operationId, 'PORTABLE_CUT_FAILED', nowMs));
    const receiptFailure = attempt('PORTABLE_ARCHIVE_DEFERRED_RECEIPT_CAS', () => this.dependencies.operationStore.markCleanupPending(operationId, nowMs));
    const failures = [failFailure, receiptFailure].filter((error): error is Error => error !== null);
    pending.durableReceipt = receiptFailure === null;
    if (failures.length === 0) return null;
    const registrationFailure = failures.length === 1 ? failures[0]! : new AggregateError(failures, 'PORTABLE_ARCHIVE_DEFERRED_CLEANUP_REGISTRATION_FAILED');
    this.recordFailure(pending, registrationFailure);
    return registrationFailure;
  }

  assertSettled(): void {
    if (this.pending.size === 0) return;
    const pending = [...this.pending.values()];
    throw new AggregateError(
      pending.map(({ cleanup, failure: settlementFailure }) =>
        settlementFailure === null
          ? cleanup.error
          : new AggregateError([cleanup.error, settlementFailure], 'PORTABLE_ARCHIVE_DEFERRED_CLEANUP_OPERATION_FAILED'),
      ),
      pending.some(({ failure: settlementFailure }) => settlementFailure !== null)
        ? 'PORTABLE_ARCHIVE_DEFERRED_CLEANUP_FAILED'
        : 'PORTABLE_ARCHIVE_BACKUP_CHILD_UNREAPED',
    );
  }

  private settle(operationId: string, pending: PendingDeferredSnapshotCleanup): void {
    if (this.pending.get(operationId) !== pending) return;
    let operation: PortableArchiveOperationView | null;
    try {
      operation = this.dependencies.operationStore.find(operationId);
    } catch (error) {
      this.recordFailure(pending, failure('PORTABLE_ARCHIVE_DEFERRED_OPERATION_LOOKUP_FAILED', error));
      if (pending.durableReceipt) this.complete(operationId, pending);
      return;
    }
    if (operation === null) {
      this.recordFailure(pending, failure('PORTABLE_ARCHIVE_DEFERRED_OPERATION_ABSENT'));
      if (pending.durableReceipt) this.complete(operationId, pending);
      return;
    }
    try {
      if (this.dependencies.recovery.releaseResources(operation, this.dependencies.nowMs())) {
        this.complete(operationId, pending);
        return;
      }
    } catch (error) {
      this.recordFailure(pending, failure('PORTABLE_ARCHIVE_DEFERRED_PHYSICAL_RELEASE_FAILED', error));
    }
    if (pending.durableReceipt) {
      this.complete(operationId, pending);
      return;
    }
    const receiptFailure = attempt('PORTABLE_ARCHIVE_DEFERRED_RECEIPT_CAS', () =>
      this.dependencies.operationStore.markCleanupPending(operationId, this.dependencies.nowMs()),
    );
    if (receiptFailure === null) {
      pending.durableReceipt = true;
      this.complete(operationId, pending);
    } else {
      this.recordFailure(pending, receiptFailure);
    }
  }

  private complete(operationId: string, pending: PendingDeferredSnapshotCleanup): void {
    if (this.pending.get(operationId) !== pending) return;
    this.pending.delete(operationId);
    this.dependencies.activity.deactivate(operationId);
  }

  private recordFailure(pending: PendingDeferredSnapshotCleanup, error: Error): void {
    pending.failure = pending.failure === null ? error : new AggregateError([pending.failure, error], 'PORTABLE_ARCHIVE_DEFERRED_CLEANUP_FAILURES');
  }
}
