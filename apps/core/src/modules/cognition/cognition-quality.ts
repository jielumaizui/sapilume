import type {
  OwnerWorkClaim,
  OwnerWorkFailure,
  OwnerWorkParticipant,
} from '../../support/durable-work/owner-work-contract.js';
import type {
  CognitionQualityClaim,
  CognitionQualityRepository,
  CognitionQualityView,
} from './cognition-quality-contract.js';
import { cognitionFreshness } from './cognition-quality-contract.js';

const QUALITY_VIEW_FINDING_LIMIT = 100;

export class CognitionQualityWorkInvariantViolation extends Error {
  readonly code = 'COGNITION_QUALITY_WORK_INVARIANT_VIOLATION';
  constructor() {
    super('the cognition quality evaluation claim is not held by this owner');
    this.name = 'CognitionQualityWorkInvariantViolation';
  }
}

/** Cognition owner-local quality evaluation; projections remain consumers. */
export class CognitionQuality implements OwnerWorkParticipant {
  readonly participantId = 'cognition-quality';
  readonly lane = 'MAINTENANCE' as const;

  constructor(private readonly dependencies: {
    repository: CognitionQualityRepository;
    claimLeaseMs: number;
  }) {}

  claimDue(nowMs: number, limit: number): readonly CognitionQualityClaim[] {
    if (limit < 1) return [];
    const claim = this.dependencies.repository.claimDue(nowMs, this.dependencies.claimLeaseMs);
    return claim === null ? [] : [claim];
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    this.requireClaim(claim);
    return this.dependencies.repository.renew(claim.claimToken, leaseUntilMs);
  }

  executeClaim(claim: OwnerWorkClaim, _signal: AbortSignal): Promise<void> {
    this.requireClaim(claim);
    this.dependencies.repository.reconcile(claim.claimToken, Date.now());
    return Promise.resolve();
  }

  failClaim(claim: OwnerWorkClaim, failure: OwnerWorkFailure): void {
    this.requireClaim(claim);
    if (!this.dependencies.repository.fail(
      claim.claimToken,
      Date.now(),
      failure.errorCode,
    )) throw new CognitionQualityWorkInvariantViolation();
  }

  recoverExpiredClaims(nowMs: number): number {
    return this.dependencies.repository.recoverExpired(nowMs);
  }

  inspectCognition(cognitionId: string, evaluatedAtMs = Date.now()): CognitionQualityView {
    const summary = this.dependencies.repository.inspectCognition(
      cognitionId,
      QUALITY_VIEW_FINDING_LIMIT,
    );
    return {
      freshness: cognitionFreshness(summary, evaluatedAtMs),
      findings: summary.findings,
      findingCount: summary.openFindingCount,
      findingsTruncated: summary.openFindingCount > summary.findings.length,
      evaluatedAtMs,
    };
  }

  private requireClaim(claim: OwnerWorkClaim): asserts claim is CognitionQualityClaim {
    if (claim.ownerId !== this.participantId || claim.workId !== 'cognition-quality-evaluation') {
      throw new CognitionQualityWorkInvariantViolation();
    }
  }
}
