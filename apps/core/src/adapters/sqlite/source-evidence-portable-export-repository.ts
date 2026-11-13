import type {
  PortableContentMetaRecord,
  PortableEvidenceRecord,
  PortableEvidenceSpanRecord,
  PortableSourceFolderRecord,
  PortableSourceOrganizationRecord,
  PortableSourceOriginFact,
  PortableSourceRecord,
  PortableWebSourceProvenanceRecord,
  PortableSourceRepresentationRecord,
  PortableSourceRevisionRecord,
  SourceEvidencePortableExportReadPort,
} from '../../modules/source-evidence/portable-export-contract.js';
import { SourceEvidenceReadInvalid, SourceEvidenceStateCorrupt } from '../../modules/source-evidence/source-evidence-values.js';
import {
  evidenceFromRow,
  requireRevisionRow,
  sourceFolderFromRow,
  sourceFromRow,
  sourceOrganizationFromRow,
  type EvidenceRow,
  type RevisionRow,
  type SourceFolderRow,
  type SourceOrganizationRow,
  type SourceRow,
  type SpanRow,
} from './source-evidence-row-codec.js';
import type { SqliteDatabase } from './database.js';

const MAX_RECORD_TEXT_BYTES = 16 * 1024 * 1024;
const CONTENT_CHUNK_BYTES = 1024 * 1024;

