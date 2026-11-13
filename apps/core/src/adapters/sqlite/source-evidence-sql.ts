import type { ImportFileMode } from '../../modules/source-evidence/source-evidence-contract.js';
import type { SqliteDatabase } from './database.js';

export const SOURCE_COLUMNS = `
  source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
  connector_installation_id, native_session_id, source_generation, conversation_capture_generation,
  lifecycle_state, created_at_ms
`;

export const REVISION_COLUMNS = `
  source_revision_id, source_id, parent_source_revision_id, revision_seq,
  revision_kind, completeness, origin, content_id, cwd_hint, native_turn_id,
  permission_generation_observed, deletion_generation_observed,
  occurred_at_ms, captured_at_ms, committed_at_ms
`;

export const EVIDENCE_COLUMNS = `
  evidence_id, source_revision_id, role, fragment_ordinal,
  agent_registration_id, created_at_ms
`;

export const SPAN_COLUMNS = `
  evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte,
  quote_sha256, line_start, line_end, created_at_ms
`;

export const IMPORT_RECEIPT_SELECT = `SELECT import_request_id, user_id, source_id,
  source_revision_id, expected_source_revision_id, evidence_id, primary_evidence_span_id,
  file_origin_id, import_mode, original_sha256, canonical_sha256,
  distillation_operation_id, terminal_result, created_at_ms, completed_at_ms,
  source_deleted_at_ms
  FROM se_import_receipts WHERE import_request_id = ?`;

export const IMPORT_RECEIPT_INSERT = `INSERT INTO se_import_receipts (
  import_request_id, user_id, source_id, source_revision_id, expected_source_revision_id, evidence_id,
  primary_evidence_span_id, file_origin_id, import_mode,
  original_sha256, canonical_sha256, distillation_operation_id, terminal_result,
  created_at_ms, completed_at_ms, source_deleted_at_ms
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL)`;

export function insertImportReceiptRow(
  db: SqliteDatabase,
  input: {
    importRequestId: string;
    userId: string;
    sourceId: string;
    sourceRevisionId: string;
    expectedSourceRevisionId: string | null;
    evidenceId: string;
    primaryEvidenceSpanId: string;
    fileOriginId: string;
    mode: ImportFileMode;
    originalSha256: string;
    canonicalSha256: string;
    distillationOperationId: string | null;
    createdAtMs: number;
  },
): void {
  db.run(
    IMPORT_RECEIPT_INSERT,
    input.importRequestId,
    input.userId,
    input.sourceId,
    input.sourceRevisionId,
    input.expectedSourceRevisionId,
    input.evidenceId,
    input.primaryEvidenceSpanId,
    input.fileOriginId,
    input.mode,
    rawSha256(input.originalSha256),
    rawSha256(input.canonicalSha256),
    input.distillationOperationId,
    input.createdAtMs,
  );
}

export const CONNECTOR_TURN_FACTS_SELECT = `SELECT connector_turn_id AS connectorTurnId,
  CASE WHEN acceptance_order_known = 1 THEN acceptance_seq END AS acceptanceSeq,
  stop_cycle AS stopCycle, origin, source_revision_id AS sourceRevisionId,
  capture_source_id AS captureSourceId, agent_registration_id AS agentRegistrationId,
  connector_installation_id AS connectorInstallationId, native_session_id AS nativeSessionId,
  native_turn_id AS nativeTurnId, event_kind AS eventKind, 'sha256:' || payload_sha256 AS payloadSha256
  FROM se_connector_turns`;

// These expressions match the v66 indexes; neither query reads conversation payloads.
export const CONNECTOR_LIVE_ORDER = `CASE WHEN origin = 'LIVE'
  THEN CASE WHEN acceptance_order_known = 1 THEN acceptance_seq END ELSE first_live_observation_seq END`;
export const CONNECTOR_UNKNOWN_LIVE_ORDER = `(origin = 'LIVE' AND acceptance_order_known = 0)
  OR (origin = 'HISTORY_BACKFILL' AND live_observed_at_ms IS NOT NULL AND first_live_observation_seq IS NULL)`;
