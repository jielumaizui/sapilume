/** DataLifecycle's one durable state machine for a SAPPA01 export. */
export const PORTABLE_ARCHIVE_OPERATION_STATES = [
  'REQUESTED',
  'PREPARING_CUT',
  'CUT_READY',
  'ENCRYPTING',
  'VERIFYING',
  'PUBLISH_INTENT',
  'PUBLISHING',
  'COMPLETED',
  'CANCELLED',
  'FAILED',
  'EXPIRED',
  'CLEANUP_PENDING',
] as const;

export type PortableArchiveOperationState = (typeof PORTABLE_ARCHIVE_OPERATION_STATES)[number];
export type PortableArchiveCleanupState = 'PENDING' | 'RELEASED' | 'CLEANUP_PENDING';

/**
 * The durable final-target binding, recorded before the deterministic staging
 * leaf is created.  It is the sole crash-recovery authority for either an
 * unfinished staging file or a completed publication intent.
 */
export interface PortableArchiveTargetBinding {
  readonly targetParentIdentityScj1: Buffer;
  readonly targetLeafName: string;
  readonly targetPathToken: string;
}

/** The durable pre-publication facts; target existence is deliberately absent. */
export interface PortableArchivePublishIntent extends PortableArchiveTargetBinding {
  readonly stagingIdentityScj1: Buffer;
  readonly expectedSha256: string;
  readonly expectedBytes: number;
}

/** Facts recorded only after the no-replace publication has been independently reopened. */
export interface PortableArchivePublishedFile {
  readonly publishedIdentityScj1: Buffer;
  readonly publishedSha256: string;
  readonly publishedBytes: number;
}

export interface PortableContentPin {
  readonly contentId: string;
  readonly contentSha256: string;
  readonly expectedBytes: number;
  readonly pinGeneration: number;
}

export interface PortableArchiveOperationView {
  readonly operationId: string;
  readonly userId: string;
  readonly state: PortableArchiveOperationState;
  readonly scratchLeafToken: string | null;
  readonly snapshotIdentityScj1: Buffer | null;
  readonly cutDescriptorScj1: Buffer | null;
  readonly cutDescriptorSha256: string | null;
  readonly targetBinding: PortableArchiveTargetBinding | null;
  /** Exact external staging inode, persisted only after the file exists. */
  readonly stagingIdentityScj1: Buffer | null;
  readonly publishIntent: PortableArchivePublishIntent | null;
  readonly publishedFile: PortableArchivePublishedFile | null;
  readonly completedItems: number;
  readonly totalItems: number;
  readonly completedBytes: number;
  readonly totalBytes: number;
  readonly cleanupState: PortableArchiveCleanupState;
  readonly failureReason: string | null;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly updatedAtMs: number;
  readonly completedAtMs: number | null;
}

/**
 * DataLifecycle's durable export-operation port. Composition may attach one
 * implementation, but no caller receives the SQLite adapter directly.
 */
export interface PortableArchiveOperationStore {
  createRequested(input: { operationId: string; userId: string; createdAtMs: number; expiresAtMs: number }): void;
  find(operationId: string): PortableArchiveOperationView | null;
  /** Latest creation for one user; progress on an older operation cannot retarget the panel. */
  findCurrent(userId: string): PortableArchiveOperationView | null;
  /**
   * Enumerates one stable startup-recovery window. `beforeUpdatedAtMs` and
   * `after` are an ephemeral cursor only; operation rows remain the sole
   * durable recovery truth.
   */
  listRecoveryCandidates(input: {
    nowMs: number;
    limit: number;
    beforeUpdatedAtMs?: number | undefined;
    after?: { readonly updatedAtMs: number; readonly operationId: string } | undefined;
  }): readonly PortableArchiveOperationView[];
  /** Enumerates every operation whose database-bound resources must be settled before a DB swap. */
  listDatabaseReplacementCandidates(input: { limit: number; afterOperationId?: string | undefined }): readonly PortableArchiveOperationView[];
  beginPreparingCut(operationId: string, scratchLeafToken: string, nowMs: number): boolean;
  recordSnapshotIdentity(operationId: string, snapshotIdentityScj1: Buffer, nowMs: number): boolean;
  insertPins(operationId: string, pins: readonly PortableContentPin[]): number;
  /**
   * Freezes the already validated O(n) pin inventory while admission remains
   * open. The following CUT_READY CAS is deliberately O(1).
   */
  stageCut(input: {
    operationId: string;
    cutDescriptorScj1: Buffer;
    cutDescriptorSha256: string;
    totalItems: number;
    totalBytes: number;
    nowMs: number;
  }): boolean;
  markCutReady(operationId: string, nowMs: number): boolean;
  beginEncrypting(operationId: string, nowMs: number): boolean;
  recordTargetBinding(operationId: string, target: PortableArchiveTargetBinding, nowMs: number): boolean;
  recordStagingIdentity(operationId: string, stagingIdentityScj1: Buffer, nowMs: number): boolean;
  beginVerifying(operationId: string, nowMs: number): boolean;
  recordPublishIntent(operationId: string, intent: PortableArchivePublishIntent, nowMs: number): boolean;
  beginPublishing(operationId: string, nowMs: number): boolean;
  recordPublishedFile(operationId: string, published: PortableArchivePublishedFile, nowMs: number): boolean;
  updateProgress(input: { operationId: string; state: 'ENCRYPTING' | 'VERIFYING'; completedItems: number; completedBytes: number; nowMs: number }): boolean;
  complete(operationId: string, nowMs: number): boolean;
  cancel(operationId: string, nowMs: number): boolean;
  expire(operationId: string, nowMs: number): boolean;
  /** True also confirms an existing published, unreleased CLEANUP_PENDING receipt. */
  markCleanupPending(operationId: string, nowMs: number): boolean;
  markResourcesReleased(operationId: string, nowMs: number): boolean;
  fail(operationId: string, reasonCode: string, nowMs: number): boolean;
}

const TRANSITIONS: Readonly<Record<PortableArchiveOperationState, readonly PortableArchiveOperationState[]>> = {
  REQUESTED: ['PREPARING_CUT', 'CANCELLED', 'FAILED'],
  PREPARING_CUT: ['CUT_READY', 'CANCELLED', 'FAILED'],
  CUT_READY: ['ENCRYPTING', 'CANCELLED', 'FAILED', 'EXPIRED'],
  ENCRYPTING: ['VERIFYING', 'CANCELLED', 'FAILED'],
  VERIFYING: ['PUBLISH_INTENT', 'FAILED'],
  PUBLISH_INTENT: ['PUBLISHING', 'FAILED'],
  PUBLISHING: ['COMPLETED', 'FAILED', 'CLEANUP_PENDING'],
  COMPLETED: [],
  CANCELLED: [],
  FAILED: [],
  EXPIRED: [],
  // This state is only the successful-publish cleanup recovery path. Failed,
  // cancelled and expired operations retain their outcome and record cleanup
  // difficulty in cleanupState, so no terminal outcome needs a second column.
  CLEANUP_PENDING: ['COMPLETED'],
};

export function isPortableArchiveOperationState(value: string): value is PortableArchiveOperationState {
  return PORTABLE_ARCHIVE_OPERATION_STATES.includes(value as PortableArchiveOperationState);
}

export function allowsPortableArchiveTransition(from: PortableArchiveOperationState, to: PortableArchiveOperationState): boolean {
  return TRANSITIONS[from].includes(to);
}
