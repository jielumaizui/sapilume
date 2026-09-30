import { randomUUID } from 'node:crypto';
import type {
  ConversationHistoryRangeRecord,
  ConversationHistoryStreamRecord,
  HistoryImportOperationRecord,
  HistoryImportPreviewRecord,
} from '../../modules/source-evidence/source-conversation-history-contract.js';
import type { HistoryImportClaim, SourceHistoryRepository } from '../../modules/source-evidence/source-evidence-persistence-contract.js';
import { SourceEvidenceStateCorrupt } from '../../modules/source-evidence/source-evidence-values.js';
import { SqliteSourceDirectoryRepository } from './source-directory-repository.js';

interface StreamRow {
  history_stream_id: string;
  user_id: string;
  agent_registration_id: string;
  connector_installation_id: string;
  surface_id: string;
  native_session_id: string;
  reader_id: string;
  reader_version: number;
  cursor_json: string | null;
  state: string;
  discovery_generation: number;
  created_at_ms: number;
  updated_at_ms: number;
}

interface RangeRow {
  history_range_id: string;
  history_stream_id: string;
  native_range_key: string;
  range_seq: number;
  fidelity: string;
  missing_reason: string | null;
  compression_source: string | null;
  estimated_loss_note: string | null;
  planned_event_count: number;
  content_sha256: string | null;
  content_byte_length: number;
  imported_event_count: number;
  import_state: string;
  import_operation_id: string | null;
  last_observed_generation: number;
  created_at_ms: number;
  updated_at_ms: number;
}

interface OperationRow {
  operation_id: string;
  history_stream_id: string;
  state: string;
  claim_token: string | null;
  lease_until_ms: number | null;
  attempt_count: number;
  next_retry_at_ms: number | null;
  authorization_permission_id: string;
  authorization_generation: number;
  range_set_digest: string;
  reader_id: string;
  reader_version: number;
  deadline_at_ms: number;
  planned_event_count: number;
  imported_event_count: number;
  last_error_code: string | null;
  started_at_ms: number | null;
  finished_at_ms: number | null;
  created_at_ms: number;
  updated_at_ms: number;
}

interface PreviewRow {
  preview_id: string;
  request_id: string;
  user_id: string;
  history_stream_id: string;
  range_set_digest: string;
  compressed_range_count: number;
  planned_event_count: number;
  display_json: string;
  status: string;
  created_at_ms: number;
  expires_at_ms: number;
  confirmed_at_ms: number | null;
  import_operation_id: string | null;
}

const STREAM_COLUMNS = `history_stream_id, user_id, agent_registration_id,
  connector_installation_id, surface_id, native_session_id, reader_id, reader_version,
  cursor_json, state, discovery_generation, created_at_ms, updated_at_ms`;

const RANGE_COLUMNS = `history_range_id, history_stream_id, native_range_key, range_seq,
  fidelity, missing_reason, compression_source, estimated_loss_note, planned_event_count,
  content_sha256, content_byte_length, imported_event_count, import_state, import_operation_id, last_observed_generation,
  created_at_ms, updated_at_ms`;

const OPERATION_COLUMNS = `operation_id, history_stream_id, state, claim_token, lease_until_ms,
  attempt_count, next_retry_at_ms, authorization_permission_id, authorization_generation, range_set_digest, reader_id,
  reader_version, deadline_at_ms, planned_event_count, imported_event_count, last_error_code,
  started_at_ms, finished_at_ms, created_at_ms, updated_at_ms`;

const PREVIEW_COLUMNS = `preview_id, request_id, user_id, history_stream_id, range_set_digest,
  compressed_range_count, planned_event_count, display_json, status, created_at_ms,
  expires_at_ms, confirmed_at_ms, import_operation_id`;

function streamStateFromRow(state: string): ConversationHistoryStreamRecord['state'] {
  switch (state) {
    case 'ACTIVE':
    case 'COMPLETED':
      return state;
    default:
      throw new SourceEvidenceStateCorrupt();
  }
}

