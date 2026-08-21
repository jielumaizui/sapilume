import type { InstallationLifecyclePayload, InstallationLifecyclePayloadV1, InstallationLifecyclePayloadV3 } from './installation-lifecycle-contract.js';

export type LifecycleTerminalReceipt = InstallationLifecyclePayload['coordinatorPayload']['terminalReceipts'][number];
export type LifecycleTerminalReceiptV3 = InstallationLifecyclePayloadV3['coordinatorPayload']['terminalReceipts'][number];
type ReceiptV1 = InstallationLifecyclePayloadV1['coordinatorPayload']['terminalReceipts'][number];
type ReceiptV2 = InstallationLifecyclePayload['coordinatorPayload']['terminalReceipts'][number];

/** One bounded chronological receipt owner shared by every lifecycle kind. */
export function appendLifecycleTerminalReceipt(receipts: readonly ReceiptV1[], receipt: ReceiptV1): ReceiptV1[];
export function appendLifecycleTerminalReceipt(receipts: readonly ReceiptV2[], receipt: ReceiptV2): ReceiptV2[];
export function appendLifecycleTerminalReceipt(
  receipts: readonly LifecycleTerminalReceiptV3[],
  receipt: LifecycleTerminalReceiptV3,
): LifecycleTerminalReceiptV3[];
export function appendLifecycleTerminalReceipt(
  receipts: readonly LifecycleTerminalReceiptV3[],
  receipt: LifecycleTerminalReceiptV3,
): LifecycleTerminalReceiptV3[] {
  const sorted = [...receipts, receipt].sort(
    (left, right) => left.completedAtMs - right.completedAtMs || Buffer.compare(Buffer.from(left.operationId), Buffer.from(right.operationId)),
  );
  if (sorted.length <= 32) return sorted;
  const lastFailure = [...sorted].reverse().find(({ outcome }) => outcome === 'FAILED');
  const removal = sorted.findIndex(({ operationId }) => operationId !== lastFailure?.operationId);
  if (removal < 0) throw new Error('INSTALLATION_LIFECYCLE_RECEIPT_PRUNING_IMPOSSIBLE');
  sorted.splice(removal, 1);
  return sorted;
}
