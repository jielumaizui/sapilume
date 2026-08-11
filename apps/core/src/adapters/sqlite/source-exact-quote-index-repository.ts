import { randomUUID } from 'node:crypto';
import type {
  ExactQuoteCandidate,
  ExactQuoteIndexClaim,
  ExactQuoteIndexReadiness,
  SourceExactQuoteIndexRepository,
} from '../../modules/source-evidence/source-evidence-persistence-contract.js';
import { SourceEvidenceStateCorrupt } from '../../modules/source-evidence/source-evidence-values.js';
import type { SqliteDatabase } from './database.js';
import {
  EXACT_QUOTE_CANDIDATES_SQL,
  sqlitePlaceholders,
} from './source-evidence-sql.js';

interface WorkRow {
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
  receipt_id: string;
  content_bytes: number | null;
}

export const EXACT_QUOTE_SMALL_BATCH_CANDIDATE_SELECT = `SELECT work.receipt_id,
       CASE WHEN source.lifecycle_state = 'ACTIVE'
              AND content.payload IS NOT NULL
              AND NOT EXISTS (
                SELECT 1 FROM se_source_revisions AS newer
                WHERE newer.source_id = revision.source_id
                  AND newer.revision_seq > revision.revision_seq
              )
            THEN length(content.payload) ELSE NULL END AS content_bytes
  FROM se_exact_quote_index_work AS work
  LEFT JOIN se_evidence AS evidence
    ON evidence.evidence_id = work.evidence_id
   AND evidence.source_revision_id = work.source_revision_id
  LEFT JOIN se_source_revisions AS revision
    ON revision.source_revision_id = work.source_revision_id
  LEFT JOIN se_sources AS source ON source.source_id = revision.source_id
  LEFT JOIN se_content_objects AS content ON content.content_id = revision.content_id`;

export function exactQuotePendingSettleSql(receiptCount: number): string {
  if (!Number.isSafeInteger(receiptCount) || receiptCount < 1 || receiptCount > 127) {
    throw new SourceEvidenceStateCorrupt();
  }
  const receiptIds = sqlitePlaceholders(receiptCount);
  const contentBytes = Array.from({ length: receiptCount }, () => 'WHEN ? THEN ?').join(' ');
  // Both clauses are required: MATERIALIZED fixes the bounded receipt set,
  // while NOT INDEXED prevents SQLite from scanning the global due-status range
  // instead of applying those rowids directly.
  return `WITH selected(rowid) AS MATERIALIZED (
    SELECT rowid FROM se_exact_quote_index_work WHERE receipt_id IN (${receiptIds})
  )
  UPDATE se_exact_quote_index_work NOT INDEXED
  SET status = 'done', claim_token = NULL, lease_until_ms = NULL,
      next_utf8_byte_offset = CASE receipt_id ${contentBytes} END,
      next_chunk_ordinal = 1, last_error_code = NULL, completed_at_ms = ?
  WHERE rowid IN (SELECT rowid FROM selected)
    AND status = 'pending' AND due_at_ms <= ?`;
}

/** SourceEvidence-owned durable trigram index work and derived candidate reads. */
export class SqliteSourceExactQuoteIndexRepository implements SourceExactQuoteIndexRepository {
  constructor(private readonly db: SqliteDatabase) {}

  recordWork(input: {
    evidenceId: string;
    sourceRevisionId: string;
    createdAtMs: number;
  }): void {
    this.db.run(
      `INSERT INTO se_exact_quote_index_work (
         receipt_id, evidence_id, source_revision_id, status, due_at_ms, created_at_ms
       ) VALUES (?, ?, ?, 'pending', ?, ?)`,
      `source-exact-quote:${input.evidenceId}`,
      input.evidenceId,
      input.sourceRevisionId,
      input.createdAtMs,
      input.createdAtMs,
    );
  }

