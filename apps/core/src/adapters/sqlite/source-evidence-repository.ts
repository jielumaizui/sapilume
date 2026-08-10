import { randomUUID } from 'node:crypto';
import {
  type EvidenceContentJoin,
  type EvidenceRecord,
  type EvidenceSpanJoin,
  type EvidenceSpanRecord,
  type FileImportReceipt,
  type ImportFileMode,
  type ConnectorEventIdentity,
  type SourceConnectorAcceptanceInput,
  type SourceConnectorInboxClaim,
  type SourceConnectorInboxRecord,
  type SourceConnectorTurnRecord,
  type SourceConnectorFailureSummary,
  type SourceKind,
  type SourceRecord,
  type SourceRevisionRecord,
} from '../../modules/source-evidence/source-evidence-contract.js';
import type {
  ConnectorTurnSourceFacts,
  SourceEvidenceRepository,
} from '../../modules/source-evidence/source-evidence-persistence-contract.js';
import { SourceEvidenceStateCorrupt } from '../../modules/source-evidence/source-evidence-values.js';
import type { ReadModelStore } from '../../support/read-models/read-model-store.js';
import type { SqliteDatabase, SqliteValue } from './database.js';
import {
  connectorInboxFromRow,
  connectorTurnFromRow,
  evidenceFromRow,
  importReceiptFromRow,
  requireContentJoinRow,
  requireRevisionRow,
  requireSpanJoinRow,
  requireSpanRow,
  revisionFromRow,
  sourceFromRow,
  type ConnectorInboxRow,
  type ConnectorTurnRow,
  type ContentJoinRow,
  type EvidenceRow,
  type ImportRow,
  type RevisionRow,
  type SourceRow,
  type SpanJoinRow,
  type SpanRow,
} from './source-evidence-row-codec.js';
import {
  CONNECTOR_INBOX_SELECT,
  CONNECTOR_HAS_EARLIER_SUFFIX,
  DUE_CONNECTOR_INBOX_SQL,
  CONNECTOR_PENDING_VOLUME_SQL,
  CLAIM_CONNECTOR_INBOX_SQL,
  COMPLETE_CONNECTOR_INBOX_SQL,
  EVIDENCE_COLUMNS,
  EXACT_QUOTE_CONTENT_JOINS_SQL,
  REVISION_COLUMNS,
  SOURCE_COLUMNS,
  SPAN_COLUMNS,
  FINISH_CONNECTOR_INBOX_SQL,
  IMPORT_RECEIPT_SELECT,
  LATEST_FAILED_CONNECTOR_SQL,
  RETRY_CONNECTOR_INBOX_SQL,
  RENEW_CONNECTOR_INBOX_SQL,
  RELEASE_CONNECTOR_INBOX_SQL,
  RECOVER_EXPIRED_CONNECTOR_INBOX_SQL,
  rawSha256 as withoutPrefix,
  bindImportTerminalResult,
  insertImportReceiptRow,
  removeSourceOwnedContent,
  sqlitePlaceholders as placeholders,
  spanJoinSql,
} from './source-evidence-sql.js';
/** SQLite SourceEvidence adapter. Every statement is confined to se_* tables. */
export class SqliteSourceEvidenceRepository implements SourceEvidenceRepository {
  constructor(private readonly db: SqliteDatabase, private readonly readModels: ReadModelStore) {}

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }
  findSourceByStableOrigin(input: {
    userId: string;
    sourceKind: SourceKind;
    stableOriginKey: Buffer;
  }): SourceRecord | null {
    return sourceFromRow(
      this.db.get<SourceRow>(
        `SELECT ${SOURCE_COLUMNS} FROM se_sources
         WHERE user_id = ? AND source_kind = ? AND stable_origin_key = ?`,
        input.userId,
        input.sourceKind,
        input.stableOriginKey,
      ),
    );
  }
  findSourceById(sourceId: string): SourceRecord | null {
    return sourceFromRow(
      this.db.get<SourceRow>(`SELECT ${SOURCE_COLUMNS} FROM se_sources WHERE source_id = ?`, sourceId),
    );
  }

  insertSource(input: {
    userId: string;
    sourceKind: SourceKind;
    stableOriginKey: Buffer;
    originAgentId: string | null;
    connectorInstallationId: string | null;
    nativeSessionId: string | null;
  }): SourceRecord {
    const sourceId = randomUUID();
    this.db.run(
      `INSERT INTO se_sources (
         source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
         connector_installation_id, native_session_id, source_generation,
         lifecycle_state, created_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'ACTIVE', ?)`,
      sourceId,
      input.userId,
      input.sourceKind,
      input.stableOriginKey,
      input.originAgentId,
      input.connectorInstallationId,
      input.nativeSessionId,
      Date.now(),
    );
    const created = this.findSourceById(sourceId);
    if (created === null) throw new SourceEvidenceStateCorrupt();
    return created;
  }
  upsertSourceOrganization(input: {
    sourceId: string;
    displayName: string | null;
    observedPathHint: string | null;
  }): void {
    const now = Date.now();
    this.db.run(
      `INSERT INTO se_source_organizations (
         source_id, display_name, observed_path_hint, organization_revision, updated_at_ms
       ) VALUES (?, ?, ?, 1, ?)
       ON CONFLICT(source_id) DO UPDATE SET
         display_name = excluded.display_name,
         observed_path_hint = excluded.observed_path_hint,
         organization_revision = se_source_organizations.organization_revision + 1,
         updated_at_ms = excluded.updated_at_ms`,
      input.sourceId,
      input.displayName,
      input.observedPathHint,
      now,
    );
    this.recordSourceChange(input.sourceId, now);
  }
  findConnectorTurn(connectorTurnId: string): ConnectorTurnSourceFacts | null {
    return this.db.get<ConnectorTurnSourceFacts>(
      `SELECT connector_turn_id AS connectorTurnId,
              acceptance_seq AS acceptanceSeq,
              stop_cycle AS stopCycle,
              source_revision_id AS sourceRevisionId
       FROM se_connector_turns AS turn
       JOIN se_connector_inbox AS inbox USING (connector_turn_id)
       WHERE connector_turn_id = ?`,
      connectorTurnId,
    ) ?? null;
  }

  findConnectorTurnByIdentity(identity: ConnectorEventIdentity): SourceConnectorTurnRecord | null {
    return connectorTurnFromRow(this.db.get<ConnectorTurnRow>(
      `SELECT turn.connector_turn_id, inbox.inbox_id,
              turn.agent_registration_id, turn.connector_installation_id,
              turn.native_session_id, turn.native_turn_id, turn.event_kind,
              turn.agent_session_generation_observed, turn.permission_generation_observed,
              turn.deletion_generation_observed, turn.stop_cycle, turn.stop_hook_active,
              turn.payload_sha256, turn.cwd_hint, turn.occurred_at_ms,
              turn.captured_at_ms, turn.source_revision_id
       FROM se_connector_turns AS turn
       LEFT JOIN se_connector_inbox AS inbox USING (connector_turn_id)
       WHERE turn.agent_registration_id = ? AND turn.connector_installation_id = ?
         AND turn.native_session_id = ? AND turn.native_turn_id = ? AND turn.event_kind = ?`,
      identity.agentRegistrationId,
      identity.connectorInstallationId,
      identity.nativeSessionId,
      identity.nativeTurnId,
      identity.eventKind,
    ));
  }

  findConnectorInboxByIdentity(identity: ConnectorEventIdentity): SourceConnectorInboxRecord | null {
    return connectorInboxFromRow(this.db.get<ConnectorInboxRow>(
      `${CONNECTOR_INBOX_SELECT}
       WHERE turn.agent_registration_id = ? AND turn.connector_installation_id = ?
         AND turn.native_session_id = ? AND turn.native_turn_id = ? AND turn.event_kind = ?`,
      identity.agentRegistrationId,
      identity.connectorInstallationId,
      identity.nativeSessionId,
      identity.nativeTurnId,
      identity.eventKind,
    ));
  }

  insertConnectorAcceptance(input: SourceConnectorAcceptanceInput): SourceConnectorInboxRecord {
    const connectorTurnId = randomUUID();
    const inboxId = randomUUID();
    const now = Date.now();
    this.db.run(
      `INSERT INTO se_connector_turns
         (connector_turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, event_kind,
          agent_session_generation_observed, permission_generation_observed,
          deletion_generation_observed, stop_cycle, payload_sha256, cwd_hint,
          stop_hook_active, occurred_at_ms, captured_at_ms, accepted_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      connectorTurnId,
      input.agentRegistrationId,
      input.connectorInstallationId,
      input.nativeSessionId,
      input.nativeTurnId,
      input.eventKind,
      input.agentSessionGeneration,
      input.permissionGeneration,
      input.deletionGenerationObserved,
      input.stopCycle,
      input.payloadSha256.replace(/^sha256:/, ''),
      input.cwdHint,
      input.stopHookActive === null ? null : input.stopHookActive ? 1 : 0,
      input.occurredAtMs,
      input.capturedAtMs,
      now,
    );
    this.db.run(
      `INSERT INTO se_connector_inbox
         (inbox_id, connector_turn_id, bridge_request_id, payload_sha256, payload,
          status, due_at_ms, received_at_ms)
       VALUES (?, ?, ?, ?, ?, 'accepted', ?, ?)`,
      inboxId,
      connectorTurnId,
      input.bridgeRequestId,
      input.payloadSha256.replace(/^sha256:/, ''),
      Buffer.from(input.payload, 'utf8'),
      now,
      now,
    );
    const created = this.getConnectorInbox(inboxId);
    if (created === null) throw new SourceEvidenceStateCorrupt();
    return created;
  }

  getConnectorInbox(inboxId: string): SourceConnectorInboxRecord | null {
    return connectorInboxFromRow(this.db.get<ConnectorInboxRow>(
      `${CONNECTOR_INBOX_SELECT} WHERE inbox.inbox_id = ?`,
      inboxId,
    ));
  }

  connectorInboxPendingVolume(): { rows: number; payloadBytes: number } {
    const row = this.db.get<{ rows: number; bytes: number }>(
      CONNECTOR_PENDING_VOLUME_SQL,
    );
    return { rows: row?.rows ?? 0, payloadBytes: row?.bytes ?? 0 };
  }

  hasEarlierConnectorInboxEvent(inboxId: string): boolean {
    return this.db.get<{ present: number }>(
      `${CONNECTOR_INBOX_SELECT}${CONNECTOR_HAS_EARLIER_SUFFIX}`,
      inboxId,
    ) !== undefined;
  }

  claimDueConnectorInbox(nowMs: number, limit: number, leaseMs: number): SourceConnectorInboxClaim[] {
    const due = this.db.all<{ inbox_id: string }>(
      DUE_CONNECTOR_INBOX_SQL,
      nowMs,
      limit,
    );
    return due.flatMap(({ inbox_id: inboxId }) => {
      const claim = this.claimConnectorInbox(inboxId, leaseMs);
      return claim === null ? [] : [claim];
    });
  }

  claimConnectorInbox(inboxId: string, leaseMs: number): SourceConnectorInboxClaim | null {
    if (this.hasEarlierConnectorInboxEvent(inboxId)) return null;
    const claimToken = randomUUID();
    const claimedAtMs = Date.now();
    const leaseUntilMs = claimedAtMs + leaseMs;
    const claimed = this.db.run(
      CLAIM_CONNECTOR_INBOX_SQL,
      claimToken,
      claimedAtMs,
      leaseUntilMs,
      inboxId,
    );
    if (claimed.changes !== 1) return null;
    const record = this.getConnectorInbox(inboxId);
    if (record === null) throw new SourceEvidenceStateCorrupt();
    return { record, claimToken, claimedAtMs, leaseUntilMs };
  }

  renewConnectorInboxClaim(inboxId: string, claimToken: string, leaseUntilMs: number): boolean {
    return this.db.run(
      RENEW_CONNECTOR_INBOX_SQL,
      leaseUntilMs,
      inboxId,
      claimToken,
    ).changes === 1;
  }

  releaseConnectorInboxClaim(
    inboxId: string,
    claimToken: string,
    restoreStatus: 'accepted' | 'retry_wait',
  ): void {
    this.requireConnectorInboxTransition(this.db.run(
      RELEASE_CONNECTOR_INBOX_SQL,
      restoreStatus,
      inboxId,
      claimToken,
    ).changes);
  }

  completeConnectorInboxClaim(inboxId: string, claimToken: string, sourceRevisionId: string): void {
    this.requireConnectorInboxTransition(this.db.run(
      COMPLETE_CONNECTOR_INBOX_SQL,
      Date.now(),
      inboxId,
      claimToken,
      sourceRevisionId,
    ).changes);
  }

  discardConnectorInboxClaim(inboxId: string, claimToken: string, errorCode: string): void {
    this.finishConnectorInbox(inboxId, claimToken, 'discarded', errorCode, false);
  }

  retryConnectorInboxClaim(
    inboxId: string,
    claimToken: string,
    dueAtMs: number,
    errorCode: string,
  ): void {
    this.requireConnectorInboxTransition(this.db.run(
      RETRY_CONNECTOR_INBOX_SQL,
      dueAtMs,
      errorCode,
      inboxId,
      claimToken,
    ).changes);
  }

  failConnectorInboxClaim(inboxId: string, claimToken: string, errorCode: string): void {
    this.finishConnectorInbox(inboxId, claimToken, 'failed', errorCode, true);
  }

  recoverExpiredConnectorInboxClaims(nowMs: number): number {
    return this.db.run(
      RECOVER_EXPIRED_CONNECTOR_INBOX_SQL,
      nowMs,
      nowMs,
    ).changes;
  }

  purgeTerminalConnectorInbox(beforeMs: number, limit: number): number {
    return this.db.run(
      `DELETE FROM se_connector_inbox
       WHERE inbox_id IN (
         SELECT inbox_id FROM se_connector_inbox
         WHERE status IN ('committed', 'discarded', 'failed') AND processed_at_ms < ?
         ORDER BY processed_at_ms, acceptance_seq LIMIT ?
       )`,
      beforeMs,
      limit,
    ).changes;
  }

  connectorInboxFailureSummary(): SourceConnectorFailureSummary | null {
    const latest = this.db.get<{
      inbox_id: string;
      event_kind: SourceConnectorFailureSummary['latestEventKind'];
      last_error_code: string;
      retry_count: number;
    }>(
      LATEST_FAILED_CONNECTOR_SQL,
    );
    if (latest === undefined) return null;
    const count = this.db.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM se_connector_inbox WHERE status = 'failed'`,
    )?.count ?? 0;
    return {
      count,
      latestInboxId: latest.inbox_id,
      latestEventKind: latest.event_kind,
      latestErrorCode: latest.last_error_code,
      latestAttempts: latest.retry_count,
    };
  }

  bindConnectorTurnRevision(connectorTurnId: string, sourceRevisionId: string, committedAtMs: number): boolean {
    return this.db.run(
      `UPDATE se_connector_turns
       SET source_revision_id = ?, committed_at_ms = ?
       WHERE connector_turn_id = ? AND source_revision_id IS NULL`,
      sourceRevisionId,
      committedAtMs,
      connectorTurnId,
    ).changes === 1;
  }

  findRevisionById(sourceRevisionId: string): SourceRevisionRecord | null {
    return revisionFromRow(
      this.db.get<RevisionRow>(
        `SELECT ${REVISION_COLUMNS} FROM se_source_revisions WHERE source_revision_id = ?`,
        sourceRevisionId,
      ),
    );
  }

  findLatestRevision(sourceId: string): SourceRevisionRecord | null {
    return revisionFromRow(
      this.db.get<RevisionRow>(
        `SELECT ${REVISION_COLUMNS} FROM se_source_revisions
         WHERE source_id = ? ORDER BY revision_seq DESC LIMIT 1`,
        sourceId,
      ),
    );
  }

  findRevisionsInSeqRange(sourceId: string, minRevisionSeq: number, maxRevisionSeq: number): SourceRevisionRecord[] {
    return this.db
      .all<RevisionRow>(
        `SELECT ${REVISION_COLUMNS} FROM se_source_revisions
         WHERE source_id = ? AND revision_seq BETWEEN ? AND ? ORDER BY revision_seq`,
        sourceId,
        minRevisionSeq,
        maxRevisionSeq,
      )
      .map(requireRevisionRow);
  }

  findRevisionsAfter(sourceId: string, afterRevisionSeq: number, limit: number): SourceRevisionRecord[] {
    return this.db
      .all<RevisionRow>(
        `SELECT ${REVISION_COLUMNS} FROM se_source_revisions
         WHERE source_id = ? AND revision_seq > ? ORDER BY revision_seq LIMIT ?`,
        sourceId,
        afterRevisionSeq,
        limit,
      )
      .map(requireRevisionRow);
  }

  findStreamRevisionsAfter(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
    afterAcceptanceSeq: number;
    limit: number;
  }): Array<SourceRevisionRecord & { acceptanceSeq: number; stopCycle: number | null }> {
    return this.streamRows(input, false);
  }

  findLatestStreamRevision(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
  }): (SourceRevisionRecord & { acceptanceSeq: number; stopCycle: number | null }) | null {
    return this.streamRows({ ...input, afterAcceptanceSeq: -1, limit: 1 }, true)[0] ?? null;
  }

  private streamRows(
    input: {
      agentRegistrationId: string;
      connectorInstallationId: string;
      nativeSessionId: string;
      afterAcceptanceSeq: number;
      limit: number;
    },
    descending: boolean,
  ): Array<SourceRevisionRecord & { acceptanceSeq: number; stopCycle: number | null }> {
    const rows = this.db.all<RevisionRow & { acceptance_seq: number; stop_cycle: number | null }>(
      `SELECT ${REVISION_COLUMNS.split(',').map((column) => `revision.${column.trim()}`).join(', ')},
              inbox.acceptance_seq, turn.stop_cycle
       FROM se_connector_turns AS turn
       JOIN se_connector_inbox AS inbox USING (connector_turn_id)
       JOIN se_source_revisions AS revision ON revision.source_revision_id = turn.source_revision_id
       WHERE turn.agent_registration_id = ?
         AND turn.connector_installation_id = ?
         AND turn.native_session_id = ?
         AND inbox.acceptance_seq > ?
       ORDER BY inbox.acceptance_seq ${descending ? 'DESC' : 'ASC'}
       LIMIT ?`,
      input.agentRegistrationId,
      input.connectorInstallationId,
      input.nativeSessionId,
      input.afterAcceptanceSeq,
      input.limit,
    );
    return rows.map((row) => ({
      ...requireRevisionRow(row),
      acceptanceSeq: row.acceptance_seq,
      stopCycle: row.stop_cycle,
    }));
  }

  insertRevision(input: {
    sourceId: string;
    parentSourceRevisionId: string | null;
    revisionSeq: number;
    revisionKind: SourceRevisionRecord['revisionKind'];
    completeness: SourceRevisionRecord['completeness'];
    contentId: string | null;
    cwdHint: string | null;
    nativeTurnId: string | null;
    permissionGeneration: number;
    deletionGenerationObserved: number;
    occurredAtMs: number | null;
    capturedAtMs: number | null;
    committedAtMs: number;
  }): SourceRevisionRecord {
    const sourceRevisionId = randomUUID();
    this.db.run(
      `INSERT INTO se_source_revisions (
         source_revision_id, source_id, parent_source_revision_id, revision_seq,
         revision_kind, completeness, content_id, cwd_hint, native_turn_id,
         permission_generation_observed, deletion_generation_observed,
         occurred_at_ms, captured_at_ms, committed_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      sourceRevisionId,
      input.sourceId,
      input.parentSourceRevisionId,
      input.revisionSeq,
      input.revisionKind,
      input.completeness,
      input.contentId,
      input.cwdHint,
      input.nativeTurnId,
      input.permissionGeneration,
      input.deletionGenerationObserved,
      input.occurredAtMs,
      input.capturedAtMs,
      input.committedAtMs,
    );
    const created = this.findRevisionById(sourceRevisionId);
    if (created === null) throw new SourceEvidenceStateCorrupt();
    this.recordSourceChange(input.sourceId, input.committedAtMs);
    return created;
  }

  insertContentObject(sha256: string, payload: Buffer): string {
    const contentId = randomUUID();
    this.db.run(
      `INSERT INTO se_content_objects
         (content_id, sha256, byte_length, payload, created_at_ms, removed_at_ms)
       VALUES (?, ?, ?, ?, ?, NULL)`,
      contentId,
      withoutPrefix(sha256),
      payload.byteLength,
      payload,
      Date.now(),
    );
    return contentId;
  }

  readContentObject(contentId: string): { sha256: string; payload: Buffer } | null {
    return this.db.get<{ sha256: string; payload: Buffer }>(
      `SELECT sha256, payload FROM se_content_objects WHERE content_id = ? AND payload IS NOT NULL`,
      contentId,
    ) ?? null;
  }

  removeSourceContent(sourceId: string, removedAtMs: number): void {
    removeSourceOwnedContent(this.db, sourceId, removedAtMs);
  }

  insertEvidence(input: {
    sourceRevisionId: string;
    role: EvidenceRecord['role'];
    fragmentOrdinal: number;
    agentRegistrationId: string | null;
    createdAtMs: number;
  }): EvidenceRecord {
    const evidenceId = randomUUID();
    this.db.run(
      `INSERT INTO se_evidence
         (evidence_id, source_revision_id, role, fragment_ordinal, agent_registration_id, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)`,
      evidenceId,
      input.sourceRevisionId,
      input.role,
      input.fragmentOrdinal,
      input.agentRegistrationId,
      input.createdAtMs,
    );
    const created = this.findEvidenceByRevision(input.sourceRevisionId);
    if (created === null) throw new SourceEvidenceStateCorrupt();
    return created;
  }

  findEvidenceByRevision(sourceRevisionId: string): EvidenceRecord | null {
    return evidenceFromRow(
      this.db.get<EvidenceRow>(
        `SELECT ${EVIDENCE_COLUMNS} FROM se_evidence WHERE source_revision_id = ?`,
        sourceRevisionId,
      ),
    );
  }

  insertEvidenceSpan(input: {
    evidenceId: string;
    startUtf8Byte: number;
    endUtf8Byte: number;
    quoteSha256: string;
    lineStart: number | null;
    lineEnd: number | null;
    createdAtMs: number;
  }): EvidenceSpanRecord {
    const evidenceSpanId = randomUUID();
    this.db.run(
      `INSERT INTO se_evidence_spans (
         evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte,
         quote_sha256, line_start, line_end, created_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      evidenceSpanId,
      input.evidenceId,
      input.startUtf8Byte,
      input.endUtf8Byte,
      withoutPrefix(input.quoteSha256),
      input.lineStart,
      input.lineEnd,
      input.createdAtMs,
    );
    const created = this.db.get<SpanRow>(
      `SELECT ${SPAN_COLUMNS} FROM se_evidence_spans WHERE evidence_span_id = ?`,
      evidenceSpanId,
    );
    return requireSpanRow(created);
  }

  findSpansByEvidence(evidenceId: string): EvidenceSpanRecord[] {
    return this.db
      .all<SpanRow>(
        `SELECT ${SPAN_COLUMNS} FROM se_evidence_spans
         WHERE evidence_id = ? ORDER BY start_utf8_byte, end_utf8_byte, evidence_span_id`,
        evidenceId,
      )
      .map(requireSpanRow);
  }

  findSpanJoinsByIds(evidenceSpanIds: readonly string[]): EvidenceSpanJoin[] {
    if (evidenceSpanIds.length === 0) return [];
    return this.spanJoins(
      `span.evidence_span_id IN (${placeholders(evidenceSpanIds.length)})`,
      [...evidenceSpanIds],
    );
  }

  findSpanJoinsByRevisionIds(sourceRevisionIds: readonly string[]): EvidenceSpanJoin[] {
    if (sourceRevisionIds.length === 0) return [];
    return this.spanJoins(
      `revision.source_revision_id IN (${placeholders(sourceRevisionIds.length)})`,
      [...sourceRevisionIds],
    );
  }

  findLatestSpanJoinByRole(role: 'AGENT_GENERATED'): EvidenceSpanJoin | null {
    return this.spanJoins('evidence.role = ?', [role], 'inbox.acceptance_seq DESC, span.start_utf8_byte DESC', 1)[0] ?? null;
  }

  findEvidenceJoinsContainingText(quote: string): EvidenceContentJoin[] {
    const rows = this.db.all<ContentJoinRow>(
      EXACT_QUOTE_CONTENT_JOINS_SQL,
      Buffer.from(quote, 'utf8'),
    );
    return rows.map(requireContentJoinRow);
  }

  findImportByRequestId(importRequestId: string): FileImportReceipt | null {
    return importReceiptFromRow(
      this.db.get<ImportRow>(IMPORT_RECEIPT_SELECT, importRequestId),
    );
  }

  insertImportReceipt(input: {
    importRequestId: string;
    userId: string;
    sourceId: string;
    fileOriginId: string;
    mode: ImportFileMode;
    originalSha256: string;
    canonicalSha256: string;
    distillationOperationId: string | null;
    createdAtMs: number;
  }): FileImportReceipt {
    insertImportReceiptRow(this.db, input);
    const created = this.findImportByRequestId(input.importRequestId);
    if (created === null) throw new SourceEvidenceStateCorrupt();
    return created;
  }

  bindImportDistillationOperation(importRequestId: string, operationId: string): boolean {
    return this.db.run(
      `UPDATE se_import_receipts SET distillation_operation_id = ?
       WHERE import_request_id = ? AND distillation_operation_id IS NULL`,
      operationId,
      importRequestId,
    ).changes === 1;
  }

  bindImportDistillationTerminalResult(
    importRequestId: string,
    operationId: string,
    terminalResult: string,
    completedAtMs: number,
  ): boolean {
    return bindImportTerminalResult(
      this.db,
      importRequestId,
      operationId,
      terminalResult,
      completedAtMs,
    );
  }

  markSourceDeletePending(sourceId: string, expectedGeneration: number): boolean {
    const changed = this.db.run(
      `UPDATE se_sources
       SET lifecycle_state = 'DELETE_PENDING', source_generation = source_generation + 1
       WHERE source_id = ? AND source_generation = ? AND lifecycle_state = 'ACTIVE'`,
      sourceId,
      expectedGeneration,
    ).changes === 1;
    if (changed) this.recordSourceChange(sourceId, Date.now());
    return changed;
  }

  markSourceContentRemoved(sourceId: string, expectedGeneration: number): boolean {
    const changed = this.db.run(
      `UPDATE se_sources SET lifecycle_state = 'CONTENT_REMOVED'
       WHERE source_id = ? AND source_generation = ? AND lifecycle_state = 'DELETE_PENDING'`,
      sourceId,
      expectedGeneration,
    ).changes === 1;
    if (changed) this.recordSourceChange(sourceId, Date.now());
    return changed;
  }
  listSourceRevisionIds(sourceId: string): readonly string[] {
    return this.db
      .all<{ source_revision_id: string }>(
        `SELECT source_revision_id FROM se_source_revisions
         WHERE source_id = ? ORDER BY revision_seq`,
        sourceId,
      )
      .map((row) => row.source_revision_id);
  }

  private spanJoins(
    predicate: string,
    parameters: SqliteValue[],
    order = 'revision.revision_seq, evidence.fragment_ordinal, span.start_utf8_byte',
    limit?: number,
  ): EvidenceSpanJoin[] {
    const rows = this.db.all<SpanJoinRow>(
      spanJoinSql(predicate, order, limit !== undefined),
      ...parameters,
      ...(limit === undefined ? [] : [limit]),
    );
    return rows.map(requireSpanJoinRow);
  }

  private finishConnectorInbox(
    inboxId: string,
    claimToken: string,
    status: 'discarded' | 'failed',
    errorCode: string,
    incrementRetryCount: boolean,
  ): void {
    this.requireConnectorInboxTransition(this.db.run(
      FINISH_CONNECTOR_INBOX_SQL,
      status,
      Date.now(),
      errorCode,
      incrementRetryCount ? 1 : 0,
      inboxId,
      claimToken,
    ).changes);
  }

  private requireConnectorInboxTransition(changes: number): void {
    if (changes !== 1) throw new SourceEvidenceStateCorrupt();
  }

  private recordSourceChange(sourceId: string, createdAtMs: number): void {
    this.readModels.recordOwnerChange({
      space: 'sources',
      ownerKind: 'SOURCE',
      ownerObjectId: sourceId,
      dueAtMs: createdAtMs,
      createdAtMs,
    });
  }
}
