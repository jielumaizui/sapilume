import type { PortableArchiveOperationStore, PortableArchiveOperationView } from '../modules/data-lifecycle/portable-archive-operation-contract.js';
import type { PortableArchiveOperationActivity } from './portable-archive-operation-activity.js';
import type { PortableArchiveCancellationStrategy } from './portable-archive-platform-policy.js';
import type { PortableArchiveRecovery } from './portable-archive-recovery.js';

/** Applies one cancellation through the durable operation owner and the injected cleanup fence. */
export async function cancelPortableArchiveOperation(input: {
  readonly operation: PortableArchiveOperationView;
  readonly nowMs: number;
  readonly operationStore: PortableArchiveOperationStore;
  readonly activity: PortableArchiveOperationActivity;
  readonly recovery: PortableArchiveRecovery;
  readonly strategy: PortableArchiveCancellationStrategy;
  readonly primaryWasActive: boolean;
}): Promise<PortableArchiveOperationView> {
  if (!input.operationStore.cancel(input.operation.operationId, input.nowMs)) return input.operation;
  input.activity.abort(input.operation.operationId);
  await input.strategy.settle({
    wasActive: input.primaryWasActive,
    waitForIdle: () => input.activity.waitForPrimaryIdle(input.operation.operationId),
    releaseResources: () => {
      const cancelled = input.operationStore.find(input.operation.operationId);
      return cancelled === null || input.recovery.releaseResources(cancelled, input.nowMs);
    },
    resourcesReleased: () => {
      const cancelled = input.operationStore.find(input.operation.operationId);
      return cancelled === null || cancelled.cleanupState === 'RELEASED';
    },
  });
  return input.operationStore.find(input.operation.operationId) ?? input.operation;
}
