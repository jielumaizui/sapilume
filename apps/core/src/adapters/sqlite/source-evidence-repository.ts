import { randomBytes, randomUUID } from 'node:crypto';
import type {
  EvidenceRecord,
  EvidenceSpanJoin,
  EvidenceSpanRecord,
  FileImportReceipt,
  ImportFileMode,
  SourceRevisionRecord,
} from '../../modules/source-evidence/source-evidence-contract.js';
import type {
  ExternalSearchResultForWebCommit,
  SourceContentObjectMetadata,
  SourceEvidenceRepository,
  SourceRepresentationRecord,
  SourceSpanCursor,
  UserCommandTypedKind,
  WebSourceReadMetadata,
  WebSourceReceipt,
} from '../../modules/source-evidence/source-evidence-persistence-contract.js';
import { SourceEvidenceStateCorrupt } from '../../modules/source-evidence/source-evidence-values.js';
import type { ReadModelStore } from '../../support/read-models/read-model-store.js';
import type { SqliteDatabase, SqliteValue } from './database.js';
import { capabilityOutputAvailable, capabilityOutputInputRefs, capabilityOutputsDependingOn } from './source-capability-lineage.js';
import { SqliteSourceConnectorRepository } from './source-connector-repository.js';
import { SqliteSourceDocumentStore } from './source-evidence-document-store.js';
import {
  type EvidenceRow,
  evidenceFromRow,
  type ImportRow,
  importReceiptFromRow,
  type RevisionRow,
  requireRevisionRow,
  requireSpanJoinRow,
  requireSpanRow,
  revisionFromRow,
  type SpanJoinRow,
  type SpanRow,
} from './source-evidence-row-codec.js';
import { BaselineSourceEvidenceSpanWriter, type SourceEvidenceSpanWriter } from './source-evidence-span-writer.js';
import {
  bindImportTerminalResult,
  EVIDENCE_COLUMNS,
  IMPORT_RECEIPT_SELECT,
  insertImportReceiptRow,
  sqlitePlaceholders as placeholders,
  REVISION_COLUMNS,
  removeSourceOwnedContent,
  SPAN_COLUMNS,
  spanJoinSql,
  rawSha256 as withoutPrefix,
} from './source-evidence-sql.js';
import { SqliteSourceExactQuoteIndexRepository } from './source-exact-quote-index-repository.js';

/** SQLite SourceEvidence adapter, including Source projection watermark reads. */
export class SqliteSourceEvidenceRepository extends SqliteSourceConnectorRepository implements SourceEvidenceRepository {
  readonly exactQuoteIndex: SqliteSourceExactQuoteIndexRepository;
  private readonly documents: SqliteSourceDocumentStore;