export const CONNECTOR_LIVE_FACTS_SELECT = CONNECTOR_TURN_FACTS_SELECT.replace(
  'FROM se_connector_turns',
  `, native_event_json AS nativeEventJson, ${CONNECTOR_LIVE_ORDER} AS liveObservationSeq,
    CASE WHEN origin = 'LIVE' THEN continuity_gap_code IS NOT NULL
      ELSE first_live_observation_has_gap END AS liveObservationHasGap FROM se_connector_turns`,
);

export const CONNECTOR_LIVE_WINDOW_SQL = `WITH scope AS (SELECT ? AS source, ? AS before_seq),
  last_user AS (SELECT MAX(${CONNECTOR_LIVE_ORDER}) AS seq FROM se_connector_turns, scope
    WHERE capture_source_id = scope.source AND (${CONNECTOR_LIVE_ORDER}) < scope.before_seq AND event_kind = 'USER_PROMPT_SUBMITTED')
  ${CONNECTOR_LIVE_FACTS_SELECT} WHERE capture_source_id = (SELECT source FROM scope)
    AND (${CONNECTOR_LIVE_ORDER}) < (SELECT before_seq FROM scope)
    AND (${CONNECTOR_LIVE_ORDER}) >= (SELECT seq FROM last_user) ORDER BY (${CONNECTOR_LIVE_ORDER}) DESC`;
export const CONNECTOR_UNKNOWN_LIVE_QUERY = `SELECT 1 FROM se_connector_turns
  WHERE capture_source_id = ? AND (${CONNECTOR_UNKNOWN_LIVE_ORDER})`;

export const CONNECTOR_INBOX_SELECT = `SELECT turn.acceptance_seq, inbox.inbox_id,
       inbox.connector_turn_id, inbox.bridge_request_id,
       turn.agent_registration_id, turn.connector_installation_id,
       turn.native_session_id, turn.native_turn_id, turn.event_kind, turn.native_event_json,
       turn.agent_session_generation_observed, turn.permission_generation_observed,
       turn.deletion_generation_observed, turn.stop_cycle, turn.stop_hook_active,
       turn.origin, turn.history_range_id, turn.history_range_fidelity, turn.live_observed_at_ms,
       turn.native_cursor, turn.continuity_gap_code, turn.continuity_gap_after_cursor,
       turn.payload_sha256, inbox.payload, turn.cwd_hint, turn.occurred_at_ms,
       turn.captured_at_ms, turn.capture_source_id, turn.source_revision_id, inbox.received_at_ms,
       inbox.status, inbox.retry_count, inbox.due_at_ms, inbox.last_error_code,
       inbox.claim_token, inbox.claimed_at_ms, inbox.lease_until_ms
  FROM se_connector_inbox AS inbox
  JOIN se_connector_turns AS turn USING (connector_turn_id)`;

// Only accepted/running/retry work can precede a claim. Traverse the existing
// bounded inbox queue first, never the unbounded retained conversation history.
export const CONNECTOR_EARLIER_PENDING_SELECT = `SELECT 1
  FROM se_connector_inbox AS earlier_inbox INDEXED BY se_connector_inbox_due
  CROSS JOIN se_connector_turns AS earlier_turn
    ON earlier_turn.connector_turn_id = earlier_inbox.connector_turn_id
  WHERE earlier_inbox.status IN ('accepted', 'running', 'retry_wait')
    AND earlier_turn.agent_registration_id = turn.agent_registration_id
    AND earlier_turn.connector_installation_id = turn.connector_installation_id
    AND earlier_turn.native_session_id = turn.native_session_id
    AND earlier_turn.acceptance_seq < turn.acceptance_seq`;

export const CONNECTOR_HAS_EARLIER_SQL = `SELECT 1
  FROM se_connector_inbox AS inbox
  JOIN se_connector_turns AS turn USING (connector_turn_id)
  WHERE inbox.inbox_id = ? AND EXISTS (${CONNECTOR_EARLIER_PENDING_SELECT})`;

