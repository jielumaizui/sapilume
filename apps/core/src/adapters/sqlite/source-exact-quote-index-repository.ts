import { randomUUID } from 'node:crypto';
import type {
  ExactQuoteCandidate,
  ExactQuoteIndexClaim,
  ExactQuoteIndexReadiness,
  SourceExactQuoteIndexRepository,
} from '../../modules/source-evidence/source-evidence-persistence-contract.js';
import { SourceEvidenceStateCorrupt } from '../../modules/source-evidence/source-evidence-values.js';
import {
  BASELINE_EXACT_QUOTE_BATCH_CHUNKS,
  EXACT_QUOTE_CHUNK_BYTES,
  EXACT_QUOTE_CHUNK_OVERLAP_BYTES,
} from '../../modules/source-evidence/source-exact-quote-index-work.js';
import type { SqliteDatabase } from './database.js';
import { EXACT_QUOTE_CANDIDATES_SQL } from './source-evidence-sql.js';

export interface SqliteExactQuoteIndexWorkRow {
  receipt_id: string;
  evidence_id: string;
  source_revision_id: string;
  claim_token: string | null;
  lease_until_ms: number | null;
  next_utf8_byte_offset: number;
  next_chunk_ordinal: number;
  attempt_count: number;
  status: string;
}

interface SmallBatchCandidateRow {
  work_rowid: string;
  receipt_id: string;
  evidence_id: string;
  source_revision_id: string;
  content_bytes: number | null;
}

export const EXACT_QUOTE_SMALL_BATCH_CANDIDATE_SELECT = `SELECT work.receipt_id,
       CAST(work.rowid AS TEXT) AS work_rowid,
       work.evidence_id, work.source_revision_id, work.content_bytes
  FROM se_exact_quote_index_work AS work`;

export const EXACT_QUOTE_CLAIM_DUE_SQL = `UPDATE se_exact_quote_index_work
  SET status = 'processing', claim_token = ?, lease_until_ms = ?
  WHERE rowid IN (
    SELECT rowid FROM se_exact_quote_index_work INDEXED BY se_exact_quote_index_work_due
    WHERE status = 'pending' AND due_at_ms <= ?
    ORDER BY due_at_ms, receipt_id LIMIT ?
  )
  RETURNING receipt_id, evidence_id, source_revision_id, claim_token, lease_until_ms,
            next_utf8_byte_offset, next_chunk_ordinal, attempt_count, status`;

export const EXACT_QUOTE_SMALL_BATCH_SETTLE_SQL = `WITH selected_rows(rowid) AS MATERIALIZED (
    SELECT CAST(value AS INTEGER) FROM json_each(?)
  )
  UPDATE se_exact_quote_index_work AS work NOT INDEXED
  SET status = 'done', claim_token = NULL, lease_until_ms = NULL,
      next_utf8_byte_offset = COALESCE(content_bytes, 0),
      next_chunk_ordinal = 1, last_error_code = NULL, completed_at_ms = ?
  WHERE rowid IN (SELECT rowid FROM selected_rows)
    AND (
      (receipt_id = ? AND status = 'processing' AND claim_token = ?)
      OR (receipt_id <> ? AND status = 'pending' AND due_at_ms <= ?)
    )`;

/** SourceEvidence-owned durable trigram index work and derived candidate reads. */
export class SqliteSourceExactQuoteIndexRepository implements SourceExactQuoteIndexRepository {
  constructor(protected readonly db: SqliteDatabase) {}