  readiness(): ExactQuoteIndexReadiness {
    if (this.db.get('SELECT 1 FROM se_exact_quote_index_work WHERE status = \'failed\' LIMIT 1')) {
      return 'FAILED';
    }
    return this.db.get(
      "SELECT 1 FROM se_exact_quote_index_work WHERE status IN ('pending', 'processing') LIMIT 1",
    ) ? 'UPDATING' : 'CURRENT';
  }

  claimDue(nowMs: number, limit: number, leaseMs: number): ExactQuoteIndexClaim[] {
    return this.db.transaction(() => {
      const due = this.db.all<{ receipt_id: string }>(
        `SELECT receipt_id FROM se_exact_quote_index_work
         WHERE status = 'pending' AND due_at_ms <= ?
         ORDER BY due_at_ms, receipt_id LIMIT ?`,
        nowMs,
        limit,
      );
      const claims: ExactQuoteIndexClaim[] = [];
      for (const { receipt_id: receiptId } of due) {
        const claimToken = randomUUID();
        const leaseUntilMs = nowMs + leaseMs;
        if (this.db.run(
          `UPDATE se_exact_quote_index_work
           SET status = 'processing', claim_token = ?, lease_until_ms = ?
           WHERE receipt_id = ? AND status = 'pending'`,
          claimToken,
          leaseUntilMs,
          receiptId,
        ).changes !== 1) continue;
        const claim = this.findClaimed(receiptId);
        if (claim === null) throw new SourceEvidenceStateCorrupt();
        claims.push(claim);
      }
      return claims;
    });
  }