// Initial acceptance is ready even after a wall-clock rollback. Keep retries
// due-gated and split the ranges so future retries are not scanned for readiness.
export const DUE_CONNECTOR_INBOX_SQL = `WITH candidates AS (
    SELECT inbox_id, connector_turn_id, due_at_ms
    FROM se_connector_inbox INDEXED BY se_connector_inbox_claim_order
    WHERE status IN ('accepted', 'retry_wait') AND due_at_ms <= ? AND claim_token IS NULL
    UNION ALL
    SELECT inbox_id, connector_turn_id, due_at_ms
    FROM se_connector_inbox INDEXED BY se_connector_inbox_due
    WHERE status = 'accepted' AND due_at_ms > ? AND claim_token IS NULL
  )
  SELECT inbox.inbox_id, inbox.due_at_ms
  FROM candidates AS inbox
  JOIN se_connector_turns AS turn USING (connector_turn_id)
  WHERE NOT EXISTS (${CONNECTOR_EARLIER_PENDING_SELECT})
  ORDER BY inbox.due_at_ms
  LIMIT ?`;

export const CONNECTOR_PENDING_VOLUME_SQL = `SELECT COUNT(*) AS rows,
  COALESCE(SUM(LENGTH(payload)), 0) AS bytes
  FROM se_connector_inbox
  WHERE status IN ('accepted', 'running', 'retry_wait')`;

export const LATEST_FAILED_CONNECTOR_SQL = `SELECT inbox.inbox_id, turn.event_kind,
  inbox.last_error_code, inbox.retry_count
  FROM se_connector_inbox AS inbox
  JOIN se_connector_turns AS turn USING (connector_turn_id)
  WHERE inbox.status = 'failed' AND inbox.last_error_code IS NOT NULL
  ORDER BY inbox.processed_at_ms DESC, turn.acceptance_seq DESC LIMIT 1`;

export const FINISH_CONNECTOR_INBOX_SQL = `UPDATE se_connector_inbox
  SET status = ?, payload = NULL, processed_at_ms = ?, last_error_code = ?,
      retry_count = retry_count + ?,
      claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL
  WHERE inbox_id = ? AND status = 'running' AND claim_token = ?`;

export const COMPLETE_CONNECTOR_INBOX_SQL = `UPDATE se_connector_inbox
  SET status = 'committed', payload = NULL, processed_at_ms = ?, last_error_code = NULL,
      claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL
  WHERE inbox_id = ? AND status = 'running' AND claim_token = ?
    AND EXISTS (
      SELECT 1 FROM se_connector_turns AS turn
      WHERE turn.connector_turn_id = se_connector_inbox.connector_turn_id
        AND turn.source_revision_id = ?
    )`;

export const RETRY_CONNECTOR_INBOX_SQL = `UPDATE se_connector_inbox
  SET status = 'retry_wait', retry_count = retry_count + 1, due_at_ms = ?,
      last_error_code = ?, claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL
  WHERE inbox_id = ? AND status = 'running' AND claim_token = ?`;

export const RENEW_CONNECTOR_INBOX_SQL = `UPDATE se_connector_inbox SET lease_until_ms = ?
  WHERE inbox_id = ? AND status = 'running' AND claim_token = ?`;

export const RELEASE_CONNECTOR_INBOX_SQL = `UPDATE se_connector_inbox
  SET status = ?, claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL
  WHERE inbox_id = ? AND status = 'running' AND claim_token = ?`;

export const RECOVER_EXPIRED_CONNECTOR_INBOX_SQL = `UPDATE se_connector_inbox
  SET status = 'retry_wait', retry_count = retry_count + 1, due_at_ms = ?,
      last_error_code = 'CLAIM_EXPIRED', claim_token = NULL,
      claimed_at_ms = NULL, lease_until_ms = NULL
  WHERE status = 'running' AND lease_until_ms < ?`;

