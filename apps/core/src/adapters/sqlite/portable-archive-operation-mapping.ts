import { parsePortableArchiveCutDescriptor, parsePortableSnapshotIdentity } from '../../modules/data-lifecycle/portable-archive-cut.js';
import {
  isPortableArchiveLeafName,
  parsePortableDirectoryIdentity,
  parsePortableFileIdentity,
  parsePortableTargetPathToken,
} from '../../modules/data-lifecycle/portable-archive-facts.js';
import { DataLifecycleStateCorrupt } from '../../modules/data-lifecycle/data-lifecycle.js';
import {
  isPortableArchiveOperationState,
  type PortableArchiveCleanupState,
  type PortableArchivePublishedFile,
  type PortableArchiveTargetBinding,
  type PortableArchivePublishIntent,
  type PortableArchiveOperationView,
} from '../../modules/data-lifecycle/portable-archive-operation-contract.js';
import { PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS } from '../../modules/data-lifecycle/portable-archive-limits.js';
export interface OperationRow {
  operation_id: string;
  user_id: string;
  state: string;
  format_version: number;
  scratch_leaf_token: string | null;
  snapshot_identity_scj1: Buffer | null;
  cut_descriptor_scj1: Buffer | null;
  cut_descriptor_sha256: string | null;
  target_parent_identity_scj1: Buffer | null;
  target_leaf_name: string | null;
  target_path_token: string | null;
  staging_identity_scj1: Buffer | null;
  expected_sha256: string | null;
  expected_bytes: number | null;
  published_identity_scj1: Buffer | null;
  published_sha256: string | null;
  published_bytes: number | null;
  completed_items: number;
  total_items: number;
  completed_bytes: number;
  total_bytes: number;
  cleanup_state: string;
  failure_reason: string | null;
  created_at_ms: number;
  expires_at_ms: number;
  updated_at_ms: number;
  completed_at_ms: number | null;
}

export interface PinRow {
  content_id: string;
  content_sha256: string;
  expected_bytes: number;
  pin_generation: number;
}

export const OPERATION_SELECT = `SELECT operation_id, user_id, state, format_version, scratch_leaf_token,
    snapshot_identity_scj1, cut_descriptor_scj1, cut_descriptor_sha256,
    target_parent_identity_scj1, target_leaf_name, target_path_token, staging_identity_scj1,
    expected_sha256, expected_bytes, published_identity_scj1, published_sha256, published_bytes,
    completed_items, total_items, completed_bytes, total_bytes, cleanup_state,
    failure_reason, created_at_ms, expires_at_ms, updated_at_ms, completed_at_ms
  FROM dl_portable_archive_operations AS operation`;

export const PIN_INSERT_BATCH_SIZE = 1_000;
export const MAX_PORTABLE_PINS = PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS;

export function invalidState(): never {
  throw new DataLifecycleStateCorrupt();
}

export function validSha256(value: string): boolean {
  return /^[0-9a-f]{64}$/u.test(value);
}

