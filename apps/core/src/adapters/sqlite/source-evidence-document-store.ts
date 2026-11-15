import { randomUUID } from 'node:crypto';
import type {
  ExternalSearchResultForWebCommit,
  SourceRepresentationRecord,
  WebSourceReadMetadata,
  WebSourceReceipt,
} from '../../modules/source-evidence/source-evidence-persistence-contract.js';
import { SourceEvidenceStateCorrupt } from '../../modules/source-evidence/source-evidence-values.js';
import type { SqliteDatabase, SqliteValue } from './database.js';
import { rawSha256 as withoutPrefix } from './source-evidence-sql.js';

export const WEB_SOURCE_EXPIRY_SQL = `SELECT source.source_id AS sourceId, source.source_generation AS sourceGeneration
  FROM (
    SELECT source_id, expires_at_ms FROM se_web_source_receipts WHERE expires_at_ms <= ?
    UNION ALL
    SELECT source_id, expires_at_ms FROM se_portable_web_sources WHERE expires_at_ms <= ?
  ) AS web
  CROSS JOIN se_sources AS source
  WHERE source.source_id = web.source_id AND source.lifecycle_state = 'ACTIVE'
  GROUP BY source.source_id
  ORDER BY MIN(web.expires_at_ms), source.source_id LIMIT ?`;

/** Document representation and Web receipt SQL within the SourceEvidence owner. */
export class SqliteSourceDocumentStore {
  constructor(private readonly db: SqliteDatabase) {}

