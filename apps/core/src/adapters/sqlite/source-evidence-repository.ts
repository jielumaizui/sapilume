import { randomUUID } from 'node:crypto';
import {
  EvidenceContentJoinSchema,
  EvidenceRecordSchema,
  EvidenceSpanJoinSchema,
  EvidenceSpanRecordSchema,
  FileSourceRecordSchema,
  ImportOperationRecordSchema,
  SourceRecordSchema,
  SourceRevisionRecordSchema,
  type EvidenceContentJoin,
  type EvidenceRecord,
  type EvidenceSpanJoin,
  type EvidenceSpanRecord,
  type FileImportTransformCode,
  type FileSourceRecord,
  type ImportOperationRecord,
  type SourceRecord,
  type SourceRevisionRecord,
} from '../../modules/source-evidence/source-evidence-contract.js';
import {
  SourceEvidenceStateCorrupt,
  type SourceEvidenceRepository,
} from '../../modules/source-evidence/source-evidence.js';
import type { SqliteDatabase, SqliteValue } from './database.js';

interface SourceRow {
  source_id: string;
  source_kind: string;
  source_key: string;
  project_id: string | null;
  project_status: string;
  source_generation: number;
  turn_id: string | null;
  agent_registration_id: string | null;
  connector_installation_id: string | null;
  native_session_id: string | null;
  native_turn_id: string | null;
}

interface FileSourceRow {
  source_id: string;
  import_operation_id: string;
  original_sha256: string;
  original_byte_length: number;
  canonical_sha256: string;
  canonical_byte_length: number;
  transform_code: string;
}

interface ImportOperationRow {
  import_operation_id: string;
  import_request_id: string;
  permission_id: string;
  mode: string;
  project_id: string;
  user_id: string;
  source_id: string;
  original_sha256: string;
  created_at_ms: number;
}

interface DeletedFileImportRequestRow {
  import_request_id: string;
  project_id: string;
  user_id: string;
  original_sha256: string;
}

interface RevisionRow {
  source_revision_id: string;
  source_id: string;
  parent_source_revision_id: string | null;
  revision_seq: number;
  project_id: string | null;
  revision_kind: string;
  completeness: string;
  turn_id: string | null;
  event_identity_key: string;
  acceptance_seq: number;
  native_turn_id: string | null;
  stop_cycle: number | null;
  stop_hook_active: number | null;
  content_id: string;
  agent_session_generation: number | null;
  permission_generation: number | null;
  deletion_generation_observed: number | null;
  occurred_at_ms: number | null;
  captured_at_ms: number | null;
  received_at_ms: number;
}

interface EvidenceRow {
  evidence_id: string;
  source_revision_id: string;
  role: string;
  fragment_ordinal: number;
  project_id: string | null;
  agent_registration_id: string | null;
}

interface SpanRow {
  evidence_span_id: string;
  evidence_id: string;
  start_utf8_byte: number;
  end_utf8_byte: number;
  quote_sha256: string;
  line_start: number | null;
  line_end: number | null;
}

interface SpanJoinRow {
  evidence_span_id: string;
  evidence_id: string;
  source_revision_id: string;
  source_id: string;
  revision_seq: number;
  fragment_ordinal: number;
  role: string;
  revision_project_id: string | null;
  content_id: string;
  occurred_at_ms: number | null;
  captured_at_ms: number | null;
  received_at_ms: number;
  start_utf8_byte: number;
  end_utf8_byte: number;
  quote_sha256: string;
  line_start: number | null;
  line_end: number | null;
}

interface ContentJoinRow {
  evidence_id: string;
  source_revision_id: string;
  source_id: string;
  revision_seq: number;
  fragment_ordinal: number;
  role: string;
  revision_project_id: string | null;
  occurred_at_ms: number | null;
  captured_at_ms: number | null;
  received_at_ms: number;
  content_id: string;
}

const SOURCE_SELECT = `SELECT source.source_id, source.source_kind, source.source_key,
       source.project_id, source.project_status, source.source_generation,
       conversation.turn_id, conversation.agent_registration_id,
       conversation.connector_installation_id, conversation.native_session_id,
       conversation.native_turn_id
  FROM se_sources AS source
  LEFT JOIN se_conversation_sources AS conversation
    ON conversation.source_id = source.source_id`;

