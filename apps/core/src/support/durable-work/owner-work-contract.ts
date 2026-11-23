/**
 * Owner-local durable work (F1-03): the Support runner discovers, claims and
 * advances owner state through this narrow port. CAPTURE/MODEL/MAINTENANCE
 * are scheduling lanes, not a business truth — each owner's own table holds
 * its state; there is no generic job table and no second receipt.
 */
export const OWNER_WORK_LANES = ['CAPTURE', 'MODEL', 'MAINTENANCE'] as const;
export type OwnerWorkLane = (typeof OWNER_WORK_LANES)[number];

/**
 * Everything the runner may know about claimed work: the owner, an opaque
 * work id, the claim token, the lease and the abort deadline. Never content,
 * business state, a permission snapshot or a second receipt.
 */
export interface OwnerWorkClaim {
  readonly ownerId: string;
  readonly workId: string;
  readonly claimToken: string;
  readonly leaseUntilMs: number;
  readonly deadlineMs: number;
}

export interface OwnerWorkFailure {
  readonly errorCode: string;
}

export function ownerWorkErrorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') return error.code;
  return error instanceof Error ? error.name : 'DURABLE_WORK_FAILED';
}

export interface LocalOwnerWorkPass {
  readonly completed: number;
  readonly claim: OwnerWorkClaim | null;
}

export type SettleLocalOwnerWork = (nowMs: number) => LocalOwnerWorkPass | null;

/**
 * One owner's claimable work. `executeClaim` must commit the business result
 * and the complete/retry/terminal owner state in one transaction; returning
 * successfully while the claim is still running is an invariant failure.
 * The runner reports execution errors through
 * `failClaim` with the original claim token; it never writes owner tables.
 * A foreign or expired token must not renew, complete or fail another claim.
 * Implementations must observe an aborted signal and settle promptly so Core
 * can quiesce before closing its SQLite connection.
 */
export interface OwnerWorkParticipant {
  readonly participantId: string;
  readonly lane: OwnerWorkLane;
  recoverExpiredClaims(nowMs: number): number;
  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[];
  /** Offer a bounded synchronous MODEL pass, to be invoked under a mutation lease. */
  prepareLocalPass?(): SettleLocalOwnerWork | undefined;
  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean;
  executeClaim(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void>;
  failClaim(claim: OwnerWorkClaim, failure: OwnerWorkFailure): void;
}