function validNonnegative(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function validPositive(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1;
}

function boundedText(value: string, maximum = MAX_RECORD_TEXT_BYTES): boolean {
  const bytes = Buffer.byteLength(value, 'utf8');
  return bytes >= 1 && bytes <= maximum;
}

function validSha256(value: string): boolean {
  return /^[a-f0-9]{64}$/u.test(value);
}

interface OriginFactRow extends SourceRow {
  portable_origin_id: string | null;
  revision_count: number;
  accepted_live_turn_count: number;
  accepted_history_turn_count: number;
  accepted_identity_mismatch_count: number;
  live_revision_count: number;
  history_backfill_revision_count: number;
  portable_revision_count: number;
  evidence_count: number;
  matching_origin_agent_evidence_count: number;
  non_null_evidence_agent_count: number;
  matching_history_stream_count: number;
  exact_history_stream_count: number;
  matching_history_surface: string | null;
  matching_history_reader_version: number | null;
  portable_origin_class: 'AGENT' | 'FILE' | 'VERIFIED_OBSERVATION' | 'USER_COMMAND' | 'WEB' | 'CAPABILITY_OUTPUT' | 'COGNITION_DERIVATION' | null;
  portable_source_kind: PortableSourceOriginFact['sourceKind'] | null;
  portable_agent_type: string | null;
  portable_surface: string | null;
  portable_reader_version: number | null;
  portable_capture_origin: 'LIVE' | 'HISTORY_BACKFILL' | 'MIXED' | null;
  portable_fidelity: 'LIVE_CAPTURE' | 'UNMAPPED_CURRENT_SCHEMA' | 'CANONICAL' | 'ACCEPTED_METADATA_ONLY' | null;
}

/** SQLite snapshot reader for SourceEvidence's portable-safe canonical facts. */
export class SqliteSourceEvidencePortableExportRepository implements SourceEvidencePortableExportReadPort {
  constructor(private readonly db: SqliteDatabase) {}

  assertWebRetentionCurrent(nowMs: number): void {
    if (
      this.db.get(
        `SELECT 1 FROM se_web_source_receipts AS receipt
         JOIN se_source_revisions AS revision ON revision.source_revision_id = receipt.source_revision_id
         JOIN se_content_objects AS content ON content.content_id = revision.content_id
         WHERE receipt.expires_at_ms <= ? AND content.payload IS NOT NULL
         UNION ALL
         SELECT 1 FROM se_portable_web_sources AS portable
         JOIN se_source_revisions AS revision ON revision.source_id = portable.source_id
         JOIN se_content_objects AS content ON content.content_id = revision.content_id
         WHERE portable.expires_at_ms <= ? AND content.payload IS NOT NULL
         LIMIT 1`,
        nowMs,
        nowMs,
      ) !== undefined
    )
      throw new SourceEvidenceReadInvalid('Expired Web content must be removed before portable export');
  }

  *originFacts(): Iterable<PortableSourceOriginFact> {
    this.assertWebRetentionCurrent(Date.now());
    for (const row of this.db.iterate<OriginFactRow>(`
      WITH revision_counts AS (
        SELECT source_id,
          COUNT(*) AS revision_count,
          SUM(CASE WHEN origin = 'LIVE' THEN 1 ELSE 0 END) AS live_revision_count,
          SUM(CASE WHEN origin = 'HISTORY_BACKFILL' THEN 1 ELSE 0 END) AS history_backfill_revision_count,
          SUM(CASE WHEN origin = 'PORTABLE_RESTORE' THEN 1 ELSE 0 END) AS portable_revision_count
        FROM se_source_revisions
        GROUP BY source_id
      ), evidence_counts AS (
        SELECT source.source_id,
          COUNT(evidence.evidence_id) AS evidence_count,
          SUM(CASE WHEN evidence.agent_registration_id = source.origin_agent_id THEN 1 ELSE 0 END)
            AS matching_origin_agent_evidence_count,
          SUM(CASE WHEN evidence.agent_registration_id IS NOT NULL THEN 1 ELSE 0 END) AS non_null_evidence_agent_count
        FROM se_sources AS source
        LEFT JOIN se_source_revisions AS revision ON revision.source_id = source.source_id
        LEFT JOIN se_evidence AS evidence ON evidence.source_revision_id = revision.source_revision_id
        GROUP BY source.source_id
      ), accepted_counts AS (
        SELECT turn.capture_source_id AS source_id,
          SUM(CASE WHEN turn.origin = 'LIVE' THEN 1 ELSE 0 END) AS accepted_live_turn_count,
          SUM(CASE WHEN turn.origin = 'HISTORY_BACKFILL' THEN 1 ELSE 0 END) AS accepted_history_turn_count,
          SUM(CASE WHEN source.source_kind <> 'AGENT_CONVERSATION'
            OR source.origin_agent_id IS NOT turn.agent_registration_id
            OR source.connector_installation_id IS NOT turn.connector_installation_id OR source.native_session_id IS NOT turn.native_session_id
            OR (turn.history_range_id IS NOT NULL AND (stream.history_stream_id IS NULL OR stream.user_id <> source.user_id
              OR stream.agent_registration_id <> turn.agent_registration_id OR stream.connector_installation_id <> turn.connector_installation_id
              OR stream.native_session_id <> turn.native_session_id)) THEN 1 ELSE 0 END) AS accepted_identity_mismatch_count
        FROM se_connector_turns AS turn JOIN se_sources AS source ON source.source_id = turn.capture_source_id
        LEFT JOIN se_conversation_history_ranges AS range ON range.history_range_id = turn.history_range_id
        LEFT JOIN se_conversation_history_streams AS stream USING (history_stream_id)
        GROUP BY turn.capture_source_id
      ), exact_history_counts AS (
        SELECT turn.capture_source_id AS source_id,
          COUNT(DISTINCT range.history_stream_id) AS exact_history_stream_count,
          MIN(range.history_stream_id COLLATE BINARY) AS first_history_stream_id
        FROM se_connector_turns AS turn
        JOIN se_conversation_history_ranges AS range ON range.history_range_id = turn.history_range_id
        WHERE turn.origin = 'HISTORY_BACKFILL'
        GROUP BY turn.capture_source_id
      ), history_counts AS (
        SELECT source.source_id, COUNT(*) AS matching_history_stream_count,
          MIN(stream.history_stream_id COLLATE BINARY) AS first_history_stream_id
        FROM se_sources AS source JOIN se_conversation_history_streams AS stream
          ON stream.user_id = source.user_id AND stream.agent_registration_id = source.origin_agent_id
          AND stream.connector_installation_id = source.connector_installation_id AND stream.native_session_id = source.native_session_id
        WHERE EXISTS (SELECT 1 FROM se_connector_turns AS turn WHERE turn.capture_source_id = source.source_id AND turn.origin = 'HISTORY_BACKFILL')
           OR EXISTS (SELECT 1 FROM se_source_revisions AS revision WHERE revision.source_id = source.source_id AND revision.origin = 'HISTORY_BACKFILL')
        GROUP BY source.source_id
      )
      SELECT source.*,
        COALESCE(revision_counts.revision_count, 0) AS revision_count,
        COALESCE(accepted_counts.accepted_live_turn_count, 0) AS accepted_live_turn_count,
        COALESCE(accepted_counts.accepted_history_turn_count, 0) AS accepted_history_turn_count,
        COALESCE(accepted_counts.accepted_identity_mismatch_count, 0) AS accepted_identity_mismatch_count,
        COALESCE(revision_counts.live_revision_count, 0) AS live_revision_count,
        COALESCE(revision_counts.history_backfill_revision_count, 0) AS history_backfill_revision_count,
        COALESCE(revision_counts.portable_revision_count, 0) AS portable_revision_count,
        COALESCE(evidence_counts.evidence_count, 0) AS evidence_count,
        COALESCE(evidence_counts.matching_origin_agent_evidence_count, 0) AS matching_origin_agent_evidence_count,
        COALESCE(evidence_counts.non_null_evidence_agent_count, 0) AS non_null_evidence_agent_count,
        COALESCE(exact_history_counts.exact_history_stream_count, 0) AS exact_history_stream_count,
        CASE WHEN COALESCE(revision_counts.revision_count, 0) = 0 AND exact_history_counts.exact_history_stream_count > 0
          THEN exact_history_counts.exact_history_stream_count
          ELSE COALESCE(history_counts.matching_history_stream_count, 0) END AS matching_history_stream_count,
        first_stream.surface_id AS matching_history_surface,
        first_stream.reader_version AS matching_history_reader_version,
        portable.origin_class AS portable_origin_class,
        portable.source_kind AS portable_source_kind,
        portable.agent_type AS portable_agent_type,
        portable.surface AS portable_surface,
        portable.reader_version AS portable_reader_version,
        portable.capture_origin AS portable_capture_origin,
        portable.fidelity AS portable_fidelity
      FROM se_sources AS source
      LEFT JOIN revision_counts ON revision_counts.source_id = source.source_id
      LEFT JOIN evidence_counts ON evidence_counts.source_id = source.source_id
      LEFT JOIN accepted_counts ON accepted_counts.source_id = source.source_id
      LEFT JOIN history_counts ON history_counts.source_id = source.source_id
      LEFT JOIN exact_history_counts ON exact_history_counts.source_id = source.source_id
      LEFT JOIN se_conversation_history_streams AS first_stream
        ON first_stream.history_stream_id = CASE
          WHEN COALESCE(revision_counts.revision_count, 0) = 0 AND exact_history_counts.exact_history_stream_count > 0
            THEN exact_history_counts.first_history_stream_id ELSE history_counts.first_history_stream_id END
      LEFT JOIN se_portable_origins AS portable
        ON portable.portable_origin_id = source.portable_origin_id
      ORDER BY source.source_id COLLATE BINARY
    `)) {
      const source = sourceFromRow(row);
      const portable = row.portable_origin_id !== null;
      if (
        source === null ||
        source.stableOriginKey.length === 0 ||
        source.stableOriginKey.length > 16 * 1024 ||
        !validNonnegative(row.revision_count) ||
        !validNonnegative(row.accepted_live_turn_count) ||
        !validNonnegative(row.accepted_history_turn_count) ||
        row.accepted_identity_mismatch_count !== 0 ||
        !validNonnegative(row.live_revision_count) ||
        !validNonnegative(row.history_backfill_revision_count) ||
        !validNonnegative(row.portable_revision_count) ||
        !validNonnegative(row.evidence_count) ||
        !validNonnegative(row.matching_origin_agent_evidence_count) ||
        !validNonnegative(row.non_null_evidence_agent_count) ||
        !validNonnegative(row.matching_history_stream_count) ||
        !validNonnegative(row.exact_history_stream_count) ||
        (row.revision_count === 0 && row.exact_history_stream_count > 1) ||
        (row.matching_history_surface !== null && !boundedText(row.matching_history_surface, 200)) ||
        (row.matching_history_reader_version !== null && !validPositive(row.matching_history_reader_version)) ||
        portable !== (row.portable_origin_class !== null) ||
        (portable && row.portable_revision_count !== row.revision_count) ||
        (!portable && row.portable_revision_count !== 0)
      )
        throw new SourceEvidenceStateCorrupt();
      yield {
        sourceId: source.sourceId,
        userId: source.userId,
        sourceKind: source.sourceKind,
        sourceGeneration: source.sourceGeneration,
        stableOriginKey: Buffer.from(source.stableOriginKey),
        originAgentRegistrationId: source.originAgentId,
        connectorInstallationId: source.connectorInstallationId,
        nativeSessionId: source.nativeSessionId,
        revisionCount: row.revision_count,
        acceptedLiveTurnCount: row.accepted_live_turn_count,
        acceptedHistoryTurnCount: row.accepted_history_turn_count,
        acceptedIdentityMismatchCount: row.accepted_identity_mismatch_count,
        liveRevisionCount: row.live_revision_count,
        historyBackfillRevisionCount: row.history_backfill_revision_count,
        evidenceCount: row.evidence_count,
        matchingOriginAgentEvidenceCount: row.matching_origin_agent_evidence_count,
        nonNullEvidenceAgentCount: row.non_null_evidence_agent_count,
        matchingHistoryStreamCount: row.matching_history_stream_count,
        matchingHistorySurface: row.matching_history_surface,
        matchingHistoryReaderVersion: row.matching_history_reader_version,
        portableOrigin:
          row.portable_origin_class === null
            ? null
            : {
                previousOriginAlias: row.portable_origin_id!,
                originClass: row.portable_origin_class as Exclude<typeof row.portable_origin_class, 'COGNITION_DERIVATION' | null>,
                sourceKind: row.portable_source_kind!,
                agentType: row.portable_agent_type,
                surface: row.portable_surface,
                readerVersion: row.portable_reader_version,
                captureOrigin: row.portable_capture_origin,
                fidelity: row.portable_fidelity!,
              },
      };
    }
  }

  *sources(): Iterable<PortableSourceRecord> {
    const webSources = new Map<string, PortableWebSourceProvenanceRecord>();
    for (const web of this.webSourceProvenance()) {
      if (webSources.has(web.sourceId)) throw new SourceEvidenceStateCorrupt();
      webSources.set(web.sourceId, web);
    }
    for (const row of this.db.iterate<SourceRow>(`
      SELECT source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
             connector_installation_id, native_session_id, source_generation, conversation_capture_generation, lifecycle_state, created_at_ms
      FROM se_sources ORDER BY json_array(source_id) COLLATE BINARY
    `)) {
      const source = sourceFromRow(row);
      if (source === null) throw new SourceEvidenceStateCorrupt();
      const web = source.sourceKind === 'WEB' ? webSources.get(source.sourceId) : undefined;
      const capabilityRows =
        source.sourceKind !== 'CAPABILITY_OUTPUT'
          ? []
          : this.db.all<{ method_version: string; method_digest: string; input_refs_json: string }>(
              `SELECT method_version, method_digest, input_refs_json FROM se_capability_output_receipts WHERE source_id = ?
               UNION ALL SELECT method_version, method_digest, input_refs_json FROM se_portable_capability_outputs WHERE source_id = ?`,
              source.sourceId,
              source.sourceId,
            );
      if (source.sourceKind === 'CAPABILITY_OUTPUT' && capabilityRows.length !== 1) throw new SourceEvidenceStateCorrupt();
      const capability = capabilityRows[0];

      if (source.sourceKind === 'WEB' && web === undefined) throw new SourceEvidenceStateCorrupt();
      yield {
        sourceId: source.sourceId,
        userId: source.userId,
        sourceKind: source.sourceKind,
        sourceGeneration: source.sourceGeneration,
        lifecycleState: source.lifecycleState,
        createdAtMs: source.createdAtMs,
        ...(capability === undefined
          ? {}
          : {
              capabilityProvenance: {
                methodVersion: capability.method_version,
                methodDigest: capability.method_digest,
                inputRefs: JSON.parse(capability.input_refs_json) as NonNullable<PortableSourceRecord['capabilityProvenance']>['inputRefs'],
              },
            }),
        ...(web === undefined
          ? {}
          : {
              webProvenance: {
                canonicalUrl: web.canonicalUrl,
                retrievedAtMs: web.retrievedAtMs,
                publishedAtMs: web.publishedAtMs,
                author: web.author,
                publisher: web.publisher,
                contentSha256: web.contentSha256,
                expiresAtMs: web.expiresAtMs,
                provenanceGroupKey: web.provenanceGroupKey,
              },
            }),
      };
    }
  }

  private *webSourceProvenance(): Iterable<PortableWebSourceProvenanceRecord> {
    for (const row of this.db.iterate<{
      source_id: string;
      receipt_source_id: string | null;
      portable_source_id: string | null;
      canonical_url: string | null;
      retrieved_at_ms: number | null;
      published_at_ms: number | null;
      author: string | null;
      publisher: string | null;
      content_sha256: string | null;
      expires_at_ms: number | null;
      provenance_group_key: string | null;
    }>(`
      SELECT source.source_id, receipt.source_id AS receipt_source_id, portable.source_id AS portable_source_id,
             COALESCE(receipt.canonical_url, portable.canonical_url) AS canonical_url,
             COALESCE(receipt.retrieved_at_ms, portable.retrieved_at_ms) AS retrieved_at_ms,
             COALESCE(receipt.published_at_ms, portable.published_at_ms) AS published_at_ms,
             COALESCE(receipt.author, portable.author) AS author,
             COALESCE(receipt.publisher, portable.publisher) AS publisher,
             COALESCE(receipt.content_sha256, portable.content_sha256) AS content_sha256,
             COALESCE(receipt.expires_at_ms, portable.expires_at_ms) AS expires_at_ms,
             COALESCE(receipt.provenance_group_key, portable.provenance_group_key) AS provenance_group_key
      FROM se_sources AS source
      LEFT JOIN se_web_source_receipts AS receipt ON receipt.source_id = source.source_id
      LEFT JOIN se_portable_web_sources AS portable ON portable.source_id = source.source_id
      WHERE source.source_kind = 'WEB' ORDER BY source.source_id COLLATE BINARY
    `)) {
      if (
        (row.receipt_source_id === null) === (row.portable_source_id === null) ||
        row.canonical_url === null ||
        row.retrieved_at_ms === null ||
        row.content_sha256 === null ||
        row.expires_at_ms === null ||
        row.provenance_group_key === null ||
        !validSha256(row.content_sha256) ||
        !validSha256(row.provenance_group_key) ||
        !validNonnegative(row.retrieved_at_ms) ||
        row.expires_at_ms <= row.retrieved_at_ms ||
        (row.published_at_ms !== null && !validNonnegative(row.published_at_ms))
      )
        throw new SourceEvidenceStateCorrupt();
      yield {
        sourceId: row.source_id,
        canonicalUrl: row.canonical_url,
        retrievedAtMs: row.retrieved_at_ms,
        publishedAtMs: row.published_at_ms,
        author: row.author,
        publisher: row.publisher,
        contentSha256: row.content_sha256,
        expiresAtMs: row.expires_at_ms,
        provenanceGroupKey: row.provenance_group_key,
      };
    }
  }

  *revisions(): Iterable<PortableSourceRevisionRecord> {
    for (const row of this.db.iterate<RevisionRow>(`
      SELECT source_revision_id, source_id, parent_source_revision_id, revision_seq,
             revision_kind, completeness, origin, content_id, cwd_hint, native_turn_id,
             permission_generation_observed, deletion_generation_observed,
             occurred_at_ms, captured_at_ms, committed_at_ms
      FROM se_source_revisions ORDER BY json_array(source_revision_id) COLLATE BINARY
    `)) {
      const revision = requireRevisionRow(row);
      yield {
        sourceRevisionId: revision.sourceRevisionId,
        sourceId: revision.sourceId,
        parentSourceRevisionId: revision.parentSourceRevisionId,
        revisionSeq: revision.revisionSeq,
        revisionKind: revision.revisionKind,
        completeness: revision.completeness,
        origin: revision.origin,
        contentId: revision.contentId,
        deletionGenerationObserved: revision.deletionGenerationObserved,
        occurredAtMs: revision.occurredAtMs,
        capturedAtMs: revision.capturedAtMs,
        committedAtMs: revision.committedAtMs,
      };
    }
  }

  *representations(): Iterable<PortableSourceRepresentationRecord> {
    for (const row of this.db.iterate<{
      representation_id: string;
      source_revision_id: string;
      parser_id: string;
      parser_version: number;
      input_byte_length: number;
      input_sha256: string;
      output_content_object_id: string;
      output_sha256: string;
      warnings_json: string;
      created_at_ms: number;
    }>(`
      SELECT representation_id, source_revision_id, parser_id, parser_version,
             input_byte_length, input_sha256, output_content_object_id, output_sha256,
             warnings_json, created_at_ms
      FROM se_source_representations ORDER BY json_array(representation_id) COLLATE BINARY
    `)) {
      if (
        !boundedText(row.representation_id, 512) ||
        !boundedText(row.source_revision_id, 512) ||
        !boundedText(row.parser_id, 512) ||
        !validPositive(row.parser_version) ||
        !validNonnegative(row.input_byte_length) ||
        !validSha256(row.input_sha256) ||
        !boundedText(row.output_content_object_id, 512) ||
        !validSha256(row.output_sha256) ||
        !boundedText(row.warnings_json) ||
        !validNonnegative(row.created_at_ms)
      )
        throw new SourceEvidenceStateCorrupt();
      yield {
        representationId: row.representation_id,
        sourceRevisionId: row.source_revision_id,
        parserId: row.parser_id,
        parserVersion: row.parser_version,
        inputByteLength: row.input_byte_length,
        inputSha256: row.input_sha256,
        outputContentId: row.output_content_object_id,
        outputSha256: row.output_sha256,
        warningsJsonUtf8: row.warnings_json,
        createdAtMs: row.created_at_ms,
      };
    }
  }

  *evidence(): Iterable<PortableEvidenceRecord> {
    for (const row of this.db.iterate<EvidenceRow & { source_id: string }>(`
      SELECT evidence.evidence_id, evidence.source_revision_id, revision.source_id,
             evidence.role, evidence.fragment_ordinal, evidence.agent_registration_id, evidence.created_at_ms
      FROM se_evidence AS evidence
      JOIN se_source_revisions AS revision ON revision.source_revision_id = evidence.source_revision_id
      ORDER BY json_array(evidence.evidence_id) COLLATE BINARY
    `)) {
      const evidence = evidenceFromRow(row);
      if (evidence === null || !boundedText(row.source_id, 512)) throw new SourceEvidenceStateCorrupt();
      yield {
        evidenceId: evidence.evidenceId,
        sourceRevisionId: evidence.sourceRevisionId,
        sourceId: row.source_id,
        role: evidence.role,
        fragmentOrdinal: evidence.fragmentOrdinal,
        createdAtMs: evidence.createdAtMs,
      };
    }
  }

  *evidenceSpans(): Iterable<PortableEvidenceSpanRecord> {
    for (const row of this.db.iterate<SpanRow>(`
      SELECT evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte,
             quote_sha256, line_start, line_end, created_at_ms
      FROM se_evidence_spans ORDER BY json_array(evidence_span_id) COLLATE BINARY
    `)) {
      if (
        !boundedText(row.evidence_span_id, 512) ||
        !boundedText(row.evidence_id, 512) ||
        !validNonnegative(row.start_utf8_byte) ||
        !validPositive(row.end_utf8_byte) ||
        row.end_utf8_byte <= row.start_utf8_byte ||
        !validSha256(row.quote_sha256) ||
        (row.line_start !== null && !validPositive(row.line_start)) ||
        (row.line_end !== null && !validPositive(row.line_end)) ||
        (row.line_start !== null && row.line_end !== null && row.line_end < row.line_start) ||
        !validNonnegative(row.created_at_ms)
      )
        throw new SourceEvidenceStateCorrupt();
      yield {
        evidenceSpanId: row.evidence_span_id,
        evidenceId: row.evidence_id,
        startUtf8Byte: row.start_utf8_byte,
        endUtf8Byte: row.end_utf8_byte,
        quoteSha256: row.quote_sha256,
        lineStart: row.line_start,
        lineEnd: row.line_end,
        createdAtMs: row.created_at_ms,
      };
    }
  }

  *contentMetadata(order: 'record' | 'key'): Iterable<PortableContentMetaRecord> {
    for (const row of this.db.iterate<{
      content_id: string;
      sha256: string;
      byte_length: number;
      created_at_ms: number;
      removed_at_ms: number | null;
      has_payload: number;
    }>(`
      SELECT content_id, sha256, byte_length, created_at_ms, removed_at_ms,
             CASE WHEN payload IS NULL THEN 0 ELSE 1 END AS has_payload
      FROM se_content_objects ORDER BY ${order === 'record' ? 'json_array(content_id)' : 'content_id'} COLLATE BINARY
    `)) {
      const hasPayload = row.has_payload === 1;
      if (
        !boundedText(row.content_id, 512) ||
        !validSha256(row.sha256) ||
        !validNonnegative(row.byte_length) ||
        !validNonnegative(row.created_at_ms) ||
        (row.removed_at_ms !== null && !validNonnegative(row.removed_at_ms)) ||
        (row.has_payload !== 0 && row.has_payload !== 1) ||
        hasPayload !== (row.removed_at_ms === null)
      )
        throw new SourceEvidenceStateCorrupt();
      yield {
        contentId: row.content_id,
        sha256: row.sha256,
        byteLength: row.byte_length,
        createdAtMs: row.created_at_ms,
        removedAtMs: row.removed_at_ms,
        hasPayload,
      };
    }
  }

  contentPayloadChunks(contentId: string, expectedByteLength: number): Iterable<Buffer> | null {
    if (!boundedText(contentId, 512) || !validNonnegative(expectedByteLength)) throw new SourceEvidenceStateCorrupt();
    const row = this.db.get<{
      content_id: string;
      byte_length: number;
      payload_length: number | null;
    }>(
      `
      SELECT content_id, byte_length, length(payload) AS payload_length
      FROM se_content_objects WHERE content_id = ? AND payload IS NOT NULL
    `,
      contentId,
    );
    if (row === undefined) return null;
    if (
      !boundedText(row.content_id, 512) ||
      row.content_id !== contentId ||
      !validNonnegative(row.byte_length) ||
      row.byte_length !== expectedByteLength ||
      row.payload_length === null ||
      !validNonnegative(row.payload_length) ||
      row.payload_length !== row.byte_length
    )
      throw new SourceEvidenceStateCorrupt();
    return this.contentChunks(contentId, expectedByteLength);
  }

  private *contentChunks(contentId: string, byteLength: number): Iterable<Buffer> {
    if (byteLength === 0) {
      yield Buffer.alloc(0);
      return;
    }
    let offset = 0;
    while (offset < byteLength) {
      const length = Math.min(CONTENT_CHUNK_BYTES, byteLength - offset);
      const row = this.db.get<{ chunk: Buffer }>(
        'SELECT substr(payload, ?, ?) AS chunk FROM se_content_objects WHERE content_id = ? AND payload IS NOT NULL',
        offset + 1,
        length,
        contentId,
      );
      if (row === undefined || !Buffer.isBuffer(row.chunk) || row.chunk.length !== length) throw new SourceEvidenceStateCorrupt();
      yield Buffer.from(row.chunk);
      offset += length;
    }
  }

  *folders(): Iterable<PortableSourceFolderRecord> {
    for (const row of this.db.iterate<SourceFolderRow>(`
      SELECT folder_id, parent_folder_id, display_name, folder_revision, created_at_ms, updated_at_ms
      FROM se_source_folders ORDER BY json_array(folder_id) COLLATE BINARY
    `)) {
      const folder = sourceFolderFromRow(row);
      if (folder === null) throw new SourceEvidenceStateCorrupt();
      yield {
        folderId: folder.folderId,
        parentFolderId: folder.parentFolderId,
        displayName: folder.displayName,
        folderRevision: folder.folderRevision,
        createdAtMs: folder.createdAtMs,
        updatedAtMs: folder.updatedAtMs,
      };
    }
  }

  *organizations(): Iterable<PortableSourceOrganizationRecord> {
    for (const row of this.db.iterate<SourceOrganizationRow>(`
      SELECT source_id, display_name, folder_id, observed_path_hint, organization_revision, updated_at_ms
      FROM se_source_organizations ORDER BY json_array(source_id) COLLATE BINARY
    `)) {
      const organization = sourceOrganizationFromRow(row);
      if (organization === null) throw new SourceEvidenceStateCorrupt();
      yield {
        sourceId: organization.sourceId,
        displayName: organization.displayName,
        folderId: organization.folderId,
        organizationRevision: organization.organizationRevision,
        updatedAtMs: organization.updatedAtMs,
      };
    }
  }
}