  findClaimed(receiptId: string): ExactQuoteIndexClaim | null {
    const row = this.db.get<WorkRow>(
      `SELECT receipt_id, evidence_id, source_revision_id, claim_token, lease_until_ms,
              next_utf8_byte_offset, next_chunk_ordinal, attempt_count, status
       FROM se_exact_quote_index_work WHERE receipt_id = ?`,
      receiptId,
    );
    if (row === undefined || row.status !== 'processing') return null;
    if (row.claim_token === null || row.lease_until_ms === null) {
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

  renewClaim(receiptId: string, claimToken: string, leaseUntilMs: number): boolean {
    return this.db.run(
      `UPDATE se_exact_quote_index_work SET lease_until_ms = ?
       WHERE receipt_id = ? AND claim_token = ? AND status = 'processing'`,
      leaseUntilMs,
      receiptId,
      claimToken,
    ).changes === 1;
  }

  readContent(claim: ExactQuoteIndexClaim): Buffer | null {
    return this.db.get<{ content: Buffer }>(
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
    )?.content ?? null;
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
      !Number.isSafeInteger(input.receiptLimit) || input.receiptLimit < 1 ||
      !Number.isSafeInteger(input.payloadByteLimit) || input.payloadByteLimit < 1 ||
      !Number.isSafeInteger(input.contentByteLimit) || input.contentByteLimit < 1
    ) throw new SourceEvidenceStateCorrupt();
    return this.db.transaction(() => {
      const held = this.findClaimed(anchor.receiptId);
      if (held?.claimToken !== anchor.claimToken) throw new SourceEvidenceStateCorrupt();
      if (held.nextUtf8ByteOffset !== 0 || held.nextChunkOrdinal !== 0) return false;
      const anchorCandidate = this.db.get<SmallBatchCandidateRow>(
        `${EXACT_QUOTE_SMALL_BATCH_CANDIDATE_SELECT}
         WHERE work.receipt_id = ? AND work.status = 'processing' AND work.claim_token = ?`,
        anchor.receiptId,
        anchor.claimToken,
      );
      if (anchorCandidate === undefined) throw new SourceEvidenceStateCorrupt();
      const pendingCandidates = input.receiptLimit === 1 ? [] : this.db.all<SmallBatchCandidateRow>(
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
        if (
          candidate.content_bytes !== null &&
          payloadBytes + candidate.content_bytes > input.payloadByteLimit
        ) break;
        payloadBytes += candidate.content_bytes ?? 0;
        selected.push(candidate);
      }
      if (selected[0]?.receipt_id !== anchor.receiptId) throw new SourceEvidenceStateCorrupt();
      const indexedIds = selected
        .filter(({ content_bytes: bytes }) => bytes !== null)
        .map(({ receipt_id: id }) => id);
      const indexedReceiptIds = JSON.stringify(indexedIds);
      if (indexedReceiptIds !== '[]') {
        const documents = this.db.run(
          `WITH selected(receipt_id) AS (
             SELECT CAST(value AS TEXT) FROM json_each(?)
           )
           INSERT INTO se_exact_quote_documents (evidence_id, source_revision_id, chunk_ordinal)
           SELECT work.evidence_id, work.source_revision_id, 0
           FROM selected JOIN se_exact_quote_index_work AS work USING (receipt_id)`,
          indexedReceiptIds,
        );
        if (documents.changes !== indexedIds.length) {
          throw new SourceEvidenceStateCorrupt();
        }
        this.db.run(
          `WITH selected(receipt_id) AS (
             SELECT CAST(value AS TEXT) FROM json_each(?)
           )
           INSERT INTO se_exact_quote_index (rowid, content)
           SELECT document.document_id, CAST(content.payload AS TEXT)
           FROM selected
           JOIN se_exact_quote_index_work AS work USING (receipt_id)
           JOIN se_source_revisions AS revision USING (source_revision_id)
           JOIN se_content_objects AS content USING (content_id)
           JOIN se_exact_quote_documents AS document
             ON document.evidence_id = work.evidence_id AND document.chunk_ordinal = 0`,
          indexedReceiptIds,
        );
      }
      const [settledAnchor, ...settledPending] = selected.map((candidate) => ({
        receiptId: candidate.receipt_id,
        contentBytes: candidate.content_bytes ?? 0,
      }));
      if (settledAnchor === undefined || settledAnchor.receiptId !== anchor.receiptId) {
        throw new SourceEvidenceStateCorrupt();
      }
      const completedAnchor = this.db.run(
        `UPDATE se_exact_quote_index_work
         SET status = 'done', claim_token = NULL, lease_until_ms = NULL,
             next_utf8_byte_offset = ?, next_chunk_ordinal = 1,
             last_error_code = NULL, completed_at_ms = ?
         WHERE receipt_id = ? AND status = 'processing' AND claim_token = ?`,
        settledAnchor.contentBytes,
        input.nowMs,
        settledAnchor.receiptId,
        anchor.claimToken,
      ).changes;
      const completedPending = settledPending.length === 0 ? 0 : this.db.run(
        exactQuotePendingSettleSql(settledPending.length),
        ...settledPending.map((item) => item.receiptId),
        ...settledPending.flatMap((item) => [item.receiptId, item.contentBytes]),
        input.nowMs,
        input.nowMs,
      ).changes;
      if (completedAnchor !== 1 || completedPending !== settledPending.length) {
        throw new SourceEvidenceStateCorrupt();
      }
      return true;
    });
  }

  appendChunk(
    claim: ExactQuoteIndexClaim,
    chunk: string,
    nextUtf8ByteOffset: number,
    finalChunk: boolean,
  ): boolean {
    return this.db.transaction(() => {
      if (!this.isTargetReadable(claim)) return false;
      const document = this.db.run(
        `INSERT INTO se_exact_quote_documents (
           evidence_id, source_revision_id, chunk_ordinal
         ) VALUES (?, ?, ?)`,
        claim.evidenceId,
        claim.sourceRevisionId,
        claim.nextChunkOrdinal,
      );
      this.db.run(
        'INSERT INTO se_exact_quote_index (rowid, content) VALUES (?, ?)',
        document.lastInsertRowid,
        chunk,
      );
      const result = finalChunk
        ? this.db.run(
            `UPDATE se_exact_quote_index_work
             SET next_utf8_byte_offset = ?, next_chunk_ordinal = next_chunk_ordinal + 1,
                 status = 'done', claim_token = NULL, lease_until_ms = NULL,
                 last_error_code = NULL, completed_at_ms = ?
             WHERE receipt_id = ? AND claim_token = ? AND status = 'processing'
               AND next_utf8_byte_offset = ? AND next_chunk_ordinal = ?`,
            nextUtf8ByteOffset,
            Date.now(),
            claim.receiptId,
            claim.claimToken,
            claim.nextUtf8ByteOffset,
            claim.nextChunkOrdinal,
          )
        : this.db.run(
            `UPDATE se_exact_quote_index_work
             SET next_utf8_byte_offset = ?, next_chunk_ordinal = next_chunk_ordinal + 1
             WHERE receipt_id = ? AND claim_token = ? AND status = 'processing'
               AND next_utf8_byte_offset = ? AND next_chunk_ordinal = ?`,
            nextUtf8ByteOffset,
            claim.receiptId,
            claim.claimToken,
            claim.nextUtf8ByteOffset,
            claim.nextChunkOrdinal,
          );
      if (result.changes !== 1) throw new SourceEvidenceStateCorrupt();
      return true;
    });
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
      if (this.db.run(
        `UPDATE se_exact_quote_index_work
         SET status = 'done', claim_token = NULL, lease_until_ms = NULL,
             last_error_code = NULL, completed_at_ms = ?
         WHERE receipt_id = ? AND claim_token = ? AND status = 'processing'`,
        Date.now(),
        claim.receiptId,
        claim.claimToken,
      ).changes !== 1) throw new SourceEvidenceStateCorrupt();
    });
  }

  retryClaim(claim: ExactQuoteIndexClaim, errorCode: string, dueAtMs: number): void {
    if (this.db.run(
      `UPDATE se_exact_quote_index_work
       SET status = 'pending', claim_token = NULL, lease_until_ms = NULL,
           attempt_count = attempt_count + 1, due_at_ms = ?, last_error_code = ?
       WHERE receipt_id = ? AND claim_token = ? AND status = 'processing'`,
      dueAtMs,
      errorCode,
      claim.receiptId,
      claim.claimToken,
    ).changes !== 1) throw new SourceEvidenceStateCorrupt();
  }

  failClaim(claim: ExactQuoteIndexClaim, errorCode: string): void {
    if (this.db.run(
      `UPDATE se_exact_quote_index_work
       SET status = 'failed', claim_token = NULL, lease_until_ms = NULL,
           attempt_count = attempt_count + 1, last_error_code = ?
       WHERE receipt_id = ? AND claim_token = ? AND status = 'processing'`,
      errorCode,
      claim.receiptId,
      claim.claimToken,
    ).changes !== 1) throw new SourceEvidenceStateCorrupt();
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
      const failed = this.db.all<{ evidence_id: string }>(
        "SELECT evidence_id FROM se_exact_quote_index_work WHERE status = 'failed'",
      );
      for (const { evidence_id: evidenceId } of failed) this.deleteDocuments(evidenceId);
      if (failed.length > 0) {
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
    return this.db.all<{
      evidence_id: string;
      source_id: string;
      payload: Buffer;
    }>(
      EXACT_QUOTE_CANDIDATES_SQL,
      `"${quote.replaceAll('"', '""')}"`,
    ).map((row) => {
      if (
        typeof row.evidence_id !== 'string' || row.evidence_id.length === 0 ||
        typeof row.source_id !== 'string' || row.source_id.length === 0 ||
        !Buffer.isBuffer(row.payload)
      ) throw new SourceEvidenceStateCorrupt();
      return {
        evidenceId: row.evidence_id,
        sourceId: row.source_id,
        payload: row.payload,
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
    return this.db.get(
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
    ) !== undefined;
  }
}