export const EXACT_QUOTE_CANDIDATES_SQL = `WITH candidates AS MATERIALIZED (
    SELECT DISTINCT evidence.evidence_id, revision.source_id, revision.content_id
    FROM se_evidence AS evidence
    JOIN se_source_revisions AS revision USING (source_revision_id)
    JOIN se_sources AS source USING (source_id)
    JOIN se_content_objects AS content USING (content_id)
    JOIN se_exact_quote_documents AS document USING (evidence_id, source_revision_id)
    JOIN se_exact_quote_index_work AS work USING (evidence_id, source_revision_id)
    JOIN se_exact_quote_index AS search ON search.rowid = document.document_id
    WHERE se_exact_quote_index MATCH ?
      AND work.status = 'done'
      AND source.lifecycle_state = 'ACTIVE' AND content.payload IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM se_source_revisions AS newer
        WHERE newer.source_id = revision.source_id
          AND newer.revision_seq > revision.revision_seq
      )
    LIMIT 2
  )
  SELECT candidates.evidence_id, candidates.source_id, content.sha256, content.payload
  FROM candidates
  JOIN se_content_objects AS content USING (content_id)`;

export function spanJoinSql(predicate: string, order: string, limited: boolean): string {
  return `SELECT
      span.*, evidence.role, evidence.fragment_ordinal,
      evidence.agent_registration_id, evidence.created_at_ms,
      revision.*, source.lifecycle_state, source.source_kind
    FROM se_evidence_spans AS span
    JOIN se_evidence AS evidence USING (evidence_id)
    JOIN se_source_revisions AS revision USING (source_revision_id)
    JOIN se_sources AS source USING (source_id)
    LEFT JOIN se_connector_turns AS turn ON turn.source_revision_id = revision.source_revision_id
    WHERE ${predicate}
    ORDER BY ${order}${limited ? ' LIMIT ?' : ''}`;
}

export function sqlitePlaceholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

export function rawSha256(value: string): string {
  return value.startsWith('sha256:') ? value.slice(7) : value;
}

export function bindImportTerminalResult(
  db: SqliteDatabase,
  importRequestId: string,
  operationId: string,
  terminalResult: string,
  completedAtMs: number,
): boolean {
  return (
    db.run(
      `UPDATE se_import_receipts SET terminal_result = ?, completed_at_ms = ?
     WHERE import_request_id = ? AND distillation_operation_id = ? AND terminal_result IS NULL`,
      terminalResult,
      completedAtMs,
      importRequestId,
      operationId,
    ).changes === 1
  );
}

export function removeSourceOwnedContent(db: SqliteDatabase, sourceId: string, removedAtMs: number): void {
  db.run(
    `UPDATE se_exact_quote_index_work
     SET status = 'done', claim_token = NULL, lease_until_ms = NULL,
         last_error_code = NULL, completed_at_ms = ?
     WHERE status <> 'done' AND source_revision_id IN (
       SELECT source_revision_id FROM se_source_revisions WHERE source_id = ?
     )`,
    removedAtMs,
    sourceId,
  );
  db.run(
    `DELETE FROM se_exact_quote_index WHERE rowid IN (
       SELECT document.document_id
       FROM se_exact_quote_documents AS document
       JOIN se_source_revisions AS revision USING (source_revision_id)
       WHERE revision.source_id = ?
     )`,
    sourceId,
  );
  db.run(
    `DELETE FROM se_exact_quote_documents
     WHERE source_revision_id IN (
       SELECT source_revision_id FROM se_source_revisions WHERE source_id = ?
     )`,
    sourceId,
  );
  db.run(
    `UPDATE se_content_objects SET payload = NULL, removed_at_ms = ?
     WHERE content_id IN (
       SELECT content_id FROM se_source_revisions WHERE source_id = ? AND content_id IS NOT NULL
     ) AND payload IS NOT NULL`,
    removedAtMs,
    sourceId,
  );
  db.run(
    `UPDATE se_source_organizations
     SET observed_path_hint = NULL,
         organization_revision = organization_revision + 1, updated_at_ms = ?
     WHERE source_id = ?`,
    removedAtMs,
    sourceId,
  );
  db.run(
    `UPDATE se_import_receipts
     SET original_sha256 = NULL, canonical_sha256 = NULL, source_deleted_at_ms = ?
     WHERE source_id = ? AND source_deleted_at_ms IS NULL`,
    removedAtMs,
    sourceId,
  );
}
