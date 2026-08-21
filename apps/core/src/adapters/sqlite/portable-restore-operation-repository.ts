import { createHash } from 'node:crypto';

import { parsePortableArchiveFileIdentity, type PortableArchiveFileIdentityV1 } from '../../composition/portable-archive-file-identity.js';
import {
  PORTABLE_RESTORE_OPERATION_STATES,
  type PortableRestoreOperationState,
  type PortableRestoreOperationStore,
  type PortableRestoreOperationView,
} from '../../modules/data-lifecycle/portable-restore-operation-contract.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { SqliteDatabase } from './database.js';

interface RestoreRow {
  operation_id: string;
  user_id: string;
  archive_file_identity_json: string;
  preview_binding_digest: string;
  confirmation_binding_digest: string | null;
  expected_store_revision: number;
  expected_active_pair_revision: number;
  target_empty_state_digest: string;
  staging_data_generation_id: string | null;
  staging_generation_path_token: string | null;
  target_restore_epoch: number;
  next_restore_epoch: number;
  state: string;
  handoff_digest: string | null;
  failure_code: string | null;
  cleanup_requested_at_ms: number | null;
  cleanup_completed_at_ms: number | null;
  created_at_ms: number;
  updated_at_ms: number;
  confirmed_at_ms: number | null;
  handed_off_at_ms: number | null;
}

const SELECT = `SELECT * FROM dl_portable_restore_operations`;
const SHA256 = /^[a-f0-9]{64}$/u;

function validNumber(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}
function validText(value: string, maximum = 512): boolean {
  const bytes = Buffer.byteLength(value, 'utf8');
  return bytes >= 1 && bytes <= maximum;
}
function digest(value: unknown): string {
  return createHash('sha256')
    .update(Buffer.from(canonicalJsonScj1(value), 'utf8'))
    .digest('hex');
}

function previewBinding(input: {
  operationId: string;
  userId: string;
  archiveFileIdentity: PortableArchiveFileIdentityV1;
  expectedStoreRevision: number;
  expectedActivePairRevision: number;
  targetEmptyStateDigest: string;
  targetRestoreEpoch: number;
  nextRestoreEpoch: number;
}): string {
  return digest({
    archiveFileIdentity: input.archiveFileIdentity,
    expectedActivePairRevision: input.expectedActivePairRevision,
    expectedStoreRevision: input.expectedStoreRevision,
    nextRestoreEpoch: input.nextRestoreEpoch,
    operationId: input.operationId,
    schema: 'PORTABLE_RESTORE_PREVIEW_BINDING_V1',
    targetEmptyStateDigest: input.targetEmptyStateDigest,
    targetRestoreEpoch: input.targetRestoreEpoch,
    userId: input.userId,
  });
}

function confirmationBinding(row: PortableRestoreOperationView): string {
  return digest({
    archiveFileIdentity: row.archiveFileIdentity,
    expectedActivePairRevision: row.expectedActivePairRevision,
    expectedStoreRevision: row.expectedStoreRevision,
    operationId: row.operationId,
    previewBindingDigest: row.previewBindingDigest,
    schema: 'PORTABLE_RESTORE_CONFIRMATION_BINDING_V1',
    targetEmptyStateDigest: row.targetEmptyStateDigest,
  });
}

