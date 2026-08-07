import type {
  OwnerWorkClaim,
  OwnerWorkFailure,
  OwnerWorkParticipant,
} from '../durable-work/owner-work-contract.js';
import {
  CognitionLexicalIndexStale,
  type CognitionLexicalProjectionPort,
  type CognitionRelationCandidate,
  type CognitionRelationCandidatePort,
  type CognitionRelationCandidateQuery,
} from '../../modules/cognition/cognition-contract.js';
import {
  ContextLexicalCandidateStale,
  type ContextLexicalCandidatePort,
} from '../../modules/context/context-contract.js';
import type {
  DeletionRetryPolicy,
  LifecycleOperation,
  LifecycleParticipant,
  ParticipantResult,
} from '../../modules/data-lifecycle/data-lifecycle.js';
import {
  SqliteCognitionLexicalStore,
  type LexicalProjectionStatus,
  type LexicalReceiptClaim,
} from './cognition-lexical-store.js';

/** executeClaim returned successfully but the receipt is still processing. */
export class CognitionLexicalWorkInvariantViolation extends Error {
  readonly code = 'OWNER_WORK_INVARIANT_VIOLATION';

  constructor(workId: string) {
    super(`claimed lexical projection work ${workId} returned without releasing its claim`);
    this.name = 'CognitionLexicalWorkInvariantViolation';
  }
}

export interface LexicalTerminalFailure {
  readonly receiptSeq: number;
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
export class CognitionLexicalIndex
  implements OwnerWorkParticipant, LifecycleParticipant, CognitionRelationCandidatePort, ContextLexicalCandidatePort
{
  readonly participantId = 'cognition-lexical-index';
  readonly lane = 'MAINTENANCE' as const;

  constructor(
    private readonly dependencies: {
      store: SqliteCognitionLexicalStore;
      /** Late-bound: the Cognition owner is built after this adapter. */
      projectionSource: () => CognitionLexicalProjectionPort;
      retryPolicy: DeletionRetryPolicy;
      claimLeaseMs: number;
      onTerminalFailure?: ((failure: LexicalTerminalFailure) => void) | undefined;
    },
  ) {}

  // ---- CognitionRelationCandidatePort (fail closed while the watermark lags) ----

  relationCandidates(
    query: CognitionRelationCandidateQuery,
  ): readonly CognitionRelationCandidate[] {
    const status = this.dependencies.store.projectionStatus();
    if (status.pendingReceipts > 0 || status.failedReceipts > 0) {
      throw new CognitionLexicalIndexStale();
    }
    return this.dependencies.store.searchCandidates(query);
  }

  contextCandidates(input: {
    readonly terms: readonly string[];
    readonly projectId: string;
    readonly agentRegistrationId: string;
    readonly limit: number;
  }): readonly CognitionRelationCandidate[] {
    const status = this.dependencies.store.projectionStatus();
    if (status.pendingReceipts > 0 || status.failedReceipts > 0) {
      throw new ContextLexicalCandidateStale();
    }
    return this.dependencies.store.searchContextCandidates(input);
  }

  appliedWatermark(): string {
    return String(this.dependencies.store.projectionStatus().appliedReceiptSeq);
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
    return this.dependencies.store.rebuild(
      this.dependencies.projectionSource().listCurrentRevisionRefs(),
      nowMs,
    );
  }

  // ---- OwnerWorkParticipant (MAINTENANCE lane) ----

  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    return this.dependencies.store
      .claimDue(nowMs, limit, this.dependencies.claimLeaseMs)
      .map((claimed) => ({
        ownerId: this.participantId,
        workId: String(claimed.receiptSeq),
        claimToken: claimed.claimToken,
        leaseUntilMs: claimed.leaseUntilMs,
        deadlineMs: claimed.leaseUntilMs,
      }));
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return this.dependencies.store.renewClaim(
      this.receiptSeqOf(claim),
      claim.claimToken,
      leaseUntilMs,
    );
  }

  executeClaim(claim: OwnerWorkClaim, _signal: AbortSignal): Promise<void> {
    const receipt = this.heldReceipt(claim);
    const projection = this.dependencies.projectionSource().readLexicalProjection(receipt.revisionId);
    this.dependencies.store.completeClaim(
      receipt,
      projection === null
        ? null
        : {
            statement: projection.statement,
            type: projection.type,
            effectiveScope: projection.effectiveScope,
            scopeProjectId: projection.scopeProjectId,
            scopeAgentRegistrationId: projection.scopeAgentRegistrationId,
          },
      Date.now(),
    );
    return Promise.resolve();
  }

  failClaim(claim: OwnerWorkClaim, failure: OwnerWorkFailure): void {
    const receipt = this.heldReceipt(claim);
    const attempts = receipt.attemptCount + 1;
    if (attempts >= this.dependencies.retryPolicy.maxAttempts) {
      this.dependencies.store.failClaimTerminal(receipt.receiptSeq, claim.claimToken, failure.errorCode);
      this.dependencies.onTerminalFailure?.({
        receiptSeq: receipt.receiptSeq,
        errorCode: failure.errorCode,
        attempts,
      });
      return;
    }
    this.dependencies.store.failClaimRetry(receipt.receiptSeq, claim.claimToken, {
      errorCode: failure.errorCode,
      nextRunAtMs: Date.now() + this.dependencies.retryPolicy.delayMs(attempts, claim.workId),
      attemptCount: attempts,
    });
  }

  /** Restart-only recovery: expired processing leases become pending again. */
  recoverExpiredClaims(nowMs: number): number {
    return this.dependencies.store.recoverExpiredClaims(nowMs, 'LEXICAL_PROJECTION_LEASE_EXPIRED');
  }

  // ---- LifecycleParticipant (delete barrier: immediate exclusion) ----

  supports(operation: LifecycleOperation): boolean {
    return (
      operation.operationKind === 'DELETE_SOURCE' && operation.targetIdentityKind === 'SOURCE_ID'
    );
  }

  apply(operation: LifecycleOperation): ParticipantResult {
    if (!this.supports(operation) || operation.targetIdentityKind !== 'SOURCE_ID') {
      throw new CognitionLexicalWorkInvariantViolation(operation.operationId);
    }
    const affected = this.dependencies
      .projectionSource()
      .revisionIdsWithEvidenceInSource(operation.sourceId);
    this.dependencies.store.deleteEntriesForRevisions(affected);
    return { outcome: 'APPLIED' };
  }

  private receiptSeqOf(claim: OwnerWorkClaim): number {
    const receiptSeq = Number(claim.workId);
    if (!Number.isSafeInteger(receiptSeq) || receiptSeq < 1) {
      throw new CognitionLexicalWorkInvariantViolation(claim.workId);
    }
    return receiptSeq;
  }

  /** The owner row behind one held claim; a lost or foreign token is an invariant failure. */
  private heldReceipt(claim: OwnerWorkClaim): LexicalReceiptClaim {
    const receipt = this.dependencies.store.claimedReceipt(this.receiptSeqOf(claim));
    if (receipt === null || receipt.claimToken !== claim.claimToken) {
      throw new CognitionLexicalWorkInvariantViolation(claim.workId);
    }
    return receipt;
  }
}
