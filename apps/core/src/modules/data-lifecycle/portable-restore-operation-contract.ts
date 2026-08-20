import type { PortableArchiveFileIdentityV1 } from '../../composition/portable-archive-file-identity.js';

export const PORTABLE_RESTORE_OPERATION_STATES = [
  'PREVIEWED', 'CONFIRMED', 'STAGING', 'VALIDATED',
  'HANDOFF_PREPARED', 'HANDED_OFF', 'FAILED', 'CLEANUP_PENDING',
] as const;

export type PortableRestoreOperationState = (typeof PORTABLE_RESTORE_OPERATION_STATES)[number];

export interface PortableRestoreOperationView {
  readonly operationId: string;
  readonly userId: string;
  readonly archiveFileIdentity: PortableArchiveFileIdentityV1;
  readonly previewBindingDigest: string;
  readonly confirmationBindingDigest: string | null;
  readonly expectedStoreRevision: number;
  readonly expectedActivePairRevision: number;
  readonly targetEmptyStateDigest: string;
  readonly stagingDataGenerationId: string | null;
  readonly stagingGenerationPathToken: string | null;
  readonly targetRestoreEpoch: number;
  readonly nextRestoreEpoch: number;
  readonly state: PortableRestoreOperationState;
  readonly handoffDigest: string | null;
  readonly failureCode: string | null;
  readonly cleanupRequestedAtMs: number | null;
  readonly cleanupCompletedAtMs: number | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly confirmedAtMs: number | null;
  readonly handedOffAtMs: number | null;
}

export interface PortableRestoreOperationStore {
  createPreviewed(input: {
    operationId: string;
    userId: string;
    archiveFileIdentity: PortableArchiveFileIdentityV1;
    expectedStoreRevision: number;
    expectedActivePairRevision: number;
    targetEmptyStateDigest: string;
    targetRestoreEpoch: number;
    nextRestoreEpoch: number;
    createdAtMs: number;
  }): PortableRestoreOperationView;
  find(operationId: string): PortableRestoreOperationView | null;
  findForUser(userId: string): PortableRestoreOperationView | null;
  remove(operationId: string, userId: string, expectedUpdatedAtMs: number): boolean;
  confirm(input: {
    operationId: string;
    expectedPreviewBindingDigest: string;
    archiveFileIdentity: PortableArchiveFileIdentityV1;
    targetEmptyStateDigest: string;
    confirmedAtMs: number;
  }): boolean;
  beginStaging(input: {
    operationId: string;
    stagingDataGenerationId: string;
    stagingGenerationPathToken: string;
    nowMs: number;
  }): boolean;
  markValidated(operationId: string, nowMs: number): boolean;
  prepareHandoff(operationId: string, handoffDigest: string, nowMs: number): boolean;
  markHandedOff(operationId: string, nowMs: number): boolean;
  markCleanupPending(operationId: string, failureCode: string, nowMs: number): boolean;
  failAfterCleanup(operationId: string, failureCode: string, nowMs: number): boolean;
}