function view(row: RestoreRow): PortableRestoreOperationView {
  let archiveFileIdentity: PortableArchiveFileIdentityV1;
  try {
    archiveFileIdentity = parsePortableArchiveFileIdentity(JSON.parse(row.archive_file_identity_json));
  } catch {
    throw new Error('PORTABLE_RESTORE_OPERATION_CORRUPT');
  }
  if (
    !validText(row.operation_id) ||
    !validText(row.user_id) ||
    !PORTABLE_RESTORE_OPERATION_STATES.includes(row.state as PortableRestoreOperationState) ||
    !SHA256.test(row.preview_binding_digest) ||
    (row.confirmation_binding_digest !== null && !SHA256.test(row.confirmation_binding_digest)) ||
    !validNumber(row.expected_store_revision) ||
    !validNumber(row.expected_active_pair_revision) ||
    !SHA256.test(row.target_empty_state_digest) ||
    !validNumber(row.target_restore_epoch) ||
    row.next_restore_epoch <= row.target_restore_epoch ||
    !validNumber(row.next_restore_epoch) ||
    !validNumber(row.created_at_ms) ||
    !validNumber(row.updated_at_ms) ||
    row.updated_at_ms < row.created_at_ms ||
    [row.cleanup_requested_at_ms, row.cleanup_completed_at_ms, row.confirmed_at_ms, row.handed_off_at_ms].some(
      (timestamp) => timestamp !== null && (!validNumber(timestamp) || timestamp < row.created_at_ms || timestamp > row.updated_at_ms),
    ) ||
    (row.staging_data_generation_id === null) !== (row.staging_generation_path_token === null) ||
    (row.handoff_digest !== null && !SHA256.test(row.handoff_digest)) ||
    (row.failure_code !== null && !/^[A-Z0-9_]{1,128}$/u.test(row.failure_code))
  ) {
    throw new Error('PORTABLE_RESTORE_OPERATION_CORRUPT');
  }
  const result: PortableRestoreOperationView = {
    operationId: row.operation_id,
    userId: row.user_id,
    archiveFileIdentity,
    previewBindingDigest: row.preview_binding_digest,
    confirmationBindingDigest: row.confirmation_binding_digest,
    expectedStoreRevision: row.expected_store_revision,
    expectedActivePairRevision: row.expected_active_pair_revision,
    targetEmptyStateDigest: row.target_empty_state_digest,
    stagingDataGenerationId: row.staging_data_generation_id,
    stagingGenerationPathToken: row.staging_generation_path_token,
    targetRestoreEpoch: row.target_restore_epoch,
    nextRestoreEpoch: row.next_restore_epoch,
    state: row.state as PortableRestoreOperationState,
    handoffDigest: row.handoff_digest,
    failureCode: row.failure_code,
    cleanupRequestedAtMs: row.cleanup_requested_at_ms,
    cleanupCompletedAtMs: row.cleanup_completed_at_ms,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
    confirmedAtMs: row.confirmed_at_ms,
    handedOffAtMs: row.handed_off_at_ms,
  };
  const confirmed = result.state !== 'PREVIEWED';
  const staging = ['STAGING', 'VALIDATED', 'HANDOFF_PREPARED', 'HANDED_OFF', 'CLEANUP_PENDING'].includes(result.state);
  const handoff = result.state === 'HANDOFF_PREPARED' || result.state === 'HANDED_OFF';
  if (
    previewBinding(result) !== result.previewBindingDigest ||
    confirmed !== (result.confirmationBindingDigest !== null && result.confirmedAtMs !== null) ||
    staging !== (result.stagingDataGenerationId !== null) ||
    handoff !== (result.handoffDigest !== null) ||
    (result.state === 'HANDED_OFF') !== (result.handedOffAtMs !== null) ||
    (result.state === 'FAILED' || result.state === 'CLEANUP_PENDING') !== (result.failureCode !== null) ||
    (result.confirmationBindingDigest !== null && confirmationBinding(result) !== result.confirmationBindingDigest)
  ) {
    throw new Error('PORTABLE_RESTORE_OPERATION_CORRUPT');
  }
  return Object.freeze(result);
}

export class SqlitePortableRestoreOperationRepository implements PortableRestoreOperationStore {
  constructor(private readonly database: SqliteDatabase) {}