  recordWork(input: { evidenceId: string; sourceRevisionId: string; createdAtMs: number }): void {
    const receipt = this.db.run(
      `INSERT INTO se_exact_quote_index_work (
         receipt_id, evidence_id, source_revision_id, status, due_at_ms, created_at_ms,
         content_bytes
       )
       SELECT ?, ?, ?, 'pending', ?, ?, length(content.payload)
       FROM se_source_revisions AS revision
       LEFT JOIN se_content_objects AS content ON content.content_id = revision.content_id
       WHERE revision.source_revision_id = ?`,
      `source-exact-quote:${input.evidenceId}`,
      input.evidenceId,
      input.sourceRevisionId,
      input.createdAtMs,
      input.createdAtMs,
      input.sourceRevisionId,
    );
    if (
      receipt.changes !== 1 ||
      this.db.run(
        `INSERT INTO se_exact_quote_documents (
         evidence_id, source_revision_id, chunk_ordinal
       ) VALUES (?, ?, 0)`,
        input.evidenceId,
        input.sourceRevisionId,
      ).changes !== 1
    )
      throw new SourceEvidenceStateCorrupt();
  }

  readiness(): ExactQuoteIndexReadiness {
    const row = this.db.get<{ state: ExactQuoteIndexReadiness }>(`SELECT CASE
      WHEN EXISTS (SELECT 1 FROM se_exact_quote_index_work WHERE status = 'failed') THEN 'FAILED'
      WHEN EXISTS (SELECT 1 FROM se_exact_quote_index_work WHERE status IN ('pending', 'processing')) THEN 'UPDATING'
      ELSE 'CURRENT' END AS state`);
    if (row === undefined) throw new SourceEvidenceStateCorrupt();
    return row.state;
  }

