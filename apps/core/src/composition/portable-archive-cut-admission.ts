import type { ApplicationAdmissionGate } from '../support/request-quiescence.js';

/** Reuses an HTTP mutation lease or acquires the cut's own exact mutation lease. */
export async function runPortableCutMutationExclusive(input: {
  readonly admissionGate: ApplicationAdmissionGate;
  readonly operationId: string;
  readonly inherited?: ((operation: () => Promise<void>) => Promise<void>) | undefined;
  readonly operation: () => Promise<void>;
}): Promise<void> {
  if (input.inherited !== undefined) return input.inherited(input.operation);
  const leaseId = `portable-cut:${input.operationId}`;
  await input.admissionGate.enter(leaseId, 'MUTATION');
  try {
    await input.admissionGate.runExclusive(leaseId, 'MUTATION', input.operation);
  } finally {
    input.admissionGate.leave(leaseId);
  }
}