  createPreviewed(input: Parameters<PortableRestoreOperationStore['createPreviewed']>[0]): PortableRestoreOperationView {
    if (
      !validText(input.operationId) ||
      !validText(input.userId) ||
      !validNumber(input.createdAtMs) ||
      !validNumber(input.expectedStoreRevision) ||
      !validNumber(input.expectedActivePairRevision) ||
      !validNumber(input.targetRestoreEpoch) ||
      !validNumber(input.nextRestoreEpoch) ||
      input.nextRestoreEpoch <= input.targetRestoreEpoch ||
      !SHA256.test(input.targetEmptyStateDigest)
    ) {
      throw new Error('PORTABLE_RESTORE_OPERATION_INVALID');
    }
    const identity = parsePortableArchiveFileIdentity(input.archiveFileIdentity);
    const binding = previewBinding({ ...input, archiveFileIdentity: identity });
    this.database.run(
      `
      INSERT INTO dl_portable_restore_operations (
        operation_id, user_id, archive_file_identity_json, preview_binding_digest,
        expected_store_revision, expected_active_pair_revision, target_empty_state_digest,
        target_restore_epoch, next_restore_epoch, state, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PREVIEWED', ?, ?)
    `,
      input.operationId,
      input.userId,
      canonicalJsonScj1(identity),
      binding,
      input.expectedStoreRevision,
      input.expectedActivePairRevision,
      input.targetEmptyStateDigest,
      input.targetRestoreEpoch,
      input.nextRestoreEpoch,
      input.createdAtMs,
      input.createdAtMs,
    );
    return this.find(input.operationId)!;
  }

  find(operationId: string): PortableRestoreOperationView | null {
    const row = this.database.get<RestoreRow>(`${SELECT} WHERE operation_id = ?`, operationId);
    return row === undefined ? null : view(row);
  }

  findForUser(userId: string): PortableRestoreOperationView | null {
    if (!validText(userId)) throw new Error('PORTABLE_RESTORE_OPERATION_INVALID');
    const rows = this.database.all<RestoreRow>(`${SELECT} WHERE user_id = ? ORDER BY operation_id`, userId);
    if (rows.length > 1) throw new Error('PORTABLE_RESTORE_OPERATION_CORRUPT');
    return rows[0] === undefined ? null : view(rows[0]);
  }

  remove(operationId: string, userId: string, expectedUpdatedAtMs: number): boolean {
    if (!validText(operationId) || !validText(userId) || !validNumber(expectedUpdatedAtMs)) return false;
    return (
      this.database.run(
        `
      DELETE FROM dl_portable_restore_operations
      WHERE operation_id = ? AND user_id = ? AND updated_at_ms = ?
    `,
        operationId,
        userId,
        expectedUpdatedAtMs,
      ).changes === 1
    );
  }

  confirm(input: Parameters<PortableRestoreOperationStore['confirm']>[0]): boolean {
    if (!validNumber(input.confirmedAtMs)) return false;
    const current = this.find(input.operationId);
    if (
      current === null ||
      current.state !== 'PREVIEWED' ||
      current.previewBindingDigest !== input.expectedPreviewBindingDigest ||
      current.targetEmptyStateDigest !== input.targetEmptyStateDigest ||
      canonicalJsonScj1(current.archiveFileIdentity) !== canonicalJsonScj1(parsePortableArchiveFileIdentity(input.archiveFileIdentity))
    )
      return false;
    const confirmation = confirmationBinding(current);
    return (
      this.database.run(
        `
      UPDATE dl_portable_restore_operations
      SET state = 'CONFIRMED', confirmation_binding_digest = ?, confirmed_at_ms = ?, updated_at_ms = ?
      WHERE operation_id = ? AND state = 'PREVIEWED' AND preview_binding_digest = ? AND target_empty_state_digest = ?
        AND updated_at_ms <= ?
    `,
        confirmation,
        input.confirmedAtMs,
        input.confirmedAtMs,
        input.operationId,
        input.expectedPreviewBindingDigest,
        input.targetEmptyStateDigest,
        input.confirmedAtMs,
      ).changes === 1
    );
  }