const REVISION_SELECT = `SELECT source_revision_id, source_id, parent_source_revision_id,
       revision_seq, project_id, revision_kind, completeness, turn_id,
       event_identity_key, acceptance_seq, native_turn_id, stop_cycle,
       stop_hook_active, content_id, agent_session_generation,
       permission_generation, deletion_generation_observed, occurred_at_ms,
       captured_at_ms, received_at_ms
  FROM se_source_revisions`;

const SPAN_JOIN_SELECT = `SELECT span.evidence_span_id, span.evidence_id,
       evidence.source_revision_id, revision.source_id, revision.revision_seq,
       evidence.fragment_ordinal, evidence.role,
       revision.project_id AS revision_project_id, revision.content_id,
       revision.occurred_at_ms, revision.captured_at_ms, revision.received_at_ms,
       span.start_utf8_byte, span.end_utf8_byte, span.quote_sha256,
       span.line_start, span.line_end
  FROM se_evidence_spans AS span
  JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
  JOIN se_source_revisions AS revision
    ON revision.source_revision_id = evidence.source_revision_id`;

/** SQLite adapter for SourceEvidence; it only touches se_* tables. */
export class SqliteSourceEvidenceRepository implements SourceEvidenceRepository {
  constructor(private readonly db: SqliteDatabase) {}

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }

  findConversationSource(sourceKey: string): SourceRecord | null {
    const row = this.db.get<SourceRow>(
      `${SOURCE_SELECT}
       WHERE source.source_kind = 'AGENT_CONVERSATION' AND source.source_key = ?
       ORDER BY source.source_generation DESC LIMIT 1`,
      sourceKey,
    );
    return row === undefined ? null : this.toSource(row);
  }

  findSourceById(sourceId: string): SourceRecord | null {
    const row = this.db.get<SourceRow>(`${SOURCE_SELECT} WHERE source.source_id = ?`, sourceId);
    return row === undefined ? null : this.toSource(row);
  }

  insertConversationSource(input: {
    sourceKey: string;
    turnId: string | null;
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
    nativeTurnId: string | null;
    projectId: string | null;
    projectStatus: 'RESOLVED' | 'LEGACY_PROJECT_UNRESOLVED';
    sourceGeneration: number;
  }): SourceRecord {
    const sourceId = randomUUID();
    this.requireOne(
      this.db.run(
        `INSERT INTO se_sources (
           source_id, source_kind, source_key, project_id, project_status,
           source_generation, created_at_ms
         ) VALUES (?, 'AGENT_CONVERSATION', ?, ?, ?, ?, ?)`,
        sourceId,
        input.sourceKey,
        input.projectId,
        input.projectStatus,
        input.sourceGeneration,
        Date.now(),
      ),
    );
    this.requireOne(
      this.db.run(
        `INSERT INTO se_conversation_sources (
           source_id, turn_id, agent_registration_id, connector_installation_id,
           native_session_id, native_turn_id, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        sourceId,
        input.turnId,
        input.agentRegistrationId,
        input.connectorInstallationId,
        input.nativeSessionId,
        input.nativeTurnId,
        Date.now(),
      ),
    );
    const created = this.findSourceById(sourceId);
    if (created === null) {
      throw new SourceEvidenceStateCorrupt();
    }
    return created;
  }

  findImportByRequestId(importRequestId: string): ImportOperationRecord | null {
    const row = this.db.get<ImportOperationRow>(
      `SELECT import_operation_id, import_request_id, permission_id, mode,
              project_id, user_id, source_id, original_sha256, created_at_ms
       FROM se_import_operations WHERE import_request_id = ?`,
      importRequestId,
    );
    if (row === undefined) {
      return null;
    }
    const parsed = ImportOperationRecordSchema.safeParse({
      importOperationId: row.import_operation_id,
      importRequestId: row.import_request_id,
      permissionId: row.permission_id,
      mode: row.mode,
      projectId: row.project_id,
      userId: row.user_id,
      sourceId: row.source_id,
      originalSha256: row.original_sha256,
      createdAtMs: row.created_at_ms,
    });
    if (!parsed.success) {
      throw new SourceEvidenceStateCorrupt();
    }
    return parsed.data;
  }

  findDeletedFileImportRequest(importRequestId: string): {
    importRequestId: string;
    projectId: string;
    userId: string;
    originalSha256: string;
  } | null {
    const row = this.db.get<DeletedFileImportRequestRow>(
      `SELECT import_request_id, project_id, user_id, original_sha256
       FROM se_deleted_file_import_requests WHERE import_request_id = ?`,
      importRequestId,
    );
    if (row === undefined) return null;
    if (
      row.import_request_id.length === 0 ||
      row.project_id.length === 0 ||
      row.user_id.length === 0 ||
      row.original_sha256.length === 0
    ) {
      throw new SourceEvidenceStateCorrupt();
    }
    return {
      importRequestId: row.import_request_id,
      projectId: row.project_id,
      userId: row.user_id,
      originalSha256: row.original_sha256,
    };
  }

  findFileSource(sourceId: string): FileSourceRecord | null {
    const row = this.db.get<FileSourceRow>(
      `SELECT source_id, import_operation_id, original_sha256,
              original_byte_length, canonical_sha256, canonical_byte_length,
              transform_code
       FROM se_file_sources WHERE source_id = ?`,
      sourceId,
    );
    if (row === undefined) {
      return null;
    }
    const parsed = FileSourceRecordSchema.safeParse({
      sourceId: row.source_id,
      importOperationId: row.import_operation_id,
      originalSha256: row.original_sha256,
      originalByteLength: row.original_byte_length,
      canonicalSha256: row.canonical_sha256,
      canonicalByteLength: row.canonical_byte_length,
      transformCode: row.transform_code,
    });
    if (!parsed.success) {
      throw new SourceEvidenceStateCorrupt();
    }
    return parsed.data;
  }

  insertManualFileSource(input: {
    sourceKey: string;
    projectId: string;
    importOperationId: string;
    importRequestId: string;
    permissionId: string;
    mode: 'IMPORT_ONLY' | 'IMPORT_AND_DISTILL';
    userId: string;
    originalSha256: string;
    originalByteLength: number;
    canonicalSha256: string;
    canonicalByteLength: number;
    transformCode: FileImportTransformCode;
  }): SourceRecord {
    const sourceId = randomUUID();
    const now = Date.now();
    this.requireOne(
      this.db.run(
        `INSERT INTO se_sources (
           source_id, source_kind, source_key, project_id, project_status,
           source_generation, created_at_ms
         ) VALUES (?, 'MANUAL_FILE', ?, ?, 'RESOLVED', 1, ?)`,
        sourceId,
        input.sourceKey,
        input.projectId,
        now,
      ),
    );
    this.requireOne(
      this.db.run(
        `INSERT INTO se_import_operations (
           import_operation_id, import_request_id, permission_id, mode,
           project_id, user_id, source_id, original_sha256, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.importOperationId,
        input.importRequestId,
        input.permissionId,
        input.mode,
        input.projectId,
        input.userId,
        sourceId,
        input.originalSha256,
        now,
      ),
    );
    this.requireOne(
      this.db.run(
        `INSERT INTO se_file_sources (
           source_id, import_operation_id, original_sha256,
           original_byte_length, canonical_sha256, canonical_byte_length,
           transform_code, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        sourceId,
        input.importOperationId,
        input.originalSha256,
        input.originalByteLength,
        input.canonicalSha256,
        input.canonicalByteLength,
        input.transformCode,
        now,
      ),
    );
    const created = this.findSourceById(sourceId);
    if (created === null) {
      throw new SourceEvidenceStateCorrupt();
    }
    return created;
  }

  hasUserFragment(sourceId: string): boolean {
    return (
      this.db.get<{ present: number }>(
        `SELECT 1 AS present FROM se_source_revisions
         WHERE source_id = ? AND revision_kind = 'USER_PROMPT_SUBMITTED' LIMIT 1`,
        sourceId,
      ) !== undefined
    );
  }

  sourceHasStopRevision(sourceId: string): boolean {
    return (
      this.db.get<{ present: number }>(
        `SELECT 1 AS present FROM se_source_revisions
         WHERE source_id = ? AND revision_kind = 'ASSISTANT_STOP_OBSERVED' LIMIT 1`,
        sourceId,
      ) !== undefined
    );
  }

  findStreamRevisionsAfter(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
    projectId: string;
    afterAcceptanceSeq: number;
    limit: number;
  }): SourceRevisionRecord[] {
    return this.db
      .all<RevisionRow>(
        `SELECT revision.* FROM se_source_revisions AS revision
         JOIN se_conversation_sources AS conversation
           ON conversation.source_id = revision.source_id
         WHERE conversation.agent_registration_id = ?
           AND conversation.connector_installation_id = ?
           AND conversation.native_session_id = ?
           AND revision.project_id = ?
           AND revision.acceptance_seq > ?
         ORDER BY revision.acceptance_seq, revision.source_revision_id
         LIMIT ?`,
        input.agentRegistrationId,
        input.connectorInstallationId,
        input.nativeSessionId,
        input.projectId,
        input.afterAcceptanceSeq,
        input.limit,
      )
      .map((row) => this.toRevision(row));
  }

  findLatestStreamRevision(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
    projectId: string;
  }): SourceRevisionRecord | null {
    const row = this.db.get<RevisionRow>(
      `SELECT revision.* FROM se_source_revisions AS revision
       JOIN se_conversation_sources AS conversation
         ON conversation.source_id = revision.source_id
       WHERE conversation.agent_registration_id = ?
         AND conversation.connector_installation_id = ?
         AND conversation.native_session_id = ?
         AND revision.project_id = ?
       ORDER BY revision.acceptance_seq DESC, revision.source_revision_id DESC
       LIMIT 1`,
      input.agentRegistrationId,
      input.connectorInstallationId,
      input.nativeSessionId,
      input.projectId,
    );
    return row === undefined ? null : this.toRevision(row);
  }

  findRevisionByIdentity(eventIdentityKey: string): SourceRevisionRecord | null {
    const row = this.db.get<RevisionRow>(
      `${REVISION_SELECT} WHERE event_identity_key = ?`,
      eventIdentityKey,
    );
    return row === undefined ? null : this.toRevision(row);
  }

  findRevisionById(sourceRevisionId: string): SourceRevisionRecord | null {
    const row = this.db.get<RevisionRow>(
      `${REVISION_SELECT} WHERE source_revision_id = ?`,
      sourceRevisionId,
    );
    return row === undefined ? null : this.toRevision(row);
  }

  findStopRevisionByCycle(sourceId: string, stopCycle: number): SourceRevisionRecord | null {
    const row = this.db.get<RevisionRow>(
      `${REVISION_SELECT}
       WHERE source_id = ? AND revision_kind = 'ASSISTANT_STOP_OBSERVED' AND stop_cycle = ?`,
      sourceId,
      stopCycle,
    );
    return row === undefined ? null : this.toRevision(row);
  }

  findLatestRevision(sourceId: string): SourceRevisionRecord | null {
    const row = this.db.get<RevisionRow>(
      `${REVISION_SELECT} WHERE source_id = ? ORDER BY revision_seq DESC LIMIT 1`,
      sourceId,
    );
    return row === undefined ? null : this.toRevision(row);
  }

  findRevisionsInSeqRange(
    sourceId: string,
    minRevisionSeq: number,
    maxRevisionSeq: number,
  ): SourceRevisionRecord[] {
    return this.db
      .all<RevisionRow>(
        `${REVISION_SELECT}
         WHERE source_id = ? AND revision_seq >= ? AND revision_seq <= ?
         ORDER BY revision_seq`,
        sourceId,
        minRevisionSeq,
        maxRevisionSeq,
      )
      .map((row) => this.toRevision(row));
  }

  findRevisionsAfter(
    sourceId: string,
    afterRevisionSeq: number,
    limit: number,
  ): SourceRevisionRecord[] {
    return this.db
      .all<RevisionRow>(
        `${REVISION_SELECT}
         WHERE source_id = ? AND revision_seq > ? ORDER BY revision_seq LIMIT ?`,
        sourceId,
        afterRevisionSeq,
        limit,
      )
      .map((row) => this.toRevision(row));
  }

  findContentObjectByHash(sha256: string): { contentId: string } | null {
    const row = this.db.get<{ content_id: string }>(
      'SELECT content_id FROM se_content_objects WHERE sha256 = ?',
      sha256,
    );
    return row === undefined ? null : { contentId: row.content_id };
  }

  insertContentObject(sha256: string, payload: string): string {
    const contentId = randomUUID();
    this.requireOne(
      this.db.run(
        'INSERT INTO se_content_objects (content_id, sha256, payload, created_at_ms) VALUES (?, ?, ?, ?)',
        contentId,
        sha256,
        payload,
        Date.now(),
      ),
    );
    return contentId;
  }

  readContentObject(contentId: string): { sha256: string; payload: string } | null {
    const row = this.db.get<{ sha256: string; payload: string }>(
      'SELECT sha256, payload FROM se_content_objects WHERE content_id = ?',
      contentId,
    );
    return row ?? null;
  }

  insertRevision(input: {
    sourceId: string;
    parentSourceRevisionId: string | null;
    revisionSeq: number;
    projectId: string | null;
    revisionKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
    turnId: string | null;
    eventIdentityKey: string;
    acceptanceSeq: number;
    nativeTurnId: string;
    stopCycle: number | null;
    stopHookActive: boolean | null;
    contentId: string;
    agentSessionGeneration: number | null;
    permissionGeneration: number | null;
    deletionGenerationObserved: number | null;
    occurredAtMs: number | null;
    capturedAtMs: number | null;
    receivedAtMs: number;
  }): SourceRevisionRecord {
    const sourceRevisionId = randomUUID();
    this.requireOne(
      this.db.run(
        `INSERT INTO se_source_revisions (
           source_revision_id, source_id, parent_source_revision_id,
           revision_seq, project_id, revision_kind, completeness, turn_id,
           event_identity_key, acceptance_seq, native_turn_id, stop_cycle,
           stop_hook_active, content_id, agent_session_generation,
           permission_generation, deletion_generation_observed, occurred_at_ms,
           captured_at_ms, received_at_ms, committed_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, 'COMPLETE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        sourceRevisionId,
        input.sourceId,
        input.parentSourceRevisionId,
        input.revisionSeq,
        input.projectId,
        input.revisionKind,
        input.turnId,
        input.eventIdentityKey,
        input.acceptanceSeq,
        input.nativeTurnId,
        input.stopCycle,
        input.stopHookActive === null ? null : input.stopHookActive ? 1 : 0,
        input.contentId,
        input.agentSessionGeneration,
        input.permissionGeneration,
        input.deletionGenerationObserved,
        input.occurredAtMs,
        input.capturedAtMs,
        input.receivedAtMs,
        Date.now(),
      ),
    );
    const created = this.findRevisionById(sourceRevisionId);
    if (created === null) {
      throw new SourceEvidenceStateCorrupt();
    }
    return created;
  }

  insertEvidence(input: {
    sourceRevisionId: string;
    role: 'USER' | 'AGENT_GENERATED';
    fragmentOrdinal: number;
    projectId: string | null;
    agentRegistrationId: string | null;
  }): EvidenceRecord {
    const evidenceId = randomUUID();
    this.requireOne(
      this.db.run(
        `INSERT INTO se_evidence (
           evidence_id, source_revision_id, role, fragment_ordinal, project_id,
           agent_registration_id, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        evidenceId,
        input.sourceRevisionId,
        input.role,
        input.fragmentOrdinal,
        input.projectId,
        input.agentRegistrationId,
        Date.now(),
      ),
    );
    const created = this.findEvidenceByRevision(input.sourceRevisionId);
    if (created === null) {
      throw new SourceEvidenceStateCorrupt();
    }
    return created;
  }

  findEvidenceByRevision(sourceRevisionId: string): EvidenceRecord | null {
    const row = this.db.get<EvidenceRow>(
      `SELECT evidence_id, source_revision_id, role, fragment_ordinal, project_id,
              agent_registration_id
       FROM se_evidence WHERE source_revision_id = ? ORDER BY fragment_ordinal LIMIT 1`,
      sourceRevisionId,
    );
    if (row === undefined) {
      return null;
    }
    const parsed = EvidenceRecordSchema.safeParse({
      evidenceId: row.evidence_id,
      sourceRevisionId: row.source_revision_id,
      role: row.role,
      fragmentOrdinal: row.fragment_ordinal,
      projectId: row.project_id,
      agentRegistrationId: row.agent_registration_id,
    });
    if (!parsed.success) {
      throw new SourceEvidenceStateCorrupt();
    }
    return parsed.data;
  }

  insertEvidenceSpan(input: {
    evidenceId: string;
    startUtf8Byte: number;
    endUtf8Byte: number;
    quoteSha256: string;
    lineStart: number | null;
    lineEnd: number | null;
  }): EvidenceSpanRecord {
    const evidenceSpanId = randomUUID();
    this.requireOne(
      this.db.run(
        `INSERT INTO se_evidence_spans (
           evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte,
           quote_sha256, line_start, line_end, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        evidenceSpanId,
        input.evidenceId,
        input.startUtf8Byte,
        input.endUtf8Byte,
        input.quoteSha256,
        input.lineStart,
        input.lineEnd,
        Date.now(),
      ),
    );
    const created = this.findSpansByEvidence(input.evidenceId).find(
      (span) => span.evidenceSpanId === evidenceSpanId,
    );
    if (created === undefined) {
      throw new SourceEvidenceStateCorrupt();
    }
    return created;
  }

  findSpansByEvidence(evidenceId: string): EvidenceSpanRecord[] {
    return this.db
      .all<SpanRow>(
        `SELECT evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte,
                quote_sha256, line_start, line_end
         FROM se_evidence_spans WHERE evidence_id = ?
         ORDER BY start_utf8_byte, evidence_span_id`,
        evidenceId,
      )
      .map((row) => this.toSpan(row));
  }

  findSpanJoinsByIds(evidenceSpanIds: readonly string[]): EvidenceSpanJoin[] {
    if (evidenceSpanIds.length === 0) {
      return [];
    }
    const placeholders = evidenceSpanIds.map(() => '?').join(', ');
    return this.db
      .all<SpanJoinRow>(
        `${SPAN_JOIN_SELECT} WHERE span.evidence_span_id IN (${placeholders})`,
        ...evidenceSpanIds,
      )
      .map((row) => this.toSpanJoin(row));
  }

  findLatestSpanJoinByRole(projectId: string, role: 'AGENT_GENERATED'): EvidenceSpanJoin | null {
    const row = this.db.get<SpanJoinRow>(
      `${SPAN_JOIN_SELECT}
       WHERE revision.project_id = ? AND evidence.role = ?
       ORDER BY revision.acceptance_seq DESC, span.evidence_span_id DESC
       LIMIT 1`,
      projectId,
      role,
    );
    return row === undefined ? null : this.toSpanJoin(row);
  }

  findSpanJoinsByRevisionIds(sourceRevisionIds: readonly string[]): EvidenceSpanJoin[] {
    if (sourceRevisionIds.length === 0) {
      return [];
    }
    const placeholders = sourceRevisionIds.map(() => '?').join(', ');
    return this.db
      .all<SpanJoinRow>(
        `${SPAN_JOIN_SELECT}
         WHERE evidence.source_revision_id IN (${placeholders})
         ORDER BY revision.revision_seq, evidence.fragment_ordinal, span.start_utf8_byte`,
        ...sourceRevisionIds,
      )
      .map((row) => this.toSpanJoin(row));
  }

  listSourceRevisionIds(sourceId: string): readonly string[] {
    return this.db
      .all<{ source_revision_id: string }>(
        `SELECT source_revision_id FROM se_source_revisions
         WHERE source_id = ? ORDER BY revision_seq, source_revision_id`,
        sourceId,
      )
      .map((row) => row.source_revision_id);
  }

  findEvidenceJoinsContainingText(projectId: string, quote: string): EvidenceContentJoin[] {
    // Two rows are enough to distinguish zero / exactly one / ambiguous; the
    // owner re-verifies every candidate byte-for-byte before resolving.
    return this.db
      .all<ContentJoinRow>(
        `SELECT evidence.evidence_id, evidence.source_revision_id, revision.source_id,
                revision.revision_seq, evidence.fragment_ordinal, evidence.role,
                revision.project_id AS revision_project_id,
                revision.occurred_at_ms, revision.captured_at_ms, revision.received_at_ms,
                revision.content_id
         FROM se_evidence AS evidence
         JOIN se_source_revisions AS revision
           ON revision.source_revision_id = evidence.source_revision_id
         JOIN se_content_objects AS content ON content.content_id = revision.content_id
         WHERE revision.project_id = ? AND instr(content.payload, ?) > 0
         ORDER BY evidence.evidence_id
         LIMIT 2`,
        projectId,
        quote,
      )
      .map((row) => {
        const parsed = EvidenceContentJoinSchema.safeParse({
          evidenceId: row.evidence_id,
          sourceRevisionId: row.source_revision_id,
          sourceId: row.source_id,
          revisionSeq: row.revision_seq,
          fragmentOrdinal: row.fragment_ordinal,
          role: row.role,
          revisionProjectId: row.revision_project_id,
          occurredAtMs: row.occurred_at_ms,
          capturedAtMs: row.captured_at_ms,
          receivedAtMs: row.received_at_ms,
          contentId: row.content_id,
        });
        if (!parsed.success) {
          throw new SourceEvidenceStateCorrupt();
        }
        return parsed.data;
      });
  }

  deleteSourcesByKeyUpToGeneration(sourceKey: string, maxSourceGeneration: number): void {
    this.deleteSourceRows(
      `SELECT source_id FROM se_sources
       WHERE source_key = ? AND source_generation <= ?`,
      [sourceKey, maxSourceGeneration],
    );
  }

  recordDeletedFileImportRequestsForSource(input: {
    sourceId: string;
    deletionGeneration: number;
    deletedAtMs: number;
  }): void {
    this.db.run(
      `INSERT OR IGNORE INTO se_deleted_file_import_requests
         (import_request_id, source_id, project_id, user_id, original_sha256,
          deletion_generation, deleted_at_ms)
       SELECT operation.import_request_id, operation.source_id, operation.project_id,
              operation.user_id, operation.original_sha256, ?, ?
       FROM se_import_operations AS operation
       WHERE operation.source_id = ?`,
      input.deletionGeneration,
      input.deletedAtMs,
      input.sourceId,
    );
  }

  deleteSourceByIdUpToGeneration(sourceId: string, maxSourceGeneration: number): void {
    this.deleteSourceRows(
      `SELECT source_id FROM se_sources
       WHERE source_id = ? AND source_generation <= ?`,
      [sourceId, maxSourceGeneration],
    );
  }

  deleteLegacySourcesUpToGeneration(
    agentRegistrationId: string,
    nativeSessionId: string,
    maxSourceGeneration: number,
  ): void {
    this.deleteSourceRows(
      `SELECT source.source_id FROM se_sources AS source
       JOIN se_conversation_sources AS conversation
         ON conversation.source_id = source.source_id
       WHERE conversation.turn_id IS NULL
         AND conversation.agent_registration_id = ?
         AND conversation.native_session_id = ?
         AND source.source_generation <= ?`,
      [agentRegistrationId, nativeSessionId, maxSourceGeneration],
    );
  }

  private deleteSourceRows(sql: string, parameters: readonly SqliteValue[]): void {
    const sources = this.db.all<{ source_id: string }>(sql, ...parameters);
    for (const source of sources) {
      const contents = this.db.all<{ content_id: string }>(
        'SELECT DISTINCT content_id FROM se_source_revisions WHERE source_id = ?',
        source.source_id,
      );
      this.db.run(
        `DELETE FROM se_evidence_spans WHERE evidence_id IN (
           SELECT evidence_id FROM se_evidence WHERE source_revision_id IN (
             SELECT source_revision_id FROM se_source_revisions WHERE source_id = ?))`,
        source.source_id,
      );
      this.db.run(
        `DELETE FROM se_evidence WHERE source_revision_id IN (
           SELECT source_revision_id FROM se_source_revisions WHERE source_id = ?)`,
        source.source_id,
      );
      this.db.run('DELETE FROM se_source_revisions WHERE source_id = ?', source.source_id);
      for (const content of contents) {
        const stillUsed = this.db.get<{ n: number }>(
          'SELECT COUNT(*) AS n FROM se_source_revisions WHERE content_id = ?',
          content.content_id,
        );
        if ((stillUsed?.n ?? 0) === 0) {
          this.db.run('DELETE FROM se_content_objects WHERE content_id = ?', content.content_id);
        }
      }
      this.db.run('DELETE FROM se_conversation_sources WHERE source_id = ?', source.source_id);
      this.db.run('DELETE FROM se_file_sources WHERE source_id = ?', source.source_id);
      this.db.run('DELETE FROM se_import_operations WHERE source_id = ?', source.source_id);
      this.db.run('DELETE FROM se_source_aliases WHERE source_id = ?', source.source_id);
      this.db.run('DELETE FROM se_sources WHERE source_id = ?', source.source_id);
    }
  }

  private requireOne(result: { changes: number }): void {
    if (result.changes !== 1) {
      throw new SourceEvidenceStateCorrupt();
    }
  }

  private toSource(row: SourceRow): SourceRecord {
    const parsed = SourceRecordSchema.safeParse({
      sourceId: row.source_id,
      sourceKind: row.source_kind,
      sourceKey: row.source_key,
      projectId: row.project_id,
      projectStatus: row.project_status,
      sourceGeneration: row.source_generation,
      turnId: row.turn_id,
      agentRegistrationId: row.agent_registration_id,
      connectorInstallationId: row.connector_installation_id,
      nativeSessionId: row.native_session_id,
      nativeTurnId: row.native_turn_id,
    });
    if (!parsed.success) {
      throw new SourceEvidenceStateCorrupt();
    }
    return parsed.data;
  }

  private toRevision(row: RevisionRow): SourceRevisionRecord {
    const parsed = SourceRevisionRecordSchema.safeParse({
      sourceRevisionId: row.source_revision_id,
      sourceId: row.source_id,
      parentSourceRevisionId: row.parent_source_revision_id,
      revisionSeq: row.revision_seq,
      projectId: row.project_id,
      revisionKind: row.revision_kind,
      completeness: row.completeness,
      turnId: row.turn_id,
      eventIdentityKey: row.event_identity_key,
      acceptanceSeq: row.acceptance_seq,
      nativeTurnId: row.native_turn_id,
      stopCycle: row.stop_cycle,
      stopHookActive:
        row.stop_hook_active === null
          ? null
          : row.stop_hook_active === 1
            ? true
            : row.stop_hook_active === 0
              ? false
              : row.stop_hook_active,
      contentId: row.content_id,
      agentSessionGeneration: row.agent_session_generation,
      permissionGeneration: row.permission_generation,
      deletionGenerationObserved: row.deletion_generation_observed,
      occurredAtMs: row.occurred_at_ms,
      capturedAtMs: row.captured_at_ms,
      receivedAtMs: row.received_at_ms,
    });
    if (!parsed.success) {
      throw new SourceEvidenceStateCorrupt();
    }
    return parsed.data;
  }

  private toSpan(row: SpanRow): EvidenceSpanRecord {
    const parsed = EvidenceSpanRecordSchema.safeParse({
      evidenceSpanId: row.evidence_span_id,
      evidenceId: row.evidence_id,
      startUtf8Byte: row.start_utf8_byte,
      endUtf8Byte: row.end_utf8_byte,
      quoteSha256: row.quote_sha256,
      lineStart: row.line_start,
      lineEnd: row.line_end,
    });
    if (!parsed.success) {
      throw new SourceEvidenceStateCorrupt();
    }
    return parsed.data;
  }

  private toSpanJoin(row: SpanJoinRow): EvidenceSpanJoin {
    const parsed = EvidenceSpanJoinSchema.safeParse({
      evidenceSpanId: row.evidence_span_id,
      evidenceId: row.evidence_id,
      sourceRevisionId: row.source_revision_id,
      sourceId: row.source_id,
      revisionSeq: row.revision_seq,
      fragmentOrdinal: row.fragment_ordinal,
      role: row.role,
      revisionProjectId: row.revision_project_id,
      contentId: row.content_id,
      occurredAtMs: row.occurred_at_ms,
      capturedAtMs: row.captured_at_ms,
      receivedAtMs: row.received_at_ms,
      startUtf8Byte: row.start_utf8_byte,
      endUtf8Byte: row.end_utf8_byte,
      quoteSha256: row.quote_sha256,
      lineStart: row.line_start,
      lineEnd: row.line_end,
    });
    if (!parsed.success) {
      throw new SourceEvidenceStateCorrupt();
    }
    return parsed.data;
  }
}
