import { COGNITION_COMMAND_TEXT_MAX_CHARS } from '@sapilume/contracts/cognition-command-contract';
import type {
  OwnerWorkClaim,
  OwnerWorkFailure,
  OwnerWorkParticipant,
} from '../../support/durable-work/owner-work-contract.js';
import type {
  ExactQuoteIndexClaim,
  SourceExactQuoteIndexRepository,
} from './source-evidence-persistence-contract.js';
import type { DeletionRetryPolicy } from '../data-lifecycle/data-lifecycle.js';
import { SourceEvidenceStateCorrupt } from './source-evidence-values.js';

const CHUNK_BYTES = 64 * 1024;
const CHUNK_OVERLAP_BYTES = COGNITION_COMMAND_TEXT_MAX_CHARS * 4;
// better-sqlite3 and FTS writes are synchronous. Bound one transaction tightly
// enough that the maintenance lane can keep HTTP responsive while continuously
// draining a large backlog. Every receipt remains independently durable.
// Keep one synchronous FTS transaction small enough to yield predictably even
// when the host is CPU-contended. The same owner drains the remaining receipts
// in later quanta; no batch state or second writer is introduced.
const SMALL_BATCH_RECEIPTS = 128;
const SMALL_BATCH_PAYLOAD_BYTES = 192 * 1024;

interface SourceExactQuoteOwnerClaim extends OwnerWorkClaim {
  readonly exact: ExactQuoteIndexClaim;
}

function utf8Boundary(bytes: Buffer, offset: number): number {
  let boundary = Math.min(offset, bytes.length);
  while (boundary > 0 && boundary < bytes.length && (bytes[boundary]! & 0xc0) === 0x80) {
    boundary -= 1;
  }
  return boundary;
}

/** Durable, chunked SourceEvidence trigram indexing on the maintenance lane. */
export class SourceExactQuoteIndexWork implements OwnerWorkParticipant {
  readonly participantId = 'source-exact-quote-index';
  readonly lane = 'MAINTENANCE' as const;

  constructor(
    private readonly dependencies: {
      repository: SourceExactQuoteIndexRepository;
      retryPolicy: DeletionRetryPolicy;
      claimLeaseMs: number;
      onTerminalFailure?: ((failure: {
        readonly receiptId: string;
        readonly errorCode: string;
        readonly attempts: number;
      }) => void) | undefined;
    },
  ) {}

  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    return this.dependencies.repository.claimDue(
      nowMs,
      limit,
      this.dependencies.claimLeaseMs,
    ).map((claim): SourceExactQuoteOwnerClaim => ({
      ownerId: this.participantId,
      workId: claim.receiptId,
      claimToken: claim.claimToken,
      leaseUntilMs: claim.leaseUntilMs,
      deadlineMs: claim.leaseUntilMs,
      exact: claim,
    }));
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return this.dependencies.repository.renewClaim(
      claim.workId,
      claim.claimToken,
      leaseUntilMs,
    );
  }

  async executeClaim(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    let held = this.initialHeld(claim);
    if (this.dependencies.repository.indexSmallDueBatch({
      anchor: held,
      nowMs: Date.now(),
      receiptLimit: SMALL_BATCH_RECEIPTS,
      payloadByteLimit: SMALL_BATCH_PAYLOAD_BYTES,
      contentByteLimit: CHUNK_BYTES,
    })) return;
    const content = this.dependencies.repository.readContent(held);
    if (content === null) {
      this.dependencies.repository.completeClaim(held);
      return;
    }
    while (held.nextUtf8ByteOffset < content.length) {
      if (signal.aborted) throw new Error('EXACT_QUOTE_INDEX_ABORTED');
      const end = utf8Boundary(content, held.nextUtf8ByteOffset + CHUNK_BYTES);
      const start = utf8Boundary(content, Math.max(0, held.nextUtf8ByteOffset - CHUNK_OVERLAP_BYTES));
      const finalChunk = end === content.length;
      if (!this.dependencies.repository.appendChunk(
        held,
        content.subarray(start, end).toString('utf8'),
        end,
        finalChunk,
      )) {
        this.dependencies.repository.completeClaim(held);
        return;
      }
      if (finalChunk) return;
      held = {
        ...held,
        nextUtf8ByteOffset: end,
        nextChunkOrdinal: held.nextChunkOrdinal + 1,
      };
      if (end < content.length) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        held = this.held(claim);
      }
    }
    this.dependencies.repository.completeClaim(held);
  }

  failClaim(claim: OwnerWorkClaim, failure: OwnerWorkFailure): void {
    const held = this.initialHeld(claim);
    const attempts = held.attemptCount + 1;
    if (attempts >= this.dependencies.retryPolicy.maxAttempts) {
      this.dependencies.repository.failClaim(held, failure.errorCode);
      this.dependencies.onTerminalFailure?.({
        receiptId: held.receiptId,
        errorCode: failure.errorCode,
        attempts,
      });
      return;
    }
    this.dependencies.repository.retryClaim(
      held,
      failure.errorCode,
      Date.now() + this.dependencies.retryPolicy.delayMs(attempts, claim.workId),
    );
  }

  recoverExpiredClaims(nowMs: number): number {
    return this.dependencies.repository.recoverExpiredClaims(nowMs);
  }

  rebuildIfFailed(nowMs: number): number {
    return this.dependencies.repository.rebuildFailed(nowMs);
  }

  private held(claim: OwnerWorkClaim): ExactQuoteIndexClaim {
    const held = this.dependencies.repository.findClaimed(claim.workId);
    if (held === null || held.claimToken !== claim.claimToken) {
      throw new SourceEvidenceStateCorrupt();
    }
    return held;
  }

  private initialHeld(claim: OwnerWorkClaim): ExactQuoteIndexClaim {
    const exact = (claim as Partial<SourceExactQuoteOwnerClaim>).exact;
    if (
      exact === undefined || exact.receiptId !== claim.workId ||
      exact.claimToken !== claim.claimToken || exact.leaseUntilMs !== claim.leaseUntilMs
    ) throw new SourceEvidenceStateCorrupt();
    return exact;
  }
}
