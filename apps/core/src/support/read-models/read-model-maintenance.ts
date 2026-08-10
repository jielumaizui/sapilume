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
      workId: this.workId(claim.space, claim.receiptId),
      claimToken: claim.claimToken,
      leaseUntilMs: nowMs + this.dependencies.claimLeaseMs,
      deadlineMs: nowMs + this.dependencies.claimLeaseMs,
    }));
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    const identity = this.receiptIdentity(claim.workId);
    return this.dependencies.store.renewClaim(
      identity.space,
      identity.receiptId,
      claim.claimToken,
      leaseUntilMs,
    );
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
        return this.dependencies.sources.applySource(receipt.ownerObjectId, nowMs);
      }
      if (receipt.space === 'workshop') {
        return this.dependencies.workshop.applyOperation(receipt.ownerObjectId, nowMs);
      }
      return this.dependencies.hive.applyCognition(receipt.ownerObjectId, nowMs);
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

  private heldReceipt(claim: OwnerWorkClaim) {
    const identity = this.receiptIdentity(claim.workId);
    const receipt = this.dependencies.store.claimedReceipt(identity.space, identity.receiptId);
    if (receipt === null || receipt.claimToken !== claim.claimToken) {
      throw new ReadModelWorkInvariantViolation(claim.workId);
    }
    return receipt;
  }

  private workId(space: 'sources' | 'workshop' | 'hive', receiptId: string): string {
    return `${space}:${encodeURIComponent(receiptId)}`;
  }

  private receiptIdentity(workId: string): {
    readonly space: 'sources' | 'workshop' | 'hive';
    readonly receiptId: string;
  } {
    const separator = workId.indexOf(':');
    const space = workId.slice(0, separator);
    if (separator < 1 || (space !== 'sources' && space !== 'workshop' && space !== 'hive')) {
      throw new ReadModelWorkInvariantViolation(workId);
    }
    try {
      const receiptId = decodeURIComponent(workId.slice(separator + 1));
      if (receiptId.length === 0) throw new ReadModelWorkInvariantViolation(workId);
      return { space, receiptId };
    } catch (error) {
      if (error instanceof ReadModelWorkInvariantViolation) throw error;
      throw new ReadModelWorkInvariantViolation(workId);
    }
  }
}

export { ReadModelStoreCorrupt };
