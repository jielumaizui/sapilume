import type { OwnerWorkClaim, OwnerWorkFailure, OwnerWorkParticipant } from '../durable-work/owner-work-contract.js';
import type { DeletionRetryPolicy } from '../../modules/data-lifecycle/data-lifecycle.js';
import type { ReadModelBatchClaim } from './read-model-contract.js';
import { CognitionHiveReadModel } from './cognition-hive-read-model.js';
import { CognitionWorkshopReadModel } from './cognition-workshop-read-model.js';
import { ReadModelStore, ReadModelStoreCorrupt } from './read-model-store.js';
import { SourceLibraryReadModel } from './source-library-read-model.js';

// Each projection has a different set-based apply cost. Production-shaped
// profiling keeps every synchronous transaction below 50 ms while minimizing
// total catch-up time; one store and one claim state machine still own all.
export const READ_MODEL_RECEIPT_BATCH_LIMITS = {
  sources: 256,
  workshop: 256,
  hive: 960,
} as const;
const WORK_ID_PREFIX = 'read-model-batch:';

interface ReadModelOwnerWorkClaim extends OwnerWorkClaim {
  readonly batch: ReadModelBatchClaim;
}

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
    if (limit < 1) return [];
    const batch = this.dependencies.store.claimDue(
      nowMs,
      READ_MODEL_RECEIPT_BATCH_LIMITS,
      this.dependencies.claimLeaseMs,
    );
    if (batch === null) return [];
    const claim: ReadModelOwnerWorkClaim = {
      ownerId: this.participantId,
      workId: `${WORK_ID_PREFIX}${batch.claimToken}`,
      claimToken: batch.claimToken,
      leaseUntilMs: nowMs + this.dependencies.claimLeaseMs,
      deadlineMs: nowMs + this.dependencies.claimLeaseMs,
      batch,
    };
    return [claim];
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    this.validateIdentity(claim);
    return this.dependencies.store.renewBatch(claim.claimToken, leaseUntilMs);
  }

  executeClaim(claim: OwnerWorkClaim, _signal: AbortSignal): Promise<void> {
    const batch = this.heldBatch(claim);
    const nowMs = Date.now();
    this.dependencies.store.completeBatch(batch, nowMs, (receipts) => {
      const sourceIds: string[] = [];
      const operationIds: string[] = [];
      const cognitionIds: string[] = [];
      const relationIds: string[] = [];
      for (const receipt of receipts) {
        if (receipt.space === 'sources' && receipt.ownerKind === 'SOURCE') sourceIds.push(receipt.ownerObjectId);
        else if (receipt.space === 'workshop' && receipt.ownerKind === 'OPERATION') operationIds.push(receipt.ownerObjectId);
        else if (receipt.space === 'hive' && receipt.ownerKind === 'COGNITION') cognitionIds.push(receipt.ownerObjectId);
        else if (receipt.space === 'hive' && receipt.ownerKind === 'RELATION') relationIds.push(receipt.ownerObjectId);
        else throw new ReadModelStoreCorrupt();
      }
      this.dependencies.hive.applyCognitions(cognitionIds, nowMs);
      this.dependencies.hive.applyRelations(relationIds);
      this.dependencies.sources.applySources(sourceIds, nowMs);
      this.dependencies.workshop.applyOperations(operationIds, nowMs);
    });
    return Promise.resolve();
  }

  failClaim(claim: OwnerWorkClaim, failure: OwnerWorkFailure): void {
    const batch = this.heldBatch(claim);
    const attempts = Math.max(...batch.receipts.map((receipt) => receipt.attemptCount)) + 1;
    if (attempts >= this.dependencies.retryPolicy.maxAttempts) {
      this.dependencies.store.failBatchTerminal(batch, failure.errorCode);
      return;
    }
    this.dependencies.store.failBatchRetry(batch, {
      errorCode: failure.errorCode,
      nextRunAtMs: Date.now() + this.dependencies.retryPolicy.delayMs(attempts, claim.workId),
    });
  }

  recoverExpiredClaims(nowMs: number): number {
    return this.dependencies.store.recoverExpiredClaims(
      nowMs,
      this.dependencies.retryPolicy.maxAttempts,
    );
  }

  private heldBatch(claim: OwnerWorkClaim) {
    this.validateIdentity(claim);
    const batch = (claim as Partial<ReadModelOwnerWorkClaim>).batch;
    if (batch === undefined || batch.claimToken !== claim.claimToken || batch.receipts.length === 0) {
      throw new ReadModelWorkInvariantViolation(claim.workId);
    }
    return batch;
  }

  private validateIdentity(claim: OwnerWorkClaim): void {
    if (claim.workId !== `${WORK_ID_PREFIX}${claim.claimToken}`) {
      throw new ReadModelWorkInvariantViolation(claim.workId);
    }
  }
}

export { ReadModelStoreCorrupt };