function streamFromRow(row: StreamRow | undefined): ConversationHistoryStreamRecord | null {
  if (row === undefined) return null;
  return {
    historyStreamId: row.history_stream_id,
    userId: row.user_id,
    agentRegistrationId: row.agent_registration_id,
    connectorInstallationId: row.connector_installation_id,
    surfaceId: row.surface_id,
    nativeSessionId: row.native_session_id,
    readerId: row.reader_id,
    readerVersion: row.reader_version,
    cursorJson: row.cursor_json,
    state: streamStateFromRow(row.state),
    discoveryGeneration: row.discovery_generation,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function rangeFromRow(row: RangeRow | undefined): ConversationHistoryRangeRecord | null {
  if (row === undefined) return null;
  if (
    !['ORIGINAL_COMPLETE', 'ORIGINAL_PARTIAL', 'COMPRESSED', 'UNAVAILABLE'].includes(row.fidelity) ||
    !['PENDING', 'AWAITING_CONFIRMATION', 'IMPORTED', 'SKIPPED_UNAVAILABLE'].includes(row.import_state)
  )
    throw new SourceEvidenceStateCorrupt();
  return {
    historyRangeId: row.history_range_id,
    historyStreamId: row.history_stream_id,
    nativeRangeKey: row.native_range_key,
    rangeSeq: row.range_seq,
    fidelity: row.fidelity as ConversationHistoryRangeRecord['fidelity'],
    missingReason: row.missing_reason,
    compressionSource: row.compression_source,
    estimatedLossNote: row.estimated_loss_note,
    plannedEventCount: row.planned_event_count,
    contentSha256: row.content_sha256,
    contentByteLength: row.content_byte_length,
    importedEventCount: row.imported_event_count,
    importState: row.import_state as ConversationHistoryRangeRecord['importState'],
    importOperationId: row.import_operation_id,
    lastObservedGeneration: row.last_observed_generation,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function operationFromRow(row: OperationRow | undefined): HistoryImportOperationRecord | null {
  if (row === undefined) return null;
  if (!['PENDING', 'RUNNING', 'COMPLETED', 'REVOKED', 'FAILED'].includes(row.state)) {
    throw new SourceEvidenceStateCorrupt();
  }
  return {
    operationId: row.operation_id,
    historyStreamId: row.history_stream_id,
    state: row.state as HistoryImportOperationRecord['state'],
    claimToken: row.claim_token,
    leaseUntilMs: row.lease_until_ms,
    attemptCount: row.attempt_count,
    nextRetryAtMs: row.next_retry_at_ms,
    authorizationPermissionId: row.authorization_permission_id,
    authorizationGeneration: row.authorization_generation,
    rangeSetDigest: row.range_set_digest,
    readerId: row.reader_id,
    readerVersion: row.reader_version,
    deadlineAtMs: row.deadline_at_ms,
    plannedEventCount: row.planned_event_count,
    importedEventCount: row.imported_event_count,
    lastErrorCode: row.last_error_code,
    startedAtMs: row.started_at_ms,
    finishedAtMs: row.finished_at_ms,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function previewFromRow(row: PreviewRow | undefined): HistoryImportPreviewRecord | null {
  if (row === undefined) return null;
  if (!['ACTIVE', 'CONFIRMED', 'EXPIRED'].includes(row.status)) throw new SourceEvidenceStateCorrupt();
  return {
    previewId: row.preview_id,
    requestId: row.request_id,
    userId: row.user_id,
    historyStreamId: row.history_stream_id,
    rangeSetDigest: row.range_set_digest,
    compressedRangeCount: row.compressed_range_count,
    plannedEventCount: row.planned_event_count,
    displayJson: row.display_json,
    status: row.status as HistoryImportPreviewRecord['status'],
    createdAtMs: row.created_at_ms,
    expiresAtMs: row.expires_at_ms,
    confirmedAtMs: row.confirmed_at_ms,
    importOperationId: row.import_operation_id,
  };
}

/** SQLite SourceEvidence leaf for history streams, ranges, import operations and previews. */
export abstract class SqliteSourceHistoryRepository extends SqliteSourceDirectoryRepository implements SourceHistoryRepository {
  findHistoryStream(historyStreamId: string): ConversationHistoryStreamRecord | null {
    return streamFromRow(this.db.get<StreamRow>(`SELECT ${STREAM_COLUMNS} FROM se_conversation_history_streams WHERE history_stream_id = ?`, historyStreamId));
  }

  findHistoryStreamByIdentity(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    surfaceId: string;
    nativeSessionId: string;
  }): ConversationHistoryStreamRecord | null {
    return streamFromRow(
      this.db.get<StreamRow>(
        `SELECT ${STREAM_COLUMNS} FROM se_conversation_history_streams
       WHERE agent_registration_id = ? AND connector_installation_id = ?
         AND surface_id = ? AND native_session_id = ?`,
        input.agentRegistrationId,
        input.connectorInstallationId,
        input.surfaceId,
        input.nativeSessionId,
      ),
    );
  }

  listHistoryStreams(userId: string): ConversationHistoryStreamRecord[] {
    return this.db
      .all<StreamRow>(
        `SELECT ${STREAM_COLUMNS} FROM se_conversation_history_streams
         WHERE user_id = ? ORDER BY created_at_ms, history_stream_id`,
        userId,
      )
      .map((row) => {
        const stream = streamFromRow(row);
        if (stream === null) throw new SourceEvidenceStateCorrupt();
        return stream;
      });
  }

  listHistoryStreamsPage(input: {
    userId: string;
    agentRegistrationId: string | null;
    afterCreatedAtMs: number | null;
    afterHistoryStreamId: string | null;
    limit: number;
  }): ConversationHistoryStreamRecord[] {
    const filters = ['user_id = ?'];
    const values: Array<string | number> = [input.userId];
    if (input.agentRegistrationId !== null) {
      filters.push('agent_registration_id = ?');
      values.push(input.agentRegistrationId);
    }
    if (input.afterCreatedAtMs !== null && input.afterHistoryStreamId !== null) {
      filters.push('(created_at_ms > ? OR (created_at_ms = ? AND history_stream_id > ?))');
      values.push(input.afterCreatedAtMs, input.afterCreatedAtMs, input.afterHistoryStreamId);
    }
    values.push(input.limit);
    return this.db
      .all<StreamRow>(
        `SELECT ${STREAM_COLUMNS} FROM se_conversation_history_streams
       WHERE ${filters.join(' AND ')}
       ORDER BY created_at_ms, history_stream_id LIMIT ?`,
        ...values,
      )
      .map((row) => {
        const stream = streamFromRow(row);
        if (stream === null) throw new SourceEvidenceStateCorrupt();
        return stream;
      });
  }

  insertHistoryStream(record: ConversationHistoryStreamRecord): void {
    this.db.run(
      `INSERT INTO se_conversation_history_streams (${STREAM_COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.historyStreamId,
      record.userId,
      record.agentRegistrationId,
      record.connectorInstallationId,
      record.surfaceId,
      record.nativeSessionId,
      record.readerId,
      record.readerVersion,
      record.cursorJson,
      record.state,
      record.discoveryGeneration,
      record.createdAtMs,
      record.updatedAtMs,
    );
  }

  replaceEmptyHistoryStreamReader(input: { historyStreamId: string; readerId: string; previousVersion: number; nextVersion: number; nowMs: number }): boolean {
    if (input.nextVersion <= input.previousVersion) return false;
    return (
      this.db.run(
        `UPDATE se_conversation_history_streams
         SET reader_version = ?, cursor_json = NULL, state = 'ACTIVE',
             discovery_generation = discovery_generation + 1, updated_at_ms = ?
         WHERE history_stream_id = ? AND reader_id = ? AND reader_version = ?
           AND NOT EXISTS (SELECT 1 FROM se_conversation_history_ranges WHERE history_stream_id = ?)
           AND NOT EXISTS (SELECT 1 FROM se_history_import_operations WHERE history_stream_id = ?)
           AND NOT EXISTS (SELECT 1 FROM se_history_import_previews WHERE history_stream_id = ?)`,
        input.nextVersion,
        input.nowMs,
        input.historyStreamId,
        input.readerId,
        input.previousVersion,
        input.historyStreamId,
        input.historyStreamId,
        input.historyStreamId,
      ).changes === 1
    );
  }

  restartHistoryStreamDiscovery(historyStreamId: string, nowMs: number): void {
    if (
      this.db.run(
        `UPDATE se_conversation_history_streams
       SET cursor_json = NULL, state = 'ACTIVE',
           discovery_generation = discovery_generation + 1, updated_at_ms = ?
       WHERE history_stream_id = ?`,
        nowMs,
        historyStreamId,
      ).changes !== 1
    )
      throw new SourceEvidenceStateCorrupt();
  }

  updateHistoryStreamDiscovery(input: {
    historyStreamId: string;
    cursorJson: string | null;
    state: ConversationHistoryStreamRecord['state'];
    nowMs: number;
  }): void {
    this.db.run(
      `UPDATE se_conversation_history_streams
       SET cursor_json = ?, state = ?, updated_at_ms = ?
       WHERE history_stream_id = ?`,
      input.cursorJson,
      input.state,
      input.nowMs,
      input.historyStreamId,
    );
  }

  listHistoryRanges(historyStreamId: string): ConversationHistoryRangeRecord[] {
    return this.db
      .all<RangeRow>(
        `SELECT ${RANGE_COLUMNS} FROM se_conversation_history_ranges
         WHERE history_stream_id = ? ORDER BY range_seq`,
        historyStreamId,
      )
      .map((row) => {
        const range = rangeFromRow(row);
        if (range === null) throw new SourceEvidenceStateCorrupt();
        return range;
      });
  }

  listHistoryRangesPage(input: { historyStreamId: string; afterRangeSeq: number | null; limit: number }): ConversationHistoryRangeRecord[] {
    return this.db
      .all<RangeRow>(
        `SELECT ${RANGE_COLUMNS} FROM se_conversation_history_ranges
         WHERE history_stream_id = ?${input.afterRangeSeq === null ? '' : ' AND range_seq > ?'}
         ORDER BY range_seq LIMIT ?`,
        ...(input.afterRangeSeq === null ? [input.historyStreamId, input.limit] : [input.historyStreamId, input.afterRangeSeq, input.limit]),
      )
      .map((row) => {
        const range = rangeFromRow(row);
        if (range === null) throw new SourceEvidenceStateCorrupt();
        return range;
      });
  }

  findHistoryRangesByNativeKeys(input: { historyStreamId: string; nativeRangeKeys: readonly string[] }): ConversationHistoryRangeRecord[] {
    if (input.nativeRangeKeys.length === 0) return [];
    const keys = [...new Set(input.nativeRangeKeys)];
    const placeholders = keys.map(() => '?').join(', ');
    return this.db
      .all<RangeRow>(
        `SELECT ${RANGE_COLUMNS} FROM se_conversation_history_ranges
       WHERE history_stream_id = ? AND native_range_key IN (${placeholders})`,
        input.historyStreamId,
        ...keys,
      )
      .map((row) => {
        const range = rangeFromRow(row);
        if (range === null) throw new SourceEvidenceStateCorrupt();
        return range;
      });
  }

  nextHistoryRangeSequence(historyStreamId: string): number {
    const row = this.db.get<{ next_sequence: number }>(
      `SELECT COALESCE(MAX(range_seq) + 1, 0) AS next_sequence
       FROM se_conversation_history_ranges WHERE history_stream_id = ?`,
      historyStreamId,
    );
    if (row === undefined || !Number.isSafeInteger(row.next_sequence)) {
      throw new SourceEvidenceStateCorrupt();
    }
    return row.next_sequence;
  }

  countHistoryRanges(historyStreamId: string): number {
    const count = this.db.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM se_conversation_history_ranges WHERE history_stream_id = ?`,
      historyStreamId,
    )?.count;
    if (count === undefined) throw new SourceEvidenceStateCorrupt();
    return count;
  }

  listFailedHistoryImportOperations(): HistoryImportOperationRecord[] {
    return this.db
      .all<OperationRow>(
        `SELECT ${OPERATION_COLUMNS} FROM se_history_import_operations
         WHERE state = 'FAILED' ORDER BY finished_at_ms, operation_id`,
      )
      .map((row) => {
        const operation = operationFromRow(row);
        if (operation === null) throw new SourceEvidenceStateCorrupt();
        return operation;
      });
  }

  insertHistoryRange(record: ConversationHistoryRangeRecord): void {
    this.db.run(
      `INSERT INTO se_conversation_history_ranges (${RANGE_COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.historyRangeId,
      record.historyStreamId,
      record.nativeRangeKey,
      record.rangeSeq,
      record.fidelity,
      record.missingReason,
      record.compressionSource,
      record.estimatedLossNote,
      record.plannedEventCount,
      record.contentSha256,
      record.contentByteLength,
      record.importedEventCount,
      record.importState,
      record.importOperationId,
      record.lastObservedGeneration,
      record.createdAtMs,
      record.updatedAtMs,
    );
  }

  observeExistingHistoryRange(input: {
    historyRangeId: string;
    expectedPriorGeneration: number;
    discoveryGeneration: number;
    contentSha256: string | null;
    contentByteLength: number;
    nowMs: number;
  }): boolean {
    return (
      this.db.run(
        `UPDATE se_conversation_history_ranges
       SET last_observed_generation = ?,
           content_sha256 = COALESCE(content_sha256, ?),
           content_byte_length = CASE WHEN content_sha256 IS NULL THEN ? ELSE content_byte_length END,
           updated_at_ms = ?
       WHERE history_range_id = ? AND last_observed_generation = ?`,
        input.discoveryGeneration,
        input.contentSha256,
        input.contentByteLength,
        input.nowMs,
        input.historyRangeId,
        input.expectedPriorGeneration,
      ).changes === 1
    );
  }

  countHistoryRangesNotObserved(historyStreamId: string, discoveryGeneration: number): number {
    const count = this.db.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM se_conversation_history_ranges
       WHERE history_stream_id = ? AND last_observed_generation < ?`,
      historyStreamId,
      discoveryGeneration,
    )?.count;
    if (count === undefined) throw new SourceEvidenceStateCorrupt();
    return count;
  }

  bindHistoryRangesToOperation(input: { operationId: string; historyRangeIds: readonly string[]; releaseConfirmationGate: boolean; nowMs: number }): number {
    if (input.historyRangeIds.length === 0) return 0;
    const fromState = input.releaseConfirmationGate ? 'AWAITING_CONFIRMATION' : 'PENDING';
    let bound = 0;
    for (const historyRangeId of new Set(input.historyRangeIds)) {
      bound += this.db.run(
        `UPDATE se_conversation_history_ranges
         SET import_operation_id = ?, import_state = 'PENDING', updated_at_ms = ?
         WHERE history_range_id = ? AND import_operation_id IS NULL AND import_state = ?`,
        input.operationId,
        input.nowMs,
        historyRangeId,
        fromState,
      ).changes;
    }
    return bound;
  }

  completeHistoryRange(historyRangeId: string, importedEventCount: number, nowMs: number): void {
    if (
      this.db.run(
        `UPDATE se_conversation_history_ranges
       SET import_state = 'IMPORTED', imported_event_count = ?, updated_at_ms = ?
       WHERE history_range_id = ? AND import_state = 'PENDING' AND import_operation_id IS NOT NULL`,
        importedEventCount,
        nowMs,
        historyRangeId,
      ).changes !== 1
    )
      throw new SourceEvidenceStateCorrupt();
  }

  releaseHistoryImportOperationRanges(operationId: string, nowMs: number): number {
    return this.db.run(
      `UPDATE se_conversation_history_ranges
       SET import_operation_id = NULL,
           import_state = CASE WHEN fidelity = 'COMPRESSED' THEN 'AWAITING_CONFIRMATION' ELSE 'PENDING' END,
           updated_at_ms = ?
       WHERE import_operation_id = ? AND import_state = 'PENDING'`,
      nowMs,
      operationId,
    ).changes;
  }

  listHistoryImportOperationRanges(operationId: string): ConversationHistoryRangeRecord[] {
    return this.db
      .all<RangeRow>(
        `SELECT ${RANGE_COLUMNS} FROM se_conversation_history_ranges
         WHERE import_operation_id = ? ORDER BY range_seq`,
        operationId,
      )
      .map((row) => {
        const range = rangeFromRow(row);
        if (range === null) throw new SourceEvidenceStateCorrupt();
        return range;
      });
  }

  insertHistoryImportOperation(record: HistoryImportOperationRecord): void {
    this.db.run(
      `INSERT INTO se_history_import_operations (${OPERATION_COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.operationId,
      record.historyStreamId,
      record.state,
      record.claimToken,
      record.leaseUntilMs,
      record.attemptCount,
      record.nextRetryAtMs,
      record.authorizationPermissionId,
      record.authorizationGeneration,
      record.rangeSetDigest,
      record.readerId,
      record.readerVersion,
      record.deadlineAtMs,
      record.plannedEventCount,
      record.importedEventCount,
      record.lastErrorCode,
      record.startedAtMs,
      record.finishedAtMs,
      record.createdAtMs,
      record.updatedAtMs,
    );
  }

  findHistoryImportOperation(operationId: string): HistoryImportOperationRecord | null {
    return operationFromRow(this.db.get<OperationRow>(`SELECT ${OPERATION_COLUMNS} FROM se_history_import_operations WHERE operation_id = ?`, operationId));
  }

  claimDueHistoryImportOperations(nowMs: number, limit: number, leaseMs: number): HistoryImportClaim[] {
    return this.db.transaction(() => {
      const due = this.db.all<{ operation_id: string }>(
        `SELECT operation_id FROM se_history_import_operations
         WHERE state = 'PENDING' AND (next_retry_at_ms IS NULL OR next_retry_at_ms <= ?)
           AND claim_token IS NULL
         ORDER BY created_at_ms, operation_id
         LIMIT ?`,
        nowMs,
        limit,
      );
      if (due.length === 0) return [];
      const claimedAtMs = Date.now();
      const leaseUntilMs = claimedAtMs + leaseMs;
      const claims: HistoryImportClaim[] = [];
      for (const row of due) {
        const claimToken = randomUUID();
        const claimed = this.db.run(
          `UPDATE se_history_import_operations
           SET state = 'RUNNING', claim_token = ?, lease_until_ms = ?, updated_at_ms = ?
           WHERE operation_id = ? AND state = 'PENDING' AND claim_token IS NULL`,
          claimToken,
          leaseUntilMs,
          claimedAtMs,
          row.operation_id,
        ).changes;
        if (claimed !== 1) throw new SourceEvidenceStateCorrupt();
        const operation = this.findHistoryImportOperation(row.operation_id);
        if (operation === null) throw new SourceEvidenceStateCorrupt();
        claims.push({
          operationId: row.operation_id,
          claimToken,
          leaseUntilMs,
          deadlineAtMs: operation.deadlineAtMs,
        });
      }
      return claims;
    });
  }

  claimedHistoryImportOperation(claimToken: string): HistoryImportOperationRecord | null {
    return operationFromRow(
      this.db.get<OperationRow>(
        `SELECT ${OPERATION_COLUMNS} FROM se_history_import_operations
       WHERE claim_token = ? AND state = 'RUNNING'`,
        claimToken,
      ),
    );
  }

  renewHistoryImportClaim(claimToken: string, leaseUntilMs: number, nowMs: number): boolean {
    return (
      this.db.run(
        `UPDATE se_history_import_operations SET lease_until_ms = ?, updated_at_ms = ?
       WHERE claim_token = ? AND state = 'RUNNING'`,
        leaseUntilMs,
        nowMs,
        claimToken,
      ).changes === 1
    );
  }

  beginHistoryImportExecution(operationId: string, nowMs: number): void {
    this.db.run(
      `UPDATE se_history_import_operations
       SET started_at_ms = COALESCE(started_at_ms, ?), updated_at_ms = ?
       WHERE operation_id = ? AND state = 'RUNNING'`,
      nowMs,
      nowMs,
      operationId,
    );
  }

  completeHistoryImportOperation(
    claimToken: string,
    input: {
      state: 'COMPLETED' | 'REVOKED';
      importedEventCount: number;
      lastErrorCode: string | null;
      finishedAtMs: number;
    },
  ): void {
    if (
      this.db.run(
        `UPDATE se_history_import_operations
       SET state = ?, imported_event_count = ?, last_error_code = ?, finished_at_ms = ?,
           claim_token = NULL, lease_until_ms = NULL, next_retry_at_ms = NULL, updated_at_ms = ?
       WHERE claim_token = ? AND state = 'RUNNING'`,
        input.state,
        input.importedEventCount,
        input.lastErrorCode,
        input.finishedAtMs,
        input.finishedAtMs,
        claimToken,
      ).changes !== 1
    )
      throw new SourceEvidenceStateCorrupt();
  }

  failHistoryImportClaim(
    claimToken: string,
    input: {
      errorCode: string;
      importedEventCount: number;
      nextRetryAtMs: number | null;
      terminal: boolean;
      failedAtMs: number;
    },
  ): void {
    if (
      this.db.run(
        `UPDATE se_history_import_operations
       SET state = ?, imported_event_count = ?, last_error_code = ?, next_retry_at_ms = ?, finished_at_ms = ?,
           attempt_count = attempt_count + 1,
           claim_token = NULL, lease_until_ms = NULL, updated_at_ms = ?
       WHERE claim_token = ? AND state = 'RUNNING'`,
        input.terminal ? 'FAILED' : 'PENDING',
        input.importedEventCount,
        input.errorCode,
        input.nextRetryAtMs,
        input.terminal ? input.failedAtMs : null,
        input.failedAtMs,
        claimToken,
      ).changes !== 1
    )
      throw new SourceEvidenceStateCorrupt();
  }

  recoverExpiredHistoryImportClaims(nowMs: number): number {
    return this.db.run(
      `UPDATE se_history_import_operations
       SET state = 'PENDING', next_retry_at_ms = ?, last_error_code = 'CLAIM_EXPIRED',
           claim_token = NULL, lease_until_ms = NULL, updated_at_ms = ?
       WHERE state = 'RUNNING' AND lease_until_ms < ?`,
      nowMs,
      nowMs,
      nowMs,
    ).changes;
  }

  insertHistoryImportPreview(record: HistoryImportPreviewRecord): void {
    this.db.run(
      `INSERT INTO se_history_import_previews (${PREVIEW_COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.previewId,
      record.requestId,
      record.userId,
      record.historyStreamId,
      record.rangeSetDigest,
      record.compressedRangeCount,
      record.plannedEventCount,
      record.displayJson,
      record.status,
      record.createdAtMs,
      record.expiresAtMs,
      record.confirmedAtMs,
      record.importOperationId,
    );
  }

  findHistoryImportPreview(previewId: string): HistoryImportPreviewRecord | null {
    return previewFromRow(this.db.get<PreviewRow>(`SELECT ${PREVIEW_COLUMNS} FROM se_history_import_previews WHERE preview_id = ?`, previewId));
  }

  findHistoryImportPreviewByRequest(userId: string, requestId: string): HistoryImportPreviewRecord | null {
    return previewFromRow(
      this.db.get<PreviewRow>(
        `SELECT ${PREVIEW_COLUMNS} FROM se_history_import_previews
       WHERE user_id = ? AND request_id = ?`,
        userId,
        requestId,
      ),
    );
  }

  confirmHistoryImportPreview(previewId: string, operationId: string, nowMs: number): boolean {
    return (
      this.db.run(
        `UPDATE se_history_import_previews
       SET status = 'CONFIRMED', confirmed_at_ms = ?, import_operation_id = ?
       WHERE preview_id = ? AND status = 'ACTIVE' AND expires_at_ms > ?`,
        nowMs,
        operationId,
        previewId,
        nowMs,
      ).changes === 1
    );
  }

  expireHistoryImportPreviews(nowMs: number, limit: number): number {
    return this.db.run(
      `UPDATE se_history_import_previews
       SET status = 'EXPIRED'
       WHERE preview_id IN (
         SELECT preview_id FROM se_history_import_previews
         WHERE status = 'ACTIVE' AND expires_at_ms <= ?
         ORDER BY expires_at_ms, preview_id
         LIMIT ?
       )`,
      nowMs,
      limit,
    ).changes;
  }
}
