import type { ExactQuoteIndexClaim } from '../../modules/source-evidence/source-evidence-persistence-contract.js';
import {
  EXACT_QUOTE_CHUNK_BYTES,
  EXACT_QUOTE_CHUNK_OVERLAP_BYTES,
  exactQuoteUtf8Boundary,
  indexExactQuoteSmallDueBatch,
  type SourceExactQuoteIndexExecution,
} from '../../modules/source-evidence/source-exact-quote-index-work.js';
import { SourceEvidenceStateCorrupt } from '../../modules/source-evidence/source-evidence-values.js';
import { type WindowsExactQuoteIndexClaim, WindowsSqliteSourceExactQuoteIndexRepository } from './windows-source-exact-quote-index-repository.js';

export const WINDOWS_EXACT_QUOTE_SMALL_BATCH_RECEIPTS = 448;
const UTF8_BOUNDARY_LOOKAROUND_BYTES = 3;

/** Windows execution bounds every large-document quantum to one SQLite slice and one FTS write. */
export class WindowsSourceExactQuoteIndexExecution implements SourceExactQuoteIndexExecution {
  constructor(private readonly repository: WindowsSqliteSourceExactQuoteIndexRepository) {}

  claimDue(nowMs: number, limit: number, leaseMs: number): readonly ExactQuoteIndexClaim[] {
    return this.repository.claimDueForWindows(nowMs, limit, leaseMs);
  }

  async executeClaim(claim: ExactQuoteIndexClaim, signal: AbortSignal): Promise<void> {
    const held = this.windowsClaim(claim);
    if (indexExactQuoteSmallDueBatch(this.repository, held, WINDOWS_EXACT_QUOTE_SMALL_BATCH_RECEIPTS)) return;
    if (held.contentBytes === null || held.nextUtf8ByteOffset >= held.contentBytes) {
      this.repository.completeClaim(held);
      return;
    }
    if (signal.aborted) throw new Error('EXACT_QUOTE_INDEX_ABORTED');

    const desiredStart = Math.max(0, held.nextUtf8ByteOffset - EXACT_QUOTE_CHUNK_OVERLAP_BYTES);
    const desiredEnd = Math.min(held.contentBytes, held.nextUtf8ByteOffset + EXACT_QUOTE_CHUNK_BYTES);
    const readStart = Math.max(0, desiredStart - UTF8_BOUNDARY_LOOKAROUND_BYTES);
    const slice = this.repository.readContentSlice(held, readStart, desiredEnd - readStart + UTF8_BOUNDARY_LOOKAROUND_BYTES);
    if (slice === null) {
      this.repository.completeClaim(held);
      return;
    }

    const start = exactQuoteUtf8Boundary(slice, desiredStart - readStart);
    const end = exactQuoteUtf8Boundary(slice, desiredEnd - readStart);
    const nextUtf8ByteOffset = readStart + end;
    if (nextUtf8ByteOffset <= held.nextUtf8ByteOffset) throw new SourceEvidenceStateCorrupt();
    const finalChunk = nextUtf8ByteOffset === held.contentBytes;
    if (!this.repository.appendChunkAndRelease(held, slice.subarray(start, end).toString('utf8'), nextUtf8ByteOffset, finalChunk)) {
      this.repository.completeClaim(held);
    }
  }

  private windowsClaim(claim: ExactQuoteIndexClaim): WindowsExactQuoteIndexClaim {
    const contentBytes = (claim as Partial<WindowsExactQuoteIndexClaim>).contentBytes;
    if (contentBytes === undefined) throw new SourceEvidenceStateCorrupt();
    return claim as WindowsExactQuoteIndexClaim;
  }
}