export function validNonnegative(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export function validText(value: string, maximum: number): boolean {
  return Buffer.byteLength(value, 'utf8') >= 1 && Buffer.byteLength(value, 'utf8') <= maximum;
}

export function exactBinary(value: Buffer, maximum: number): Buffer {
  if (!Buffer.isBuffer(value) || value.length === 0 || value.length > maximum) invalidState();
  return Buffer.from(value);
}

function tuplePresent(values: readonly unknown[]): boolean {
  const present = values.map((value) => value !== null);
  if (present.every(Boolean)) return true;
  if (present.every((value) => !value)) return false;
  invalidState();
}

function exactSnapshot(row: OperationRow): ReturnType<typeof parsePortableSnapshotIdentity> | null {
  if (row.snapshot_identity_scj1 === null) return null;
  try {
    return parsePortableSnapshotIdentity(exactBinary(row.snapshot_identity_scj1, 16 * 1024));
  } catch {
    invalidState();
  }
}

function exactCut(
  row: OperationRow,
  snapshot: ReturnType<typeof parsePortableSnapshotIdentity> | null,
): ReturnType<typeof parsePortableArchiveCutDescriptor> | null {
  if (!tuplePresent([row.cut_descriptor_scj1, row.cut_descriptor_sha256])) return null;
  if (row.cut_descriptor_scj1 === null || row.cut_descriptor_sha256 === null || snapshot === null || !validSha256(row.cut_descriptor_sha256)) {
    invalidState();
  }
  try {
    const cut = parsePortableArchiveCutDescriptor({
      descriptor: exactBinary(row.cut_descriptor_scj1, 16 * 1024 * 1024),
      expectedSha256: row.cut_descriptor_sha256,
      expectedOperationId: row.operation_id,
    });
    if (
      cut.cutCreatedAtMs !== row.created_at_ms ||
      cut.snapshotSha256 !== snapshot.sha256 ||
      cut.snapshotBytes !== snapshot.bytes ||
      row.total_items < cut.pinCount
    )
      invalidState();
    return cut;
  } catch (error) {
    if (error instanceof DataLifecycleStateCorrupt) throw error;
    invalidState();
  }
}

function exactTargetBinding(row: OperationRow): PortableArchiveTargetBinding | null {
  if (!tuplePresent([row.target_parent_identity_scj1, row.target_leaf_name, row.target_path_token])) return null;
  if (
    row.target_parent_identity_scj1 === null ||
    row.target_leaf_name === null ||
    row.target_path_token === null ||
    !isPortableArchiveLeafName(row.target_leaf_name) ||
    Buffer.byteLength(row.target_path_token, 'utf8') < 1 ||
    Buffer.byteLength(row.target_path_token, 'utf8') > 16 * 1024
  )
    invalidState();
  parsePortableDirectoryIdentity(row.target_parent_identity_scj1, invalidState);
  const token = parsePortableTargetPathToken(row.target_path_token, invalidState);
  if (token.leafName !== row.target_leaf_name) invalidState();
  return {
    targetParentIdentityScj1: exactBinary(row.target_parent_identity_scj1, 16 * 1024),
    targetLeafName: row.target_leaf_name,
    targetPathToken: row.target_path_token,
  };
}

function exactStagingIdentity(row: OperationRow): Buffer | null {
  if (row.staging_identity_scj1 === null) return null;
  const identity = exactBinary(row.staging_identity_scj1, 16 * 1024);
  parsePortableFileIdentity(identity, invalidState);
  return identity;
}

function exactPublishIntent(
  row: OperationRow,
  target: PortableArchiveTargetBinding | null,
  stagingIdentity: Buffer | null,
): PortableArchivePublishIntent | null {
  if (!tuplePresent([row.expected_sha256, row.expected_bytes])) return null;
  if (
    target === null ||
    stagingIdentity === null ||
    row.expected_sha256 === null ||
    row.expected_bytes === null ||
    !validSha256(row.expected_sha256) ||
    !validNonnegative(row.expected_bytes)
  )
    invalidState();
  return {
    ...target,
    stagingIdentityScj1: Buffer.from(stagingIdentity),
    expectedSha256: row.expected_sha256,
    expectedBytes: row.expected_bytes,
  };
}

function exactPublishedFile(row: OperationRow): PortableArchivePublishedFile | null {
  if (!tuplePresent([row.published_identity_scj1, row.published_sha256, row.published_bytes])) return null;
  if (
    row.published_identity_scj1 === null ||
    row.published_sha256 === null ||
    row.published_bytes === null ||
    !validSha256(row.published_sha256) ||
    !validNonnegative(row.published_bytes)
  )
    invalidState();
  parsePortableFileIdentity(row.published_identity_scj1, invalidState);
  return {
    publishedIdentityScj1: exactBinary(row.published_identity_scj1, 16 * 1024),
    publishedSha256: row.published_sha256,
    publishedBytes: row.published_bytes,
  };
}

export function toView(row: OperationRow): PortableArchiveOperationView {
  const snapshot = exactSnapshot(row);
  const cut = exactCut(row, snapshot);
  const targetBinding = exactTargetBinding(row);
  const stagingIdentity = exactStagingIdentity(row);
  const publishIntent = exactPublishIntent(row, targetBinding, stagingIdentity);
  const publishedFile = exactPublishedFile(row);
  const isTerminal = row.state === 'COMPLETED' || row.state === 'CANCELLED' || row.state === 'FAILED' || row.state === 'EXPIRED';
  const canHaveTargetBinding =
    row.state === 'ENCRYPTING' ||
    row.state === 'VERIFYING' ||
    row.state === 'PUBLISH_INTENT' ||
    row.state === 'PUBLISHING' ||
    row.state === 'CLEANUP_PENDING' ||
    row.state === 'COMPLETED' ||
    row.state === 'CANCELLED' ||
    row.state === 'FAILED';
  const canHavePublishIntent =
    row.state === 'PUBLISH_INTENT' || row.state === 'PUBLISHING' || row.state === 'CLEANUP_PENDING' || row.state === 'COMPLETED' || row.state === 'FAILED';
  const canHaveStagingIdentity = row.state === 'ENCRYPTING' || row.state === 'VERIFYING' || canHavePublishIntent || row.state === 'CANCELLED';
  const canHavePublishedFile = row.state === 'PUBLISHING' || row.state === 'CLEANUP_PENDING' || row.state === 'COMPLETED' || row.state === 'FAILED';
  const requiresCut =
    row.state === 'CUT_READY' ||
    row.state === 'ENCRYPTING' ||
    row.state === 'VERIFYING' ||
    row.state === 'PUBLISH_INTENT' ||
    row.state === 'PUBLISHING' ||
    row.state === 'CLEANUP_PENDING' ||
    row.state === 'COMPLETED';
  const requiresScratch = row.state === 'PREPARING_CUT' || requiresCut || row.state === 'EXPIRED' || snapshot !== null || cut !== null;
  if (
    !isPortableArchiveOperationState(row.state) ||
    !validText(row.operation_id, 128) ||
    !validText(row.user_id, 128) ||
    row.format_version !== 1 ||
    (row.cleanup_state !== 'PENDING' && row.cleanup_state !== 'RELEASED' && row.cleanup_state !== 'CLEANUP_PENDING') ||
    !validNonnegative(row.completed_items) ||
    !validNonnegative(row.total_items) ||
    !validNonnegative(row.completed_bytes) ||
    !validNonnegative(row.total_bytes) ||
    row.completed_items > row.total_items ||
    row.completed_bytes > row.total_bytes ||
    !validNonnegative(row.created_at_ms) ||
    !validNonnegative(row.expires_at_ms) ||
    !validNonnegative(row.updated_at_ms) ||
    row.expires_at_ms < row.created_at_ms ||
    row.updated_at_ms < row.created_at_ms ||
    (row.completed_at_ms !== null && (!validNonnegative(row.completed_at_ms) || row.completed_at_ms < row.created_at_ms)) ||
    (cut === null && (row.total_items !== 0 || row.total_bytes !== 0 || row.completed_items !== 0 || row.completed_bytes !== 0)) ||
    (cut !== null && row.total_items < cut.pinCount) ||
    (requiresCut && (snapshot === null || cut === null)) ||
    (requiresScratch &&
      (row.scratch_leaf_token === null || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(row.scratch_leaf_token))) ||
    (row.state === 'REQUESTED' && row.scratch_leaf_token !== null) ||
    (targetBinding !== null && !canHaveTargetBinding) ||
    (stagingIdentity !== null && (targetBinding === null || !canHaveStagingIdentity)) ||
    (publishIntent !== null && !canHavePublishIntent) ||
    (publishedFile !== null && !canHavePublishedFile) ||
    ((row.state === 'PUBLISH_INTENT' || row.state === 'PUBLISHING' || row.state === 'CLEANUP_PENDING' || row.state === 'COMPLETED') &&
      publishIntent === null) ||
    ((row.state === 'CLEANUP_PENDING' || row.state === 'COMPLETED') && publishedFile === null) ||
    (row.state === 'COMPLETED' && row.cleanup_state !== 'RELEASED') ||
    ((row.state === 'CLEANUP_PENDING' || row.state === 'COMPLETED') && row.cleanup_state === 'PENDING') ||
    (row.cleanup_state === 'CLEANUP_PENDING' &&
      row.state !== 'PUBLISHING' &&
      row.state !== 'CLEANUP_PENDING' &&
      row.state !== 'CANCELLED' &&
      row.state !== 'FAILED' &&
      row.state !== 'EXPIRED') ||
    (row.failure_reason !== null && (!/^[A-Z0-9_]{1,128}$/u.test(row.failure_reason) || row.state !== 'FAILED')) ||
    (row.state === 'FAILED' && row.failure_reason === null) ||
    (row.completed_at_ms === null) === isTerminal
  )
    invalidState();
  return {
    operationId: row.operation_id,
    userId: row.user_id,
    state: row.state,
    scratchLeafToken: row.scratch_leaf_token,
    snapshotIdentityScj1: row.snapshot_identity_scj1 === null ? null : Buffer.from(row.snapshot_identity_scj1),
    cutDescriptorScj1: row.cut_descriptor_scj1 === null ? null : Buffer.from(row.cut_descriptor_scj1),
    cutDescriptorSha256: row.cut_descriptor_sha256,
    targetBinding,
    stagingIdentityScj1: stagingIdentity,
    publishIntent,
    publishedFile,
    completedItems: row.completed_items,
    totalItems: row.total_items,
    completedBytes: row.completed_bytes,
    totalBytes: row.total_bytes,
    cleanupState: row.cleanup_state as PortableArchiveCleanupState,
    failureReason: row.failure_reason,
    createdAtMs: row.created_at_ms,
    expiresAtMs: row.expires_at_ms,
    updatedAtMs: row.updated_at_ms,
    completedAtMs: row.completed_at_ms,
  };
}

/** SQLite-only DataLifecycle persistence for portable archive operations and pins. */
