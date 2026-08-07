import type { OwnerWorkClaim, OwnerWorkFailure, OwnerWorkParticipant } from '../durable-work/owner-work-contract.js';
import type { DeletionRetryPolicy } from '../../modules/data-lifecycle/data-lifecycle.js';
import { CognitionHiveReadModel } from './cognition-hive-read-model.js';
import { CognitionWorkshopReadModel } from './cognition-workshop-read-model.js';
import { ReadModelStore, ReadModelStoreCorrupt } from './read-model-store.js';
import { SourceLibraryReadModel } from './source-library-read-model.js';

export class ReadModelWorkInvariantViolation extends Error {
  readonly code = 'OWNER_WORK_INVARIANT_VIOLATION';
  constructor(workId: string) {
    super(`read-model work ${workId} is not held by this owner`);
    this.name = 'ReadModelWorkInvariantViolation';
  }
}

/** The one MAINTENANCE owner for all rebuildable three-space projections. */
export class ReadModelMaintenance implements OwnerWorkParticipant {
  readonly participantId = 'read-models';
  readonly lane = 'MAINTENANCE' as const;

  constructor(
    private readonly dependencies: {
      store: ReadModelStore;
      sources: SourceLibraryReadModel;
      workshop: CognitionWorkshopReadModel;
      hive: CognitionHiveReadModel;
      retryPolicy: DeletionRetryPolicy;
      claimLeaseMs: number;
    },
  ) {}

  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    return this.dependencies.store.claimDue(nowMs, limit, this.dependencies.claimLeaseMs).map((claim) => ({
      ownerId: this.participantId,
      workId: String(claim.receiptSeq),
      claimToken: claim.claimToken,
      leaseUntilMs: nowMs + this.dependencies.claimLeaseMs,
      deadlineMs: nowMs + this.dependencies.claimLeaseMs,
    }));
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return this.dependencies.store.renewClaim(this.receiptSeq(claim), claim.claimToken, leaseUntilMs);
  }

  executeClaim(claim: OwnerWorkClaim, _signal: AbortSignal): Promise<void> {
    this.applyClaim(claim);
    return Promise.resolve();
  }

  private applyClaim(claim: OwnerWorkClaim): void {
    const receipt = this.heldReceipt(claim);
    const nowMs = Date.now();
    this.dependencies.store.completeClaimWithProjection(receipt, nowMs, () => {
      if (receipt.space === 'sources') {
        return this.dependencies.sources.applySource(receipt.entityId, nowMs);
      }
      if (receipt.space === 'workshop') {
        return this.dependencies.workshop.applyOperation(receipt.entityId, nowMs);
      }
      return this.dependencies.hive.applyCognition(receipt.entityId, nowMs);
    });
  }

  failClaim(claim: OwnerWorkClaim, failure: OwnerWorkFailure): void {
    const receipt = this.heldReceipt(claim);
    const attempts = receipt.attemptCount + 1;
    if (attempts >= this.dependencies.retryPolicy.maxAttempts) {
      this.dependencies.store.failClaimTerminal(receipt, failure.errorCode);
      return;
    }
    this.dependencies.store.failClaimRetry(receipt, {
      errorCode: failure.errorCode,
      nextRunAtMs: Date.now() + this.dependencies.retryPolicy.delayMs(attempts, claim.workId),
      attemptCount: attempts,
    });
  }

  recoverExpiredClaims(nowMs: number): number {
    return this.dependencies.store.recoverExpiredClaims(nowMs);
  }

  /**
   * Bounded request-side catch-up. It only advances Support cache receipts;
   * canonical owner state remains unchanged and a large initial rebuild keeps
   * progressing through the normal MAINTENANCE lane after this budget ends.
   */
  synchronizeForRead(limit = 100): number {
    const claims = this.claimDue(Date.now(), limit);
    for (const claim of claims) {
      try {
        this.applyClaim(claim);
      } catch (error) {
        this.failClaim(claim, {
          errorCode:
            typeof error === 'object' && error !== null && 'code' in error &&
            typeof error.code === 'string'
              ? error.code
              : error instanceof Error
                ? error.name
                : 'READ_MODEL_APPLY_FAILED',
        });
      }
    }
    return claims.length;
  }

  private receiptSeq(claim: OwnerWorkClaim): number {
    const receiptSeq = Number(claim.workId);
    if (!Number.isSafeInteger(receiptSeq) || receiptSeq < 1) {
      throw new ReadModelWorkInvariantViolation(claim.workId);
    }
    return receiptSeq;
  }

  private heldReceipt(claim: OwnerWorkClaim) {
    const receipt = this.dependencies.store.claimedReceipt(this.receiptSeq(claim));
    if (receipt === null || receipt.claimToken !== claim.claimToken) {
      throw new ReadModelWorkInvariantViolation(claim.workId);
    }
    return receipt;
  }
}

export { ReadModelStoreCorrupt };