  insertSourceRepresentation(input: {
    sourceRevisionId: string;
    parserId: string;
    parserVersion: number;
    inputByteLength: number;
    inputSha256: string;
    outputContentObjectId: string;
    outputSha256: string;
    warnings: readonly string[];
    createdAtMs: number;
  }): void {
    this.db.run(
      `INSERT INTO se_source_representations (
         representation_id, source_revision_id, parser_id, parser_version,
         input_byte_length, input_sha256, output_content_object_id, output_sha256,
         warnings_json, created_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      randomUUID(),
      input.sourceRevisionId,
      input.parserId,
      input.parserVersion,
      input.inputByteLength,
      withoutPrefix(input.inputSha256),
      input.outputContentObjectId,
      withoutPrefix(input.outputSha256),
      JSON.stringify(input.warnings),
      input.createdAtMs,
    );
  }

  findSourceRepresentation(sourceRevisionId: string): SourceRepresentationRecord | null {
    const row = this.db.get<{
      source_revision_id: string;
      parser_id: string;
      parser_version: number;
      input_byte_length: number;
      input_sha256: string;
      output_content_object_id: string;
      output_sha256: string;
      warnings_json: string;
      created_at_ms: number;
    }>(
      `SELECT source_revision_id, parser_id, parser_version, input_byte_length,
              input_sha256, output_content_object_id, output_sha256, warnings_json, created_at_ms
       FROM se_source_representations WHERE source_revision_id = ?`,
      sourceRevisionId,
    );
    if (row === undefined) return null;
    return {
      sourceRevisionId: row.source_revision_id,
      parserId: row.parser_id,
      parserVersion: row.parser_version,
      inputByteLength: row.input_byte_length,
      inputSha256: row.input_sha256,
      outputContentObjectId: row.output_content_object_id,
      outputSha256: row.output_sha256,
      warnings: JSON.parse(row.warnings_json) as string[],
      createdAtMs: row.created_at_ms,
    };
  }

  findExternalSearchResultForWebCommit(resultId: string): ExternalSearchResultForWebCommit | null {
    return (
      this.db.get<ExternalSearchResultForWebCommit>(
        `SELECT operation.operation_id AS operationId, operation.user_id AS userId,
                result.result_id AS resultId, result.canonical_url AS canonicalUrl,
                result.published_at_ms AS publishedAtMs,
                result.provenance_group_key AS provenanceGroupKey,
                result.fetch_state AS fetchState
         FROM se_external_search_results AS result
         JOIN se_external_search_operations AS operation USING (operation_id)
         WHERE result.result_id = ?`,
        resultId,
      ) ?? null
    );
  }

  findWebSourceReceiptByResultId(resultId: string): WebSourceReceipt | null {
    return this.webSourceReceipts('receipt.result_id = ?', [resultId])[0] ?? null;
  }

  findWebSourceReceiptBySourceId(sourceId: string, nowMs: number): WebSourceReceipt | null {
    return this.webSourceReceipts("receipt.source_id = ? AND source.lifecycle_state = 'ACTIVE' AND receipt.expires_at_ms > ?", [sourceId, nowMs])[0] ?? null;
  }

  findWebSourceReceiptsByOperation(operationId: string): readonly WebSourceReceipt[] {
    return this.webSourceReceipts("receipt.operation_id = ? AND source.lifecycle_state = 'ACTIVE' AND receipt.expires_at_ms > ?", [operationId, Date.now()]);
  }

  expiredWebSourceTargets(nowMs: number, limit: number): readonly { sourceId: string; sourceGeneration: number }[] {
    return this.db.all<{ sourceId: string; sourceGeneration: number }>(WEB_SOURCE_EXPIRY_SQL, nowMs, nowMs, limit);
  }

  findWebSourceReadMetadata(sourceId: string, nowMs: number, sourceRevisionId: string | null): WebSourceReadMetadata | null {
    return (
      this.db.get<WebSourceReadMetadata>(
        `SELECT 'LIVE_RECEIPT' AS provenance, revision.source_revision_id AS sourceRevisionId,
              revision.content_id AS contentId, revision.revision_seq AS revisionSeq, web.canonical_url AS canonicalUrl,
              web.content_sha256 AS contentSha256, web.retrieved_at_ms AS retrievedAtMs,
              web.published_at_ms AS publishedAtMs, web.author, web.publisher,
              web.licensing_class AS licensingClass, web.retention_class AS retentionClass,
              web.expires_at_ms AS expiresAtMs
       FROM se_sources AS source
       JOIN se_web_source_receipts AS web ON web.source_id = source.source_id
       JOIN se_source_revisions AS revision ON revision.source_revision_id = web.source_revision_id
       WHERE source.source_id = ? AND source.source_kind = 'WEB'
         AND source.portable_origin_id IS NULL AND source.lifecycle_state = 'ACTIVE'
         AND web.expires_at_ms > ? AND revision.content_id IS NOT NULL
         AND (? IS NULL OR revision.source_revision_id = ?)
       UNION ALL
       SELECT 'PORTABLE_UNTRUSTED', revision.source_revision_id, revision.content_id, revision.revision_seq,
              web.canonical_url, web.content_sha256, web.retrieved_at_ms,
              web.published_at_ms, web.author, web.publisher, NULL, 'EXCERPT', web.expires_at_ms
       FROM se_sources AS source
       JOIN se_portable_web_sources AS web ON web.source_id = source.source_id
       JOIN se_source_revisions AS revision ON revision.source_id = source.source_id
       WHERE source.source_id = ? AND source.source_kind = 'WEB'
         AND source.portable_origin_id IS NOT NULL AND source.lifecycle_state = 'ACTIVE'
         AND web.expires_at_ms > ? AND revision.content_id IS NOT NULL
         AND (? IS NULL OR revision.source_revision_id = ?)
       ORDER BY revisionSeq DESC LIMIT 1`,
        sourceId,
        nowMs,
        sourceRevisionId,
        sourceRevisionId,
        sourceId,
        nowMs,
        sourceRevisionId,
        sourceRevisionId,
      ) ?? null
    );
  }

  insertWebSourceReceipt(input: {
    operationId: string;
    resultId: string;
    sourceId: string;
    sourceRevisionId: string;
    evidenceSpanId: string;
    canonicalUrl: string;
    retrievedAtMs: number;
    publishedAtMs: number | null;
    author: string | null;
    publisher: string | null;
    contentSha256: string;
    licensingClass: 'DECLARED_CC0';
    expiresAtMs: number;
    provenanceGroupKey: string;
  }): WebSourceReceipt {
    this.db.run(
      `INSERT INTO se_web_source_receipts (
         receipt_id, operation_id, result_id, source_id, source_revision_id,
         evidence_span_id, representation_class, canonical_url, retrieved_at_ms,
         published_at_ms, author, publisher, content_sha256, licensing_class,
         retention_class, expires_at_ms, provenance_group_key
       ) VALUES (?, ?, ?, ?, ?, ?, 'READABLE_WEB_DOCUMENT_V1', ?, ?, ?, ?, ?, ?,
                 ?, 'EXCERPT', ?, ?)`,
      randomUUID(),
      input.operationId,
      input.resultId,
      input.sourceId,
      input.sourceRevisionId,
      input.evidenceSpanId,
      input.canonicalUrl,
      input.retrievedAtMs,
      input.publishedAtMs,
      input.author,
      input.publisher,
      withoutPrefix(input.contentSha256),
      input.licensingClass,
      input.expiresAtMs,
      input.provenanceGroupKey,
    );
    const receipt = this.findWebSourceReceiptByResultId(input.resultId);
    if (receipt === null) throw new SourceEvidenceStateCorrupt();
    return receipt;
  }

  private webSourceReceipts(where: string, values: readonly SqliteValue[]): WebSourceReceipt[] {
    return this.db.all<WebSourceReceipt>(
      `SELECT receipt.operation_id AS operationId, receipt.result_id AS resultId,
              receipt.source_id AS sourceId, receipt.source_revision_id AS sourceRevisionId,
              source.source_generation AS sourceGeneration,
              evidence.evidence_id AS evidenceId, receipt.evidence_span_id AS evidenceSpanId,
              receipt.canonical_url AS canonicalUrl, receipt.content_sha256 AS contentSha256,
              receipt.provenance_group_key AS provenanceGroupKey,
              receipt.retrieved_at_ms AS retrievedAtMs,
              receipt.published_at_ms AS publishedAtMs,
              receipt.author AS author, receipt.publisher AS publisher,
              receipt.licensing_class AS licensingClass,
              receipt.retention_class AS retentionClass,
              receipt.expires_at_ms AS expiresAtMs
       FROM se_web_source_receipts AS receipt
       JOIN se_sources AS source ON source.source_id = receipt.source_id
       JOIN se_evidence_spans AS span ON span.evidence_span_id = receipt.evidence_span_id
       JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
       WHERE ${where} ORDER BY receipt.receipt_id`,
      ...values,
    );
  }
}
