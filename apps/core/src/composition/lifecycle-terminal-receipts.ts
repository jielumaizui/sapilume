import type { InstallationLifecyclePayloadV1 } from './installation-lifecycle-contract.js';

export type LifecycleTerminalReceipt = InstallationLifecyclePayloadV1['coordinatorPayload']['terminalReceipts'][number];

/** One bounded chronological receipt owner shared by every lifecycle kind. */
export function appendLifecycleTerminalReceipt(
  receipts: readonly LifecycleTerminalReceipt[],
  receipt: LifecycleTerminalReceipt,
): LifecycleTerminalReceipt[] {
  const sorted = [...receipts, receipt].sort((left, right) =>
    left.completedAtMs - right.completedAtMs || Buffer.compare(Buffer.from(left.operationId), Buffer.from(right.operationId)));
  if (sorted.length <= 32) return sorted;
  const lastFailure = [...sorted].reverse().find(({ outcome }) => outcome === 'FAILED');
  const removal = sorted.findIndex(({ operationId }) => operationId !== lastFailure?.operationId);
  if (removal < 0) throw new Error('INSTALLATION_LIFECYCLE_RECEIPT_PRUNING_IMPOSSIBLE');
  sorted.splice(removal, 1);
  return sorted;
}
