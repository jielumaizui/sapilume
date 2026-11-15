import { COGNITION_COMMAND_TEXT_MAX_CHARS } from '@sapilume/contracts/cognition-command-contract';
import type { OwnerWorkClaim, OwnerWorkFailure, OwnerWorkParticipant } from '../../support/durable-work/owner-work-contract.js';
import type { ExactQuoteIndexClaim, SourceExactQuoteIndexRepository } from './source-evidence-persistence-contract.js';
import type { DeletionRetryPolicy } from '../data-lifecycle/data-lifecycle.js';
import { SourceEvidenceStateCorrupt } from './source-evidence-values.js';

export const EXACT_QUOTE_CHUNK_BYTES = 64 * 1024;
export const EXACT_QUOTE_CHUNK_OVERLAP_BYTES = COGNITION_COMMAND_TEXT_MAX_CHARS * 4;
export const EXACT_QUOTE_SMALL_BATCH_PAYLOAD_BYTES = 96 * 1024;
export const BASELINE_EXACT_QUOTE_SMALL_BATCH_RECEIPTS = 64;
export const BASELINE_EXACT_QUOTE_BATCH_CHUNKS = 4;

interface SourceExactQuoteOwnerClaim extends OwnerWorkClaim {
  readonly exact: ExactQuoteIndexClaim;
}

export function exactQuoteUtf8Boundary(bytes: Buffer, offset: number): number {
  let boundary = Math.min(offset, bytes.length);
  while (boundary > 0 && boundary < bytes.length && (bytes[boundary]! & 0xc0) === 0x80) {
    boundary -= 1;
  }
  return boundary;
}

export interface SourceExactQuoteIndexExecution {
  claimDue(nowMs: number, limit: number, leaseMs: number): readonly ExactQuoteIndexClaim[];
  executeClaim(claim: ExactQuoteIndexClaim, signal: AbortSignal): Promise<void>;
}

export function indexExactQuoteSmallDueBatch(repository: SourceExactQuoteIndexRepository, claim: ExactQuoteIndexClaim, receiptLimit: number): boolean {
  return repository.indexSmallDueBatch({
    anchor: claim,
    nowMs: Date.now(),
    receiptLimit,
    payloadByteLimit: EXACT_QUOTE_SMALL_BATCH_PAYLOAD_BYTES,
    contentByteLimit: EXACT_QUOTE_CHUNK_BYTES,
  });
}

/** Keeps one document claim and publishes at most four original chunks per transaction. */
export class BaselineSourceExactQuoteIndexExecution implements SourceExactQuoteIndexExecution {
  constructor(private readonly repository: SourceExactQuoteIndexRepository) {}

  claimDue(nowMs: number, limit: number, leaseMs: number): readonly ExactQuoteIndexClaim[] {
    return this.repository.claimDue(nowMs, limit, leaseMs);
  }

  async executeClaim(initial: ExactQuoteIndexClaim, signal: AbortSignal): Promise<void> {
    let held = initial;
    if (indexExactQuoteSmallDueBatch(this.repository, held, BASELINE_EXACT_QUOTE_SMALL_BATCH_RECEIPTS)) return;
    const content = this.repository.readContent(held);
    if (content === null) {
      this.repository.completeClaim(held);
      return;
    }
    while (held.nextUtf8ByteOffset < content.length) {
      if (signal.aborted) throw new Error('EXACT_QUOTE_INDEX_ABORTED');
      const chunks: string[] = [];
      let offset = held.nextUtf8ByteOffset;
      while (chunks.length < BASELINE_EXACT_QUOTE_BATCH_CHUNKS && offset < content.length) {
        const end = exactQuoteUtf8Boundary(content, offset + EXACT_QUOTE_CHUNK_BYTES);
        if (end <= offset) throw new SourceEvidenceStateCorrupt();
        const start = exactQuoteUtf8Boundary(content, Math.max(0, offset - EXACT_QUOTE_CHUNK_OVERLAP_BYTES));
        chunks.push(content.subarray(start, end).toString('utf8'));
        offset = end;
      }
      const finalChunk = offset === content.length;
      if (!this.repository.appendChunks(held, chunks, offset, finalChunk)) {
        this.repository.completeClaim(held);
        return;
      }
      if (finalChunk) return;
      await new Promise<void>((resolve) => setImmediate(resolve));
      held = this.held(initial);
    }
    this.repository.completeClaim(held);
  }

  private held(claim: ExactQuoteIndexClaim): ExactQuoteIndexClaim {
    const held = this.repository.findClaimed(claim.receiptId);
    if (held === null || held.claimToken !== claim.claimToken) throw new SourceEvidenceStateCorrupt();
    return held;
  }
}

/** Durable, chunked SourceEvidence trigram indexing on the maintenance lane. */
export class SourceExactQuoteIndexWork implements OwnerWorkParticipant {
  readonly participantId = 'source-exact-quote-index';
  readonly lane = 'MAINTENANCE' as const;

  constructor(
    private readonly dependencies: {
      repository: SourceExactQuoteIndexRepository;
      execution: SourceExactQuoteIndexExecution;
      retryPolicy: DeletionRetryPolicy;
      claimLeaseMs: number;
      onTerminalFailure?: ((failure: { readonly receiptId: string; readonly errorCode: string; readonly attempts: number }) => void) | undefined;
    },
  ) {}

  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    return this.dependencies.execution.claimDue(nowMs, limit, this.dependencies.claimLeaseMs).map(
      (claim): SourceExactQuoteOwnerClaim => ({
        ownerId: this.participantId,
        workId: claim.receiptId,
        claimToken: claim.claimToken,
        leaseUntilMs: claim.leaseUntilMs,
        deadlineMs: claim.leaseUntilMs,
        exact: claim,
      }),
    );
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return this.dependencies.repository.renewClaim(claim.workId, claim.claimToken, leaseUntilMs);
  }

  executeClaim(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    return this.dependencies.execution.executeClaim(this.initialHeld(claim), signal);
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
    this.dependencies.repository.retryClaim(held, failure.errorCode, Date.now() + this.dependencies.retryPolicy.delayMs(attempts, claim.workId));
  }

  recoverExpiredClaims(nowMs: number): number {
    return this.dependencies.repository.recoverExpiredClaims(nowMs);
  }

  rebuildIfFailed(nowMs: number): number {
    return this.dependencies.repository.rebuildFailed(nowMs);
  }

  private initialHeld(claim: OwnerWorkClaim): ExactQuoteIndexClaim {
    const exact = (claim as Partial<SourceExactQuoteOwnerClaim>).exact;
    if (exact === undefined || exact.receiptId !== claim.workId || exact.claimToken !== claim.claimToken || exact.leaseUntilMs !== claim.leaseUntilMs)
      throw new SourceEvidenceStateCorrupt();
    return exact;
  }
}