  constructor(
    db: SqliteDatabase,
    readModels: ReadModelStore,
    exactQuoteIndex: SqliteSourceExactQuoteIndexRepository = new SqliteSourceExactQuoteIndexRepository(db),
    private readonly evidenceSpanWriter: SourceEvidenceSpanWriter = new BaselineSourceEvidenceSpanWriter(db),
  ) {
    super(db, readModels);
    this.exactQuoteIndex = exactQuoteIndex;
    this.documents = new SqliteSourceDocumentStore(db);
  }

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }

  readEvolutionFeedbackHeaders(afterAcceptedSeq: number, limit: number) {
    if (!Number.isSafeInteger(afterAcceptedSeq) || afterAcceptedSeq < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error('EVOLUTION_FACT_PAGE_INVALID');
    }
    return this.db.all<ReturnType<SourceEvidenceRepository['readEvolutionFeedbackHeaders']>[number]>(
      `SELECT receipt.accepted_seq AS acceptedSeq, receipt.command_id AS commandId,
              receipt.typed_kind AS typedKind, receipt.source_id AS sourceId,
              receipt.source_revision_id AS sourceRevisionId,
              receipt.evidence_span_id AS evidenceSpanId, receipt.created_at_ms AS createdAtMs
       FROM se_user_command_receipts AS receipt
       WHERE receipt.accepted_seq > ?
       ORDER BY receipt.accepted_seq LIMIT ?`,
      afterAcceptedSeq,
      limit,
    );
  }

  readEvolutionFeedbackHeader(commandId: string): ReturnType<SourceEvidenceRepository['readEvolutionFeedbackHeader']> {
    return (
      this.db.get<{ sourceId: string; sourceRevisionId: string; evidenceSpanId: string }>(
        `SELECT receipt.source_id AS sourceId, receipt.source_revision_id AS sourceRevisionId,
              receipt.evidence_span_id AS evidenceSpanId
       FROM se_user_command_receipts AS receipt
       JOIN se_sources AS source ON source.source_id = receipt.source_id AND source.lifecycle_state = 'ACTIVE'
       JOIN se_source_revisions AS revision ON revision.source_revision_id = receipt.source_revision_id
       JOIN se_content_objects AS content ON content.content_id = revision.content_id
       WHERE receipt.command_id = ? AND receipt.typed_kind = 'TASK_OUTCOME_V1'`,
        commandId,
      ) ?? null
    );
  }

  readEvolutionFeedbackBody(commandId: string): Buffer | null {
    return (
      this.db.get<{ payload: Buffer | null }>(
        `SELECT CASE WHEN source.lifecycle_state = 'ACTIVE' THEN content.payload ELSE NULL END AS payload
       FROM se_user_command_receipts AS receipt
       JOIN se_sources AS source ON source.source_id = receipt.source_id
       JOIN se_source_revisions AS revision ON revision.source_revision_id = receipt.source_revision_id
       LEFT JOIN se_content_objects AS content ON content.content_id = revision.content_id
       WHERE receipt.command_id = ? AND receipt.typed_kind = 'TASK_OUTCOME_V1'`,
        commandId,
      )?.payload ?? null
    );
  }

  readEvolutionCorrectionBody(commandId: string): Buffer | null {
    return (
      this.db.get<{ payload: Buffer | null }>(
        `SELECT content.payload AS payload
       FROM se_user_command_receipts AS receipt
       JOIN se_sources AS source ON source.source_id = receipt.source_id AND source.lifecycle_state = 'ACTIVE'
       JOIN se_source_revisions AS revision ON revision.source_revision_id = receipt.source_revision_id
       JOIN se_content_objects AS content ON content.content_id = revision.content_id
       WHERE receipt.command_id = ? AND receipt.typed_kind = 'COGNITION_CORRECTION_V1'`,
        commandId,
      )?.payload ?? null
    );
  }

  readPairedJudgmentBody(sourceRevisionId: string): Buffer | null {
    return (
      this.db.get<{ payload: Buffer | null }>(
        `SELECT CASE WHEN source.lifecycle_state = 'ACTIVE' THEN content.payload ELSE NULL END AS payload
       FROM se_user_command_receipts AS receipt
       JOIN se_sources AS source ON source.source_id = receipt.source_id
       JOIN se_source_revisions AS revision ON revision.source_revision_id = receipt.source_revision_id
       LEFT JOIN se_content_objects AS content ON content.content_id = revision.content_id
       WHERE receipt.source_revision_id = ? AND receipt.typed_kind = 'PAIRED_COMPARISON_V1'`,
        sourceRevisionId,
      )?.payload ?? null
    );
  }

  readNudgeFeedbackBody(sourceRevisionId: string): Buffer | null {
    return (
      this.db.get<{ payload: Buffer | null }>(
        `SELECT CASE WHEN source.lifecycle_state = 'ACTIVE' THEN content.payload ELSE NULL END AS payload
       FROM se_user_command_receipts AS receipt
       JOIN se_sources AS source ON source.source_id = receipt.source_id
       JOIN se_source_revisions AS revision ON revision.source_revision_id = receipt.source_revision_id
       LEFT JOIN se_content_objects AS content ON content.content_id = revision.content_id
       WHERE receipt.source_revision_id = ? AND receipt.typed_kind = 'NUDGE_FEEDBACK_V1'`,
        sourceRevisionId,
      )?.payload ?? null
    );
  }

  readAcceptabilityJudgmentBody(sourceRevisionId: string): Buffer | null {
    return (
      this.db.get<{ payload: Buffer | null }>(
        `SELECT CASE WHEN source.lifecycle_state = 'ACTIVE' THEN content.payload ELSE NULL END AS payload
       FROM se_user_command_receipts AS receipt
       JOIN se_sources AS source ON source.source_id = receipt.source_id
       JOIN se_source_revisions AS revision ON revision.source_revision_id = receipt.source_revision_id
       LEFT JOIN se_content_objects AS content ON content.content_id = revision.content_id
       WHERE receipt.source_revision_id = ? AND receipt.typed_kind = 'ACCEPTABILITY_V1'`,
        sourceRevisionId,
      )?.payload ?? null
    );
  }

  findUserCommandReceipt(commandId: string) {
    const row = this.db.get<{
      command_id: string;
      feedback_id: string | null;
      typed_kind: UserCommandTypedKind;
      source_id: string;
      source_revision_id: string;
      evidence_span_id: string;
      command_fingerprint: string | null;
    }>(
      `SELECT command_id, feedback_id, typed_kind, source_id, source_revision_id,
              evidence_span_id, command_fingerprint
       FROM se_user_command_receipts WHERE command_id = ?`,
      commandId,
    );
    return row === undefined
      ? null
      : {
          commandId: row.command_id,
          feedbackId: row.feedback_id,
          typedKind: row.typed_kind,
          sourceId: row.source_id,
          sourceRevisionId: row.source_revision_id,
          evidenceSpanId: row.evidence_span_id,
          commandFingerprint: row.command_fingerprint,
        };
  }

  insertUserCommandReceipt(input: {
    readonly commandId: string;
    readonly feedbackId: string | null;
    readonly typedKind: UserCommandTypedKind;
    readonly sourceId: string;
    readonly sourceRevisionId: string;
    readonly evidenceSpanId: string;
    readonly commandFingerprint: string;
    readonly originRunId: string | null;
    readonly createdAtMs: number;
  }): void {
    this.db.run(
      `INSERT INTO se_user_command_receipts (
         command_id, feedback_id, typed_kind, source_id, source_revision_id,
         evidence_span_id, command_fingerprint, created_at_ms, origin_run_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.commandId,
      input.feedbackId,
      input.typedKind,
      input.sourceId,
      input.sourceRevisionId,
      input.evidenceSpanId,
      input.commandFingerprint,
      input.createdAtMs,
      input.originRunId,
    );
  }
  userCommandOriginRunId(sourceId: string, sourceRevisionId: string): string | null {
    return (
      this.db.get<{ origin_run_id: string | null }>(
        `SELECT origin_run_id FROM se_user_command_receipts
       WHERE source_id = ? AND source_revision_id = ?`,
        sourceId,
        sourceRevisionId,
      )?.origin_run_id ?? null
    );
  }
  findRevisionById(sourceRevisionId: string): SourceRevisionRecord | null {
    return revisionFromRow(this.db.get<RevisionRow>(`SELECT ${REVISION_COLUMNS} FROM se_source_revisions WHERE source_revision_id = ?`, sourceRevisionId));
  }

  isSourceRevisionAvailable(sourceId: string, sourceRevisionId: string): boolean {
    const source = this.findSourceById(sourceId);
    if (source?.lifecycleState !== 'ACTIVE') return false;
    if (source.sourceKind === 'USER_COMMAND') {
      // Both primary-key probes return at most two rows. A current target is
      // also the latest row, so read and validate that revision only once.
      const rows = this.db.all<RevisionRow>(
        `SELECT ${REVISION_COLUMNS} FROM se_source_revisions
         WHERE source_revision_id = ? OR source_revision_id = (
           SELECT source_revision_id FROM se_source_revisions
           WHERE source_id = ? ORDER BY revision_seq DESC LIMIT 1
         ) ORDER BY revision_seq DESC`,
        sourceRevisionId,
        sourceId,
      );
      const requested = rows.find((row) => row.source_revision_id === sourceRevisionId);
      const revision = revisionFromRow(requested);
      if (revision?.sourceId !== sourceId || revision.contentId === null) return false;
      const latest = rows[0] === requested ? revision : revisionFromRow(rows[0]);
      return latest?.sourceRevisionId === sourceRevisionId;
    }
    const revision = this.findRevisionById(sourceRevisionId);
    return revision?.sourceId === sourceId && revision.contentId !== null;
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
      `SELECT ${REVISION_COLUMNS.split(',')
        .map((column) => `revision.${column.trim()}`)
        .join(', ')},
              turn.acceptance_seq, turn.stop_cycle
       FROM se_connector_turns AS turn
       JOIN se_source_revisions AS revision ON revision.source_revision_id = turn.source_revision_id
       WHERE turn.agent_registration_id = ?
         AND turn.connector_installation_id = ?
         AND turn.native_session_id = ?
         AND turn.acceptance_order_known = 1 AND turn.acceptance_seq > ?
       ORDER BY turn.acceptance_seq ${descending ? 'DESC' : 'ASC'}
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

  findStreamOrderGap(input: { agentRegistrationId: string; connectorInstallationId: string; nativeSessionId: string }): {
    sourceRevisionId: string;
    sourceId: string;
  } | null {
    return (
      this.db.get<{ sourceRevisionId: string; sourceId: string }>(
        `SELECT revision.source_revision_id AS sourceRevisionId, revision.source_id AS sourceId
       FROM se_connector_turns AS turn
       JOIN se_source_revisions AS revision ON revision.source_revision_id = turn.source_revision_id
       WHERE turn.agent_registration_id = ? AND turn.connector_installation_id = ?
         AND turn.native_session_id = ? AND turn.acceptance_order_known = 0
       ORDER BY turn.connector_turn_id LIMIT 1`,
        input.agentRegistrationId,
        input.connectorInstallationId,
        input.nativeSessionId,
      ) ?? null
    );
  }

  insertRevision(input: {
    sourceId: string;
    parentSourceRevisionId: string | null;
    revisionSeq: number;
    revisionKind: SourceRevisionRecord['revisionKind'];
    completeness: SourceRevisionRecord['completeness'];
    origin: SourceRevisionRecord['origin'];
    contentId: string | null;
    cwdHint: string | null;
    nativeTurnId: string | null;
    portableOriginId?: string | null;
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
         revision_kind, completeness, origin, content_id, cwd_hint, native_turn_id,
         portable_origin_id,
         permission_generation_observed, deletion_generation_observed,
         occurred_at_ms, captured_at_ms, committed_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      sourceRevisionId,
      input.sourceId,
      input.parentSourceRevisionId,
      input.revisionSeq,
      input.revisionKind,
      input.completeness,
      input.origin,
      input.contentId,
      input.cwdHint,
      input.nativeTurnId,
      input.portableOriginId ?? null,
      input.permissionGeneration,
      input.deletionGenerationObserved,
      input.occurredAtMs,
      input.capturedAtMs,
      input.committedAtMs,
    );
    const created = this.findRevisionById(sourceRevisionId);
    if (created === null) throw new SourceEvidenceStateCorrupt();
    this.recordSourceChange(input.sourceId, input.committedAtMs, input.revisionSeq === 1 ? 1 : 0);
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
    return (
      this.db.getFullBlob<{ sha256: string; payload: Buffer }>(
        `SELECT sha256, rowid AS payload,
                CASE WHEN typeof(payload) = 'blob' THEN NULL ELSE payload END AS scalar
         FROM se_content_objects WHERE content_id = ? AND payload IS NOT NULL`,
        contentId,
      ) ?? null
    );
  }

  readContentQuotes(
    contentId: string,
    ranges: readonly number[],
  ): {
    sha256: string;
    payload: { readBytes: number; quotes: Buffer[] };
  } | null {
    return (
      this.db.getFullBlobRanges<{ sha256: string; payload: { readBytes: number; quotes: Buffer[] } }>(
        `SELECT sha256, rowid AS payload,
         CASE WHEN typeof(payload)='blob' THEN NULL ELSE payload END AS scalar
       FROM se_content_objects WHERE content_id = ? AND payload IS NOT NULL`,
        ranges,
        contentId,
      ) ?? null
    );
  }

  readContentObjectIdentity(contentId: string): { sha256: string; byteLength: number } | null {
    return (
      this.db.get<{ sha256: string; byteLength: number }>(`SELECT sha256, byte_length AS byteLength FROM se_content_objects WHERE content_id = ?`, contentId) ??
      null
    );
  }

  readContentObjectMetadata(contentIds: readonly string[]): SourceContentObjectMetadata[] {
    const ids = [...new Set(contentIds)];
    if (ids.length === 0) return [];
    return this.db
      .all<{ content_id: string; sha256: string; byte_length: number }>(
        `SELECT content_id, sha256, byte_length
         FROM se_content_objects
         WHERE content_id IN (${placeholders(ids.length)}) AND payload IS NOT NULL
         ORDER BY content_id`,
        ...ids,
      )
      .map((row) => ({ contentId: row.content_id, sha256: row.sha256, byteLength: row.byte_length }));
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
    return evidenceFromRow(this.db.get<EvidenceRow>(`SELECT ${EVIDENCE_COLUMNS} FROM se_evidence WHERE source_revision_id = ?`, sourceRevisionId));
  }

  insertEvidenceSpans(
    inputs: readonly {
      evidenceId: string;
      startUtf8Byte: number;
      endUtf8Byte: number;
      quoteSha256: string;
      lineStart: number | null;
      lineEnd: number | null;
      createdAtMs: number;
    }[],
  ): EvidenceSpanRecord[] {
    if (inputs.length === 0) return [];
    const records: EvidenceSpanRecord[] = [];
    for (let offset = 0; offset < inputs.length; offset += this.evidenceSpanWriter.batchSize) {
      const selected = inputs.slice(offset, offset + this.evidenceSpanWriter.batchSize);
      const idBytes = randomBytes(selected.length * 16).toString('hex');
      const batch = selected.map((input, index) => ({
        evidenceSpanId: idBytes.slice(index * 32, (index + 1) * 32),
        ...input,
        quoteSha256: withoutPrefix(input.quoteSha256),
      }));
      this.evidenceSpanWriter.insert(batch);
      records.push(...batch);
    }
    return records;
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

  findSpanJoinAt(input: { evidenceId: string; startUtf8Byte: number; endUtf8Byte: number; quoteSha256: string }): EvidenceSpanJoin | null {
    return (
      this.spanJoins(
        `span.evidence_id = ? AND span.start_utf8_byte = ?
       AND span.end_utf8_byte = ? AND span.quote_sha256 = ?`,
        [input.evidenceId, input.startUtf8Byte, input.endUtf8Byte, withoutPrefix(input.quoteSha256)],
        'span.evidence_span_id',
        1,
      )[0] ?? null
    );
  }

  findSpanJoinsByIds(evidenceSpanIds: readonly string[]): EvidenceSpanJoin[] {
    if (evidenceSpanIds.length === 0) return [];
    return this.spanJoins(`span.evidence_span_id IN (${placeholders(evidenceSpanIds.length)})`, [...evidenceSpanIds]);
  }

  findSpanJoinsByRevisionIds(sourceRevisionIds: readonly string[]): EvidenceSpanJoin[] {
    if (sourceRevisionIds.length === 0) return [];
    return this.spanJoins(`revision.source_revision_id IN (${placeholders(sourceRevisionIds.length)})`, [...sourceRevisionIds]);
  }

  findSpanJoinsForSource(input: { sourceId: string; after: SourceSpanCursor | null; limit: number }): EvidenceSpanJoin[] {
    const after = input.after;
    return this.spanJoins(
      `revision.source_id = ?${
        after === null
          ? ''
          : ` AND
       (revision.revision_seq, evidence.fragment_ordinal, span.start_utf8_byte,
        span.end_utf8_byte, span.evidence_span_id) > (?, ?, ?, ?, ?)`
      }`,
      after === null
        ? [input.sourceId]
        : [input.sourceId, after.revisionSeq, after.fragmentOrdinal, after.startUtf8Byte, after.endUtf8Byte, after.evidenceSpanId],
      'revision.revision_seq, evidence.fragment_ordinal, span.start_utf8_byte, span.end_utf8_byte, span.evidence_span_id',
      input.limit,
    );
  }

  countSpansForSource(sourceId: string): number {
    const count = this.db.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM se_evidence_spans AS span
       JOIN se_evidence AS evidence USING (evidence_id)
       JOIN se_source_revisions AS revision USING (source_revision_id)
       WHERE revision.source_id = ?`,
      sourceId,
    )?.count;
    if (count === undefined) throw new SourceEvidenceStateCorrupt();
    return count;
  }

  findImportByRequestId(importRequestId: string): FileImportReceipt | null {
    return importReceiptFromRow(this.db.get<ImportRow>(IMPORT_RECEIPT_SELECT, importRequestId));
  }

  findFileUpdateProvenance(sourceId: string): {
    fileOriginId: string;
    revisionOrigin: 'LIVE' | 'PORTABLE_RESTORE';
    portableOriginId: string | null;
  } | null {
    const row = this.db.get<{ stable_origin_key: Buffer; portable_origin_id: string | null }>(
      `SELECT stable_origin_key, portable_origin_id
       FROM se_sources WHERE source_id = ? AND source_kind = 'FILE'`,
      sourceId,
    );
    if (row === undefined || !Buffer.isBuffer(row.stable_origin_key) || row.stable_origin_key.length === 0) return null;
    const fileOriginId = `source:${row.stable_origin_key.toString('base64url')}`;
    return row.portable_origin_id === null
      ? { fileOriginId, revisionOrigin: 'LIVE', portableOriginId: null }
      : { fileOriginId, revisionOrigin: 'PORTABLE_RESTORE', portableOriginId: row.portable_origin_id };
  }

  insertImportReceipt(input: {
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
  }): FileImportReceipt {
    insertImportReceiptRow(this.db, input);
    const created = this.findImportByRequestId(input.importRequestId);
    if (created === null) throw new SourceEvidenceStateCorrupt();
    return created;
  }

  bindImportDistillationOperation(importRequestId: string, operationId: string): boolean {
    return (
      this.db.run(
        `UPDATE se_import_receipts SET distillation_operation_id = ?
       WHERE import_request_id = ? AND distillation_operation_id IS NULL`,
        operationId,
        importRequestId,
      ).changes === 1
    );
  }

  bindImportDistillationTerminalResult(importRequestId: string, operationId: string, terminalResult: string, completedAtMs: number): boolean {
    return bindImportTerminalResult(this.db, importRequestId, operationId, terminalResult, completedAtMs);
  }

  insertSourceRepresentation(input: Parameters<SqliteSourceDocumentStore['insertSourceRepresentation']>[0]): void {
    this.documents.insertSourceRepresentation(input);
  }

  findSourceRepresentation(sourceRevisionId: string): SourceRepresentationRecord | null {
    return this.documents.findSourceRepresentation(sourceRevisionId);
  }

  findExternalSearchResultForWebCommit(resultId: string): ExternalSearchResultForWebCommit | null {
    return this.documents.findExternalSearchResultForWebCommit(resultId);
  }

  findWebSourceReceiptByResultId(resultId: string): WebSourceReceipt | null {
    return this.documents.findWebSourceReceiptByResultId(resultId);
  }

  findWebSourceReceiptBySourceId(sourceId: string, nowMs: number): WebSourceReceipt | null {
    return this.documents.findWebSourceReceiptBySourceId(sourceId, nowMs);
  }

  findWebSourceReceiptsByOperation(operationId: string): readonly WebSourceReceipt[] {
    return this.documents.findWebSourceReceiptsByOperation(operationId);
  }

  expiredWebSourceTargets(nowMs: number, limit: number): readonly { sourceId: string; sourceGeneration: number }[] {
    return this.documents.expiredWebSourceTargets(nowMs, limit);
  }

  findWebSourceReadMetadata(sourceId: string, nowMs: number, sourceRevisionId: string | null): WebSourceReadMetadata | null {
    return this.documents.findWebSourceReadMetadata(sourceId, nowMs, sourceRevisionId);
  }

  insertWebSourceReceipt(input: Parameters<SqliteSourceDocumentStore['insertWebSourceReceipt']>[0]): WebSourceReceipt {
    return this.documents.insertWebSourceReceipt(input);
  }

  insertSpanNativeLocators(
    inputs: readonly {
      evidenceSpanId: string;
      locatorJson: string;
      createdAtMs: number;
    }[],
  ): void {
    if (inputs.length === 0) return;
    for (const input of inputs) {
      this.db.run(
        `INSERT INTO se_span_native_locators (evidence_span_id, locator_json, created_at_ms)
         VALUES (?, ?, ?)`,
        input.evidenceSpanId,
        input.locatorJson,
        input.createdAtMs,
      );
    }
  }

  findSpanNativeLocator(evidenceSpanId: string): string | null {
    return (
      this.db.get<{ locator_json: string }>(`SELECT locator_json FROM se_span_native_locators WHERE evidence_span_id = ?`, evidenceSpanId)?.locator_json ?? null
    );
  }

  capabilityOutputInputRefs(sourceId: string) {
    return capabilityOutputInputRefs(this.db, sourceId);
  }

  capabilityOutputAvailable(sourceId: string): boolean {
    return capabilityOutputAvailable(this.db, sourceId);
  }

  capabilityOutputsDependingOn(sourceId: string, limit: number) {
    return capabilityOutputsDependingOn(this.db, sourceId, limit);
  }

  markSourceDeletePending(sourceId: string, expectedGeneration: number): boolean {
    return this.db.transaction(() => {
      const source = this.findSourceById(sourceId);
      if (source === null || source.sourceGeneration !== expectedGeneration || source.lifecycleState !== 'ACTIVE') return false;
      const head = this.db.get<{ generation: number }>(`SELECT generation FROM se_conversation_heads WHERE active_source_id = ?`, sourceId);
      if (head !== undefined && head.generation >= Number.MAX_SAFE_INTEGER) throw new SourceEvidenceStateCorrupt();
      this.db.run(`UPDATE se_conversation_heads SET active_source_id = NULL, generation = generation + 1 WHERE active_source_id = ?`, sourceId);
      const changed =
        this.db.run(
          `UPDATE se_sources SET lifecycle_state = 'DELETE_PENDING', source_generation = source_generation + 1
         WHERE source_id = ? AND source_generation = ? AND lifecycle_state = 'ACTIVE'`,
          sourceId,
          expectedGeneration,
        ).changes === 1;
      if (!changed) throw new SourceEvidenceStateCorrupt();
      this.recordSourceChange(sourceId, Date.now(), this.findLatestRevision(sourceId) === null ? 0 : -1);
      return true;
    });
  }

  markSourceContentRemoved(sourceId: string, expectedGeneration: number): boolean {
    const changed =
      this.db.run(
        `UPDATE se_sources SET lifecycle_state = 'CONTENT_REMOVED'
       WHERE source_id = ? AND source_generation = ? AND lifecycle_state = 'DELETE_PENDING'`,
        sourceId,
        expectedGeneration,
      ).changes === 1;
    if (changed) this.recordSourceChange(sourceId, Date.now(), 0);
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
    const rows = this.db.all<SpanJoinRow>(spanJoinSql(predicate, order, limit !== undefined), ...parameters, ...(limit === undefined ? [] : [limit]));
    return rows.map(requireSpanJoinRow);
  }
}
