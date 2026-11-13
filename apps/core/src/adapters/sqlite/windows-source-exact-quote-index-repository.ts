import { randomUUID } from 'node:crypto';
import type { ExactQuoteIndexClaim } from '../../modules/source-evidence/source-evidence-persistence-contract.js';
import { SourceEvidenceStateCorrupt } from '../../modules/source-evidence/source-evidence-values.js';
import { EXACT_QUOTE_CLAIM_DUE_SQL, SqliteSourceExactQuoteIndexRepository, type SqliteExactQuoteIndexWorkRow } from './source-exact-quote-index-repository.js';

export interface WindowsExactQuoteIndexClaim extends ExactQuoteIndexClaim {
  readonly contentBytes: number | null;
}

interface WindowsExactQuoteIndexWorkRow extends SqliteExactQuoteIndexWorkRow {
  readonly content_bytes: number | null;
}

const WINDOWS_EXACT_QUOTE_CLAIM_DUE_SQL = `${EXACT_QUOTE_CLAIM_DUE_SQL}, content_bytes`;

/** Windows-owned persistence operations for bounded exact-quote chunk handoff. */
export class WindowsSqliteSourceExactQuoteIndexRepository extends SqliteSourceExactQuoteIndexRepository {
  claimDueForWindows(nowMs: number, limit: number, leaseMs: number): WindowsExactQuoteIndexClaim[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(leaseMs) || leaseMs < 1) {
      throw new SourceEvidenceStateCorrupt();
    }
    const claimToken = randomUUID();
    const leaseUntilMs = nowMs + leaseMs;
    return this.db
      .all<WindowsExactQuoteIndexWorkRow>(WINDOWS_EXACT_QUOTE_CLAIM_DUE_SQL, claimToken, leaseUntilMs, nowMs, limit)
      .map((row) => this.windowsClaimOf(row))
      .sort((left, right) => left.receiptId.localeCompare(right.receiptId));
  }

  readContentSlice(claim: WindowsExactQuoteIndexClaim, startUtf8Byte: number, byteLength: number): Buffer | null {
    if (!Number.isSafeInteger(startUtf8Byte) || startUtf8Byte < 0 || !Number.isSafeInteger(byteLength) || byteLength < 1) {
      throw new SourceEvidenceStateCorrupt();
    }
    return (
      this.db.get<{ content: Buffer }>(
        `SELECT substr(content.payload, ?, ?) AS content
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
        startUtf8Byte + 1,
        byteLength,
        claim.receiptId,
        claim.claimToken,
      )?.content ?? null
    );
  }

  appendChunkAndRelease(claim: WindowsExactQuoteIndexClaim, chunk: string, nextUtf8ByteOffset: number, finalChunk: boolean): boolean {
    return this.appendChunksTransaction(claim, [chunk], () => {
      if (finalChunk) this.completeChunkProgress(claim, nextUtf8ByteOffset);
      else this.releaseChunkProgress(claim, nextUtf8ByteOffset);
    });
  }

  private releaseChunkProgress(claim: WindowsExactQuoteIndexClaim, nextUtf8ByteOffset: number): void {
    if (
      this.db.run(
        `UPDATE se_exact_quote_index_work
         SET next_utf8_byte_offset = ?, next_chunk_ordinal = next_chunk_ordinal + 1,
             status = 'pending', claim_token = NULL, lease_until_ms = NULL, due_at_ms = ?
         WHERE receipt_id = ? AND claim_token = ? AND status = 'processing'
           AND next_utf8_byte_offset = ? AND next_chunk_ordinal = ?`,
        nextUtf8ByteOffset,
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

  private windowsClaimOf(row: WindowsExactQuoteIndexWorkRow): WindowsExactQuoteIndexClaim {
    const claim = this.claimOf(row);
    if (
      (row.content_bytes !== null && (!Number.isSafeInteger(row.content_bytes) || row.content_bytes < 0)) ||
      (row.content_bytes !== null && claim.nextUtf8ByteOffset > row.content_bytes)
    ) {
      throw new SourceEvidenceStateCorrupt();
    }
    return { ...claim, contentBytes: row.content_bytes };
  }
}
