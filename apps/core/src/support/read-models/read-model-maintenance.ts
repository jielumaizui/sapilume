import type { DeletionRetryPolicy } from '../../modules/data-lifecycle/data-lifecycle.js';
import type { OwnerWorkClaim, OwnerWorkFailure, OwnerWorkParticipant } from '../durable-work/owner-work-contract.js';
import type { NeedsAttention } from '../needs-attention.js';
import type { CognitionHiveReadModel } from './cognition-hive-read-model.js';
import type { CognitionMocReadModel } from './cognition-moc-read-model.js';
import type { CognitionWorkshopReadModel } from './cognition-workshop-read-model.js';
import type { GardenSummaryReadModel } from './garden-summary-read-model.js';
import type { ReadModelBatchClaim, ReadModelSpace } from './read-model-contract.js';
import { type ReadModelStore, ReadModelStoreCorrupt } from './read-model-store.js';
import type { SourceLibraryReadModel } from './source-library-read-model.js';

// Each projection has a different set-based apply cost. Production-shaped
// profiling balances bounded synchronous transactions against total catch-up
// time under FULL durability; one store and one claim state machine still own
// all spaces.
export type ReadModelReceiptBatchLimits = Readonly<Record<ReadModelSpace, number>>;

export const READ_MODEL_RECEIPT_BATCH_LIMITS = Object.freeze({
  sources: 128,
  workshop: 128,
  hive: 1_000,
  garden: 960,
} as const satisfies ReadModelReceiptBatchLimits);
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

/** The one MAINTENANCE owner for all rebuildable global reading surfaces. */
export class ReadModelMaintenance implements OwnerWorkParticipant {
  readonly participantId = 'read-models';
  readonly lane = 'MAINTENANCE' as const;

  constructor(
    private readonly dependencies: {
      store: ReadModelStore;
      sources: SourceLibraryReadModel;
      workshop: CognitionWorkshopReadModel;
      hive: CognitionHiveReadModel;
      moc: CognitionMocReadModel;
      garden: GardenSummaryReadModel;
      needsAttention: NeedsAttention;
      retryPolicy: DeletionRetryPolicy;
      claimLeaseMs: number;
      receiptBatchLimits?: ReadModelReceiptBatchLimits;
    },
  ) {}

  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    if (limit < 1) return [];
    const batch = this.dependencies.store.claimDue(
      nowMs,
      this.dependencies.receiptBatchLimits ?? READ_MODEL_RECEIPT_BATCH_LIMITS,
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
    const nowMs = claim.leaseUntilMs - this.dependencies.claimLeaseMs;
    this.dependencies.store.completeBatch(batch, nowMs, (receipts) => {
      const sourceIds: string[] = [];
      const operationIds: string[] = [];
      const qualityFindingVersions: string[] = [];
      const cognitionIds: string[] = [];
      const cognitionOperationIds: string[] = [];
      const relationIds: string[] = [];
      const mocTopicIds: string[] = [];
      const mocCollectionIds: string[] = [];
      let refreshDeliveryPolicy = false;
      for (const receipt of receipts) {
        if (receipt.space === 'sources' && receipt.ownerKind === 'SOURCE') sourceIds.push(receipt.ownerObjectId);
        else if (receipt.space === 'workshop' && receipt.ownerKind === 'OPERATION') operationIds.push(receipt.ownerObjectId);
        // Problem lists read canonical owner rows; settling the receipt advances the Workshop cache generation.
        else if (receipt.space === 'workshop' && ['PROBLEM_THREAD', 'CAPABILITY_EXECUTION'].includes(receipt.ownerKind)) continue;
        else if (receipt.space === 'workshop' && receipt.ownerKind === 'QUALITY_FINDING') qualityFindingVersions.push(receipt.ownerObjectId);
        else if (receipt.space === 'hive' && receipt.ownerKind === 'COGNITION') cognitionIds.push(receipt.ownerObjectId);
        else if (receipt.space === 'hive' && receipt.ownerKind === 'COGNITION_OPERATION') cognitionOperationIds.push(receipt.ownerObjectId);
        else if (receipt.space === 'hive' && receipt.ownerKind === 'RELATION') relationIds.push(receipt.ownerObjectId);
        else if (receipt.space === 'hive' && receipt.ownerKind === 'MOC_TOPIC') mocTopicIds.push(receipt.ownerObjectId);
        else if (receipt.space === 'hive' && receipt.ownerKind === 'MOC_COLLECTION') mocCollectionIds.push(receipt.ownerObjectId);
        else if (receipt.space === 'garden' && receipt.ownerKind === 'OPERATION') operationIds.push(receipt.ownerObjectId);
        else if (receipt.space === 'garden' && receipt.ownerKind === 'COGNITION') cognitionIds.push(receipt.ownerObjectId);
        else if (receipt.space === 'garden' && receipt.ownerKind === 'COGNITION_OPERATION') cognitionOperationIds.push(receipt.ownerObjectId);
        else if (receipt.space === 'garden' && receipt.ownerKind === 'DELIVERY_POLICY') refreshDeliveryPolicy = true;
        else throw new ReadModelStoreCorrupt();
      }
      const space = receipts[0]?.space;
      if (space === 'hive') {
        this.dependencies.hive.applyCognitionOperations(cognitionOperationIds, nowMs);
        this.dependencies.hive.applyCognitions(cognitionIds, nowMs);
        this.dependencies.hive.applyRelations(relationIds);
        this.dependencies.moc.applyTopics(mocTopicIds);
        this.dependencies.moc.applyCollections(mocCollectionIds);
        this.dependencies.moc.applyCognitionVisibility(cognitionIds);
      } else if (space === 'sources') {
        this.dependencies.sources.applySources(sourceIds, nowMs);
      } else if (space === 'workshop') {
        this.dependencies.workshop.applyOperations(operationIds, nowMs);
        this.dependencies.workshop.applyQualityFindingVersions(qualityFindingVersions);
        this.dependencies.needsAttention.applyQualityFindingVersions(qualityFindingVersions);
      } else if (space === 'garden') {
        this.dependencies.garden.applyOperations(operationIds, nowMs);
        this.dependencies.garden.applyCognitionOperations(cognitionOperationIds, nowMs);
        this.dependencies.garden.applyCognitions(cognitionIds, nowMs);
        if (refreshDeliveryPolicy) this.dependencies.garden.applyDeliveryPolicy(nowMs);
      } else {
        throw new ReadModelStoreCorrupt();
      }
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
    return this.dependencies.store.recoverExpiredClaims(nowMs, this.dependencies.retryPolicy.maxAttempts);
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
    if (claim.ownerId !== this.participantId || claim.workId !== `${WORK_ID_PREFIX}${claim.claimToken}`) {
      throw new ReadModelWorkInvariantViolation(claim.workId);
    }
  }
}

export { ReadModelStoreCorrupt };