  beginStaging(input: Parameters<PortableRestoreOperationStore['beginStaging']>[0]): boolean {
    if (!validText(input.stagingDataGenerationId, 128) || !validText(input.stagingGenerationPathToken, 4096) || !validNumber(input.nowMs)) return false;
    return (
      this.database.run(
        `
      UPDATE dl_portable_restore_operations
      SET state = 'STAGING', staging_data_generation_id = ?, staging_generation_path_token = ?, updated_at_ms = ?
      WHERE operation_id = ? AND state = 'CONFIRMED' AND updated_at_ms <= ?
    `,
        input.stagingDataGenerationId,
        input.stagingGenerationPathToken,
        input.nowMs,
        input.operationId,
        input.nowMs,
      ).changes === 1
    );
  }

  markValidated(operationId: string, nowMs: number): boolean {
    if (!validNumber(nowMs)) return false;
    return this.transition(operationId, 'STAGING', 'VALIDATED', nowMs);
  }

  prepareHandoff(operationId: string, handoffDigest: string, nowMs: number): boolean {
    if (!SHA256.test(handoffDigest) || !validNumber(nowMs)) return false;
    return (
      this.database.run(
        `
      UPDATE dl_portable_restore_operations SET state = 'HANDOFF_PREPARED', handoff_digest = ?, updated_at_ms = ?
      WHERE operation_id = ? AND state = 'VALIDATED' AND updated_at_ms <= ?
    `,
        handoffDigest,
        nowMs,
        operationId,
        nowMs,
      ).changes === 1
    );
  }

  markHandedOff(operationId: string, nowMs: number): boolean {
    if (!validNumber(nowMs)) return false;
    return (
      this.database.run(
        `
      UPDATE dl_portable_restore_operations SET state = 'HANDED_OFF', handed_off_at_ms = ?, updated_at_ms = ?
      WHERE operation_id = ? AND state = 'HANDOFF_PREPARED' AND updated_at_ms <= ?
    `,
        nowMs,
        nowMs,
        operationId,
        nowMs,
      ).changes === 1
    );
  }

  markCleanupPending(operationId: string, failureCode: string, nowMs: number): boolean {
    if (!/^[A-Z0-9_]{1,128}$/u.test(failureCode) || !validNumber(nowMs)) return false;
    return (
      this.database.run(
        `
      UPDATE dl_portable_restore_operations
      SET state = 'CLEANUP_PENDING', handoff_digest = NULL,
          failure_code = ?, cleanup_requested_at_ms = ?, updated_at_ms = ?
      WHERE operation_id = ? AND state IN ('STAGING', 'VALIDATED', 'HANDOFF_PREPARED') AND updated_at_ms <= ?
    `,
        failureCode,
        nowMs,
        nowMs,
        operationId,
        nowMs,
      ).changes === 1
    );
  }

  failAfterCleanup(operationId: string, failureCode: string, nowMs: number): boolean {
    if (!/^[A-Z0-9_]{1,128}$/u.test(failureCode) || !validNumber(nowMs)) return false;
    return (
      this.database.run(
        `
      UPDATE dl_portable_restore_operations
      SET state = 'FAILED', failure_code = ?, cleanup_completed_at_ms = ?,
          staging_data_generation_id = NULL, staging_generation_path_token = NULL, updated_at_ms = ?
      WHERE operation_id = ? AND state IN ('CONFIRMED', 'CLEANUP_PENDING') AND updated_at_ms <= ?
    `,
        failureCode,
        nowMs,
        nowMs,
        operationId,
        nowMs,
      ).changes === 1
    );
  }

  private transition(operationId: string, from: PortableRestoreOperationState, to: PortableRestoreOperationState, nowMs: number): boolean {
    return (
      this.database.run(
        `
      UPDATE dl_portable_restore_operations SET state = ?, updated_at_ms = ?
      WHERE operation_id = ? AND state = ? AND updated_at_ms <= ?
    `,
        to,
        nowMs,
        operationId,
        from,
        nowMs,
      ).changes === 1
    );
  }
}