  claimDue(nowMs: number, limit: number, leaseMs: number): ExactQuoteIndexClaim[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(leaseMs) || leaseMs < 1) {
      throw new SourceEvidenceStateCorrupt();
    }
    const claimToken = randomUUID();
    const leaseUntilMs = nowMs + leaseMs;
    return this.db
      .all<SqliteExactQuoteIndexWorkRow>(EXACT_QUOTE_CLAIM_DUE_SQL, claimToken, leaseUntilMs, nowMs, limit)
      .map((row) => this.claimOf(row))
      .sort((left, right) => left.receiptId.localeCompare(right.receiptId));
  }

  findClaimed(receiptId: string): ExactQuoteIndexClaim | null {
    const row = this.db.get<SqliteExactQuoteIndexWorkRow>(
      `SELECT receipt_id, evidence_id, source_revision_id, claim_token, lease_until_ms,
              next_utf8_byte_offset, next_chunk_ordinal, attempt_count, status
       FROM se_exact_quote_index_work WHERE receipt_id = ?`,
      receiptId,
    );
    if (row === undefined || row.status !== 'processing') return null;
    if (row.claim_token === null || row.lease_until_ms === null) {
      throw new SourceEvidenceStateCorrupt();
    }
    return this.claimOf(row);
  }

  renewClaim(receiptId: string, claimToken: string, leaseUntilMs: number): boolean {
    return (
      this.db.run(
        `UPDATE se_exact_quote_index_work SET lease_until_ms = ?
       WHERE receipt_id = ? AND claim_token = ? AND status = 'processing'`,
        leaseUntilMs,
        receiptId,
        claimToken,
      ).changes === 1
    );
  }

  readContent(claim: ExactQuoteIndexClaim): Buffer | null {
    return (
      this.db.get<{ content: Buffer }>(
        `SELECT content.payload AS content
       FROM se_exact_quote_index_work AS work
       JOIN se_evidence AS evidence USING (evidence_id, source_revision_id)
       JOIN se_source_revisions AS revision USING (source_revision_id)
       JOIN se_sources AS source USING (source_id)
       JOIN se_content_objects AS content USING (content_id)
       WHERE work.receipt_id = ? AND work.claim_token = ? AND work.status = 'processing'
         AND source.lifecycle_state = 'ACTIVE' AND content.payload IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM se_source_revisions AS newer
           WHERE newer.source_id = revision.source_id
             AND newer.revision_seq > revision.revision_seq
         )`,
        claim.receiptId,
        claim.claimToken,
      )?.content ?? null
    );
  }

  indexSmallDueBatch(input: {
    anchor: ExactQuoteIndexClaim;
    nowMs: number;
    receiptLimit: number;
    payloadByteLimit: number;
    contentByteLimit: number;
  }): boolean {
    const { anchor } = input;
    if (
      !Number.isSafeInteger(input.receiptLimit) ||
      input.receiptLimit < 1 ||
      !Number.isSafeInteger(input.payloadByteLimit) ||
      input.payloadByteLimit < 1 ||
      !Number.isSafeInteger(input.contentByteLimit) ||
      input.contentByteLimit < 1
    )
      throw new SourceEvidenceStateCorrupt();
    return this.db.transaction(() => {
      if (anchor.nextUtf8ByteOffset !== 0 || anchor.nextChunkOrdinal !== 0) return false;
      const anchorCandidate = this.db.get<SmallBatchCandidateRow>(
        `${EXACT_QUOTE_SMALL_BATCH_CANDIDATE_SELECT}
         WHERE work.receipt_id = ? AND work.status = 'processing' AND work.claim_token = ?`,
        anchor.receiptId,
        anchor.claimToken,
      );
      if (anchorCandidate === undefined) throw new SourceEvidenceStateCorrupt();
      const pendingCandidates =
        input.receiptLimit === 1
          ? []
          : this.db.all<SmallBatchCandidateRow>(
              `${EXACT_QUOTE_SMALL_BATCH_CANDIDATE_SELECT}
         WHERE work.status = 'pending' AND work.due_at_ms <= ?
           AND work.next_utf8_byte_offset = 0 AND work.next_chunk_ordinal = 0
         ORDER BY work.due_at_ms, work.receipt_id LIMIT ?`,
              input.nowMs,
              input.receiptLimit - 1,
            );
      const candidates = [anchorCandidate, ...pendingCandidates];
      let payloadBytes = 0;
      const selected: SmallBatchCandidateRow[] = [];
      for (const candidate of candidates) {
        const isAnchor = candidate.receipt_id === anchor.receiptId;
        if (candidate.content_bytes !== null && candidate.content_bytes > input.contentByteLimit) {
          if (isAnchor) return false;
          continue;
        }
        if (candidate.content_bytes !== null && payloadBytes + candidate.content_bytes > input.payloadByteLimit) break;
        payloadBytes += candidate.content_bytes ?? 0;
        selected.push(candidate);
      }
      if (selected[0]?.receipt_id !== anchor.receiptId) throw new SourceEvidenceStateCorrupt();
      // Selection and publication share this transaction; keep the selected
      // identities instead of resolving each work receipt again during INSERT.
      const indexedRows = selected.filter(({ content_bytes: bytes }) => bytes !== null);
      const indexedIdentities = JSON.stringify(indexedRows.map((row) => [row.evidence_id, row.source_revision_id]));
      if (indexedRows.length > 0) {
        const indexed = this.db.run(
          `WITH selected(evidence_id, source_revision_id) AS (
             SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)
           )
           INSERT INTO se_exact_quote_index (rowid, content)
           SELECT document.document_id, CAST(content.payload AS TEXT)
           FROM selected
           JOIN se_evidence AS evidence
             ON evidence.evidence_id = selected.evidence_id
            AND evidence.source_revision_id = selected.source_revision_id
           JOIN se_source_revisions AS revision USING (source_revision_id)
           JOIN se_sources AS source USING (source_id)
           JOIN se_content_objects AS content USING (content_id)
           JOIN se_exact_quote_documents AS document
             ON document.evidence_id = selected.evidence_id AND document.chunk_ordinal = 0
           WHERE source.lifecycle_state = 'ACTIVE' AND content.payload IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM se_source_revisions AS newer
               WHERE newer.source_id = revision.source_id
                 AND newer.revision_seq > revision.revision_seq
             )`,
          indexedIdentities,
        ).changes;
        if (indexed > indexedRows.length) throw new SourceEvidenceStateCorrupt();
        if (indexed < indexedRows.length) {
          this.db.run(
            `WITH selected(evidence_id) AS (
               SELECT json_extract(value, '$[0]') FROM json_each(?)
             )
             DELETE FROM se_exact_quote_documents
             WHERE chunk_ordinal = 0
               AND evidence_id IN (
                 SELECT evidence_id FROM selected
               )
               AND NOT EXISTS (
                 SELECT 1 FROM se_exact_quote_index AS search
                 WHERE search.rowid = se_exact_quote_documents.document_id
               )`,
            indexedIdentities,
          );
        }
      }
      // Rowids are transaction-local and encoded as text to retain all 64 bits.
      // No row identity survives this synchronous selection/publication boundary.
      const settled = selected.map((candidate) => candidate.work_rowid);
      const settledAnchor = selected[0]?.receipt_id;
      if (settledAnchor !== anchor.receiptId) {
        throw new SourceEvidenceStateCorrupt();
      }
      const completed = this.db.run(
        EXACT_QUOTE_SMALL_BATCH_SETTLE_SQL,
        JSON.stringify(settled),
        input.nowMs,
        settledAnchor,
        anchor.claimToken,
        settledAnchor,
        input.nowMs,
      ).changes;
      if (completed !== settled.length) {
        throw new SourceEvidenceStateCorrupt();
      }
      return true;
    });
  }

  protected claimOf(row: SqliteExactQuoteIndexWorkRow): ExactQuoteIndexClaim {
    if (
      row.status !== 'processing' ||
      row.claim_token === null ||
      row.lease_until_ms === null ||
      !Number.isSafeInteger(row.next_utf8_byte_offset) ||
      row.next_utf8_byte_offset < 0
    ) {
      throw new SourceEvidenceStateCorrupt();
    }
    return {
      receiptId: row.receipt_id,
      evidenceId: row.evidence_id,
      sourceRevisionId: row.source_revision_id,
      claimToken: row.claim_token,
      leaseUntilMs: row.lease_until_ms,
      nextUtf8ByteOffset: row.next_utf8_byte_offset,
      nextChunkOrdinal: row.next_chunk_ordinal,
      attemptCount: row.attempt_count,
    };
  }

  appendChunks(claim: ExactQuoteIndexClaim, chunks: readonly string[], nextUtf8ByteOffset: number, finalChunk: boolean): boolean {
    return this.appendChunksTransaction(claim, chunks, () => {
      if (finalChunk) this.completeChunkProgress(claim, nextUtf8ByteOffset, chunks.length);
      else this.advanceHeldChunkProgress(claim, nextUtf8ByteOffset, chunks.length);
    });
  }

  protected appendChunksTransaction(claim: ExactQuoteIndexClaim, chunks: readonly string[], settle: () => void): boolean {
    if (
      chunks.length < 1 ||
      chunks.length > BASELINE_EXACT_QUOTE_BATCH_CHUNKS ||
      chunks.some((chunk) => chunk.length === 0 || Buffer.byteLength(chunk, 'utf8') > EXACT_QUOTE_CHUNK_BYTES + EXACT_QUOTE_CHUNK_OVERLAP_BYTES + 3)
    )
      throw new SourceEvidenceStateCorrupt();
    return this.db.transaction(() => {
      if (!this.isTargetReadable(claim)) return false;
      for (const [index, chunk] of chunks.entries()) {
        const ordinal = claim.nextChunkOrdinal + index;
        const documentId =
          ordinal === 0
            ? this.db.get<{ document_id: number }>(
                `SELECT document_id FROM se_exact_quote_documents
             WHERE evidence_id = ? AND source_revision_id = ? AND chunk_ordinal = 0`,
                claim.evidenceId,
                claim.sourceRevisionId,
              )?.document_id
            : Number(
                this.db.run(
                  `INSERT INTO se_exact_quote_documents (
               evidence_id, source_revision_id, chunk_ordinal
             ) VALUES (?, ?, ?)`,
                  claim.evidenceId,
                  claim.sourceRevisionId,
                  ordinal,
                ).lastInsertRowid,
              );
        if (documentId === undefined || !Number.isSafeInteger(documentId)) {
          throw new SourceEvidenceStateCorrupt();
        }
        this.db.run('INSERT INTO se_exact_quote_index (rowid, content) VALUES (?, ?)', documentId, chunk);
      }
      settle();
      return true;
    });
  }

  protected completeChunkProgress(claim: ExactQuoteIndexClaim, nextUtf8ByteOffset: number, chunks = 1): void {
    if (
      this.db.run(
        `UPDATE se_exact_quote_index_work
         SET next_utf8_byte_offset = ?, next_chunk_ordinal = next_chunk_ordinal + ?,
             status = 'done', claim_token = NULL, lease_until_ms = NULL,
             last_error_code = NULL, completed_at_ms = ?
         WHERE receipt_id = ? AND claim_token = ? AND status = 'processing'
           AND next_utf8_byte_offset = ? AND next_chunk_ordinal = ?`,
        nextUtf8ByteOffset,
        chunks,
        Date.now(),
        claim.receiptId,
        claim.claimToken,
        claim.nextUtf8ByteOffset,
        claim.nextChunkOrdinal,
      ).changes !== 1
    ) {
      throw new SourceEvidenceStateCorrupt();
    }
  }

  private advanceHeldChunkProgress(claim: ExactQuoteIndexClaim, nextUtf8ByteOffset: number, chunks: number): void {
    if (
      this.db.run(
        `UPDATE se_exact_quote_index_work
         SET next_utf8_byte_offset = ?, next_chunk_ordinal = next_chunk_ordinal + ?
         WHERE receipt_id = ? AND claim_token = ? AND status = 'processing'
           AND next_utf8_byte_offset = ? AND next_chunk_ordinal = ?`,
        nextUtf8ByteOffset,
        chunks,
        claim.receiptId,
        claim.claimToken,
        claim.nextUtf8ByteOffset,
        claim.nextChunkOrdinal,
      ).changes !== 1
    ) {
      throw new SourceEvidenceStateCorrupt();
    }
  }

  completeClaim(claim: ExactQuoteIndexClaim): void {
    this.db.transaction(() => {
      const row = this.db.get<{ status: string; claim_token: string | null }>(
        'SELECT status, claim_token FROM se_exact_quote_index_work WHERE receipt_id = ?',
        claim.receiptId,
      );
      if (row?.status === 'done') return;
      if (row?.status !== 'processing' || row.claim_token !== claim.claimToken) {
        throw new SourceEvidenceStateCorrupt();
      }
      if (!this.isTargetReadable(claim)) this.deleteDocuments(claim.evidenceId);
      if (
        this.db.run(
          `UPDATE se_exact_quote_index_work
         SET status = 'done', claim_token = NULL, lease_until_ms = NULL,
             last_error_code = NULL, completed_at_ms = ?
         WHERE receipt_id = ? AND claim_token = ? AND status = 'processing'`,
          Date.now(),
          claim.receiptId,
          claim.claimToken,
        ).changes !== 1
      )
        throw new SourceEvidenceStateCorrupt();
    });
  }

  retryClaim(claim: ExactQuoteIndexClaim, errorCode: string, dueAtMs: number): void {
    if (
      this.db.run(
        `UPDATE se_exact_quote_index_work
       SET status = 'pending', claim_token = NULL, lease_until_ms = NULL,
           attempt_count = attempt_count + 1, due_at_ms = ?, last_error_code = ?
       WHERE receipt_id = ? AND claim_token = ? AND status = 'processing'`,
        dueAtMs,
        errorCode,
        claim.receiptId,
        claim.claimToken,
      ).changes !== 1
    )
      throw new SourceEvidenceStateCorrupt();
  }

  failClaim(claim: ExactQuoteIndexClaim, errorCode: string): void {
    if (
      this.db.run(
        `UPDATE se_exact_quote_index_work
       SET status = 'failed', claim_token = NULL, lease_until_ms = NULL,
           attempt_count = attempt_count + 1, last_error_code = ?
       WHERE receipt_id = ? AND claim_token = ? AND status = 'processing'`,
        errorCode,
        claim.receiptId,
        claim.claimToken,
      ).changes !== 1
    )
      throw new SourceEvidenceStateCorrupt();
  }

  recoverExpiredClaims(nowMs: number): number {
    return this.db.run(
      `UPDATE se_exact_quote_index_work
       SET status = 'pending', claim_token = NULL, lease_until_ms = NULL,
           due_at_ms = ?, last_error_code = 'EXACT_QUOTE_INDEX_LEASE_EXPIRED'
       WHERE status = 'processing' AND lease_until_ms <= ?`,
      nowMs,
      nowMs,
    ).changes;
  }

  rebuildFailed(nowMs: number): number {
    return this.db.transaction(() => {
      const failed = this.db.all<{ evidence_id: string }>("SELECT evidence_id FROM se_exact_quote_index_work WHERE status = 'failed'");
      for (const { evidence_id: evidenceId } of failed) this.deleteDocuments(evidenceId);
      if (failed.length > 0) {
        const failedIds = JSON.stringify(failed.map(({ evidence_id: evidenceId }) => evidenceId));
        this.db.run(
          `INSERT INTO se_exact_quote_documents (
             evidence_id, source_revision_id, chunk_ordinal
           )
           SELECT work.evidence_id, work.source_revision_id, 0
           FROM json_each(?) AS selected
           JOIN se_exact_quote_index_work AS work
             ON work.evidence_id = CAST(selected.value AS TEXT)
           WHERE work.status = 'failed' AND work.content_bytes IS NOT NULL`,
          failedIds,
        );
        this.db.run(
          `UPDATE se_exact_quote_index_work
           SET status = 'pending', next_utf8_byte_offset = 0, next_chunk_ordinal = 0,
               attempt_count = 0, due_at_ms = ?, last_error_code = NULL
           WHERE status = 'failed'`,
          nowMs,
        );
      }
      return failed.length;
    });
  }

  findCandidates(quote: string): ExactQuoteCandidate[] {
    return this.db
      .all<{
        evidence_id: string;
        source_id: string;
        sha256: string;
        payload: Buffer;
      }>(EXACT_QUOTE_CANDIDATES_SQL, `"${quote.replaceAll('"', '""')}"`)
      .map((row) => {
        if (
          typeof row.evidence_id !== 'string' ||
          row.evidence_id.length === 0 ||
          typeof row.source_id !== 'string' ||
          row.source_id.length === 0 ||
          typeof row.sha256 !== 'string' ||
          row.sha256.length === 0 ||
          !Buffer.isBuffer(row.payload)
        )
          throw new SourceEvidenceStateCorrupt();
        return {
          evidenceId: row.evidence_id,
          sourceId: row.source_id,
          content: { sha256: row.sha256, payload: row.payload },
        };
      });
  }

  private deleteDocuments(evidenceId: string): void {
    this.db.run(
      `DELETE FROM se_exact_quote_index WHERE rowid IN (
         SELECT document_id FROM se_exact_quote_documents WHERE evidence_id = ?
       )`,
      evidenceId,
    );
    this.db.run('DELETE FROM se_exact_quote_documents WHERE evidence_id = ?', evidenceId);
  }

  private isTargetReadable(claim: ExactQuoteIndexClaim): boolean {
    return (
      this.db.get(
        `SELECT 1
       FROM se_exact_quote_index_work AS work
       JOIN se_evidence AS evidence USING (evidence_id, source_revision_id)
       JOIN se_source_revisions AS revision USING (source_revision_id)
       JOIN se_sources AS source USING (source_id)
       JOIN se_content_objects AS content USING (content_id)
       WHERE work.receipt_id = ? AND work.claim_token = ? AND work.status = 'processing'
         AND source.lifecycle_state = 'ACTIVE' AND content.payload IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM se_source_revisions AS newer
           WHERE newer.source_id = revision.source_id
             AND newer.revision_seq > revision.revision_seq
         )`,
        claim.receiptId,
        claim.claimToken,
      ) !== undefined
    );
  }
}
