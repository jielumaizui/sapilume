import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  type CognitionLexicalCandidatePort,
  type CognitionLexicalCandidateQuery,
  type CognitionLexicalCandidateRef,
  CognitionLexicalIndexStale,
  type CognitionLexicalProjectionPort,
} from '../../modules/cognition/cognition-contract.js';
import type { DeletionRetryPolicy } from '../../modules/data-lifecycle/data-lifecycle.js';

import type { OwnerWorkClaim, OwnerWorkFailure, OwnerWorkParticipant } from '../durable-work/owner-work-contract.js';
import type { LexicalProjectionStatus, LexicalReceiptClaim, SqliteCognitionLexicalStore } from './cognition-lexical-store.js';

const OFFLINE_REBUILD_BATCH = 1_000;

/** executeClaim returned successfully but the receipt is still processing. */
export class CognitionLexicalWorkInvariantViolation extends Error {
  readonly code = 'OWNER_WORK_INVARIANT_VIOLATION';

  constructor(workId: string) {
    super(`claimed lexical projection work ${workId} returned without releasing its claim`);
    this.name = 'CognitionLexicalWorkInvariantViolation';
  }
}

export interface LexicalTerminalFailure {
  readonly receiptId: string;
  readonly errorCode: string;
  readonly attempts: number;
}

/**
 * The Support lexical projection worker (F1-06, plan §5.9): a MAINTENANCE
 * lane participant that asynchronously advances the rebuildable FTS index and
 * its watermark from the content-free receipts the canonical Cognition commit
 * wrote. A projection failure never rolls back canonical truth, but while the
 * watermark lags the relation candidate port fails closed and the terminal
 * failure surfaces in Needs Attention. The delete-barrier participant excludes
 * affected revisions immediately, and exclusion is re-checked at index time so
 * a rebuild never resurrects deleted content.
 */
export class CognitionLexicalIndex implements OwnerWorkParticipant, CognitionLexicalCandidatePort {
  readonly participantId = 'cognition-lexical-index';
  readonly lane = 'MAINTENANCE' as const;

  constructor(
    private readonly dependencies: {
      store: SqliteCognitionLexicalStore;
      /** Late-bound: the Cognition owner is built after this adapter. */
      projectionSource: () => Pick<CognitionLexicalProjectionPort, 'readLexicalProjection' | 'listCurrentRevisionRefs'>;
      retryPolicy: DeletionRetryPolicy;
      claimLeaseMs: number;
      onTerminalFailure?: ((failure: LexicalTerminalFailure) => void) | undefined;
    },
  ) {}

  // ---- CognitionLexicalCandidatePort (fail closed while the watermark lags) ----

  relationCandidates(query: CognitionLexicalCandidateQuery): readonly CognitionLexicalCandidateRef[] {
    const status = this.dependencies.store.projectionStatus();
    if (!status.isCurrent) {
      throw new CognitionLexicalIndexStale();
    }
    return this.dependencies.store.searchCandidates(query);
  }

  /** The projection lag facts for Diagnostics (read-only, never a truth). */
  projectionStatus(): LexicalProjectionStatus {
    return this.dependencies.store.projectionStatus();
  }

  /**
   * Boot-time self-healing: a terminally failed receipt blocks every
   * candidate read, so the index is rebuilt from the owner truth. Exclusion
   * is re-checked per receipt at index time.
   */
  rebuildIfFailed(nowMs: number): number {
    if (this.dependencies.store.projectionStatus().failedReceipts === 0) {
      return 0;
    }
    return this.dependencies.store.rebuild(this.dependencies.projectionSource().listCurrentRevisionRefs(), nowMs);
  }

  // ---- OwnerWorkParticipant (MAINTENANCE lane) ----

  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    return this.dependencies.store.claimDue(nowMs, limit, this.dependencies.claimLeaseMs).map((claimed) => ({
      ownerId: this.participantId,
      workId: claimed.receiptId,
      claimToken: claimed.claimToken,
      leaseUntilMs: claimed.leaseUntilMs,
      deadlineMs: claimed.leaseUntilMs,
    }));
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return this.dependencies.store.renewClaim(claim.workId, claim.claimToken, leaseUntilMs);
  }

  executeClaim(claim: OwnerWorkClaim, _signal: AbortSignal): Promise<void> {
    return this.applyClaims([claim], _signal);
  }

  /** Offline derived-state rebuild; live maintenance stays on the yielding single-claim runner path. */
  async drainRebuild(nowMs: number, signal: AbortSignal): Promise<number> {
    let drained = 0;
    while (!signal.aborted) {
      const claims = this.claimDue(nowMs, OFFLINE_REBUILD_BATCH);
      if (claims.length === 0) return drained;
      await this.applyClaims(claims, signal);
      signal.throwIfAborted();
      drained += claims.length;
      await yieldToEventLoop();
      signal.throwIfAborted();
    }
    throw signal.reason ?? new Error('LEXICAL_PROJECTION_ABORTED');
  }

  private applyClaims(claims: readonly OwnerWorkClaim[], signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason ?? new Error('LEXICAL_PROJECTION_ABORTED'));
    const projectionSource = this.dependencies.projectionSource();
    const completions = claims.map((claim) => {
      const receipt = this.heldReceipt(claim);
      const projection = receipt.ownerKind === 'COGNITION_REVISION' ? projectionSource.readLexicalProjection(receipt.ownerObjectId) : null;
      return {
        claim: receipt,
        entry:
          projection === null
            ? null
            : {
                statement: projection.statement,
                type: projection.type,
                cognitionId: projection.cognitionId,
              },
      };
    });
    this.dependencies.store.completeClaims(completions, Date.now());
    return Promise.resolve();
  }

  failClaim(claim: OwnerWorkClaim, failure: OwnerWorkFailure): void {
    const receipt = this.heldReceipt(claim);
    const attempts = receipt.attemptCount + 1;
    if (attempts >= this.dependencies.retryPolicy.maxAttempts) {
      this.dependencies.store.failClaimTerminal(receipt.receiptId, claim.claimToken, failure.errorCode);
      this.dependencies.onTerminalFailure?.({
        receiptId: receipt.receiptId,
        errorCode: failure.errorCode,
        attempts,
      });
      return;
    }
    this.dependencies.store.failClaimRetry(receipt.receiptId, claim.claimToken, {
      errorCode: failure.errorCode,
      nextRunAtMs: Date.now() + this.dependencies.retryPolicy.delayMs(attempts, claim.workId),
      attemptCount: attempts,
    });
  }

  /** Restart-only recovery: expired processing leases become pending again. */
  recoverExpiredClaims(nowMs: number): number {
    return this.dependencies.store.recoverExpiredClaims(nowMs, 'LEXICAL_PROJECTION_LEASE_EXPIRED');
  }

  /** The owner row behind one held claim; a lost or foreign token is an invariant failure. */
  private heldReceipt(claim: OwnerWorkClaim): LexicalReceiptClaim {
    const receipt = this.dependencies.store.claimedReceipt(claim.workId);
    if (receipt === null || receipt.claimToken !== claim.claimToken) {
      throw new CognitionLexicalWorkInvariantViolation(claim.workId);
    }
    return receipt;
  }
}
