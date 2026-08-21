import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import type { CredentialCleanupClaim, ModelProfileRepository } from '../modules/user-control/user-control.js';
import type { DeletionRetryPolicy } from '../modules/data-lifecycle/data-lifecycle.js';
import type { OwnerWorkClaim, OwnerWorkFailure, OwnerWorkParticipant } from '../support/durable-work/owner-work-contract.js';

export interface CredentialCleanupTerminalFailure {
  readonly cleanupId: string;
  readonly account: string;
  readonly attempts: number;
  readonly errorCode: string;
}

/** UserControl-owned retry loop for deleting credential refs no profile references. */
export class ModelCredentialCleanup implements OwnerWorkParticipant {
  readonly participantId = 'user-control.credential-cleanup';
  readonly lane = 'MAINTENANCE' as const;

  constructor(
    private readonly dependencies: {
      repository: ModelProfileRepository;
      credentials: SecureCredentialStore;
      retryPolicy: DeletionRetryPolicy;
      claimLeaseMs: number;
      onTerminalFailure: (failure: CredentialCleanupTerminalFailure) => void;
    },
  ) {}

  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    return this.dependencies.repository.claimCredentialCleanups(nowMs, limit, this.dependencies.claimLeaseMs).map((claim) => this.toOwnerClaim(claim));
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return this.dependencies.repository.renewCredentialCleanupClaim(claim.claimToken, leaseUntilMs);
  }

  async executeClaim(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw signal.reason ?? new Error('credential cleanup aborted');
    const cleanup = this.requireClaim(claim.claimToken);
    await this.dependencies.credentials.delete(cleanup.service, cleanup.account);
    if (!this.dependencies.repository.completeCredentialCleanupClaim(claim.claimToken, Date.now())) {
      throw new Error('credential cleanup claim was lost before completion');
    }
  }

  failClaim(claim: OwnerWorkClaim, failure: OwnerWorkFailure): void {
    const cleanup = this.dependencies.repository.findClaimedCredentialCleanup(claim.claimToken);
    if (cleanup === null) return;
    const attempts = cleanup.attemptCount + 1;
    const terminal = attempts >= this.dependencies.retryPolicy.maxAttempts;
    const failedAtMs = Date.now();
    if (
      !this.dependencies.repository.failCredentialCleanupClaim({
        claimToken: claim.claimToken,
        failedAtMs,
        errorCode: failure.errorCode,
        nextDueAtMs: terminal ? null : failedAtMs + this.dependencies.retryPolicy.delayMs(attempts, cleanup.cleanupId),
      })
    ) {
      throw new Error('credential cleanup claim was lost before failure commit');
    }
    if (terminal) {
      this.dependencies.onTerminalFailure({
        cleanupId: cleanup.cleanupId,
        account: cleanup.account,
        attempts,
        errorCode: failure.errorCode,
      });
    }
  }

  recoverExpiredClaims(nowMs: number): number {
    return this.dependencies.repository.recoverExpiredCredentialCleanupClaims(nowMs);
  }

  private requireClaim(claimToken: string): CredentialCleanupClaim {
    const cleanup = this.dependencies.repository.findClaimedCredentialCleanup(claimToken);
    if (cleanup === null) throw new Error('credential cleanup claim is not current');
    return cleanup;
  }

  private toOwnerClaim(claim: CredentialCleanupClaim): OwnerWorkClaim {
    return {
      ownerId: this.participantId,
      workId: claim.cleanupId,
      claimToken: claim.claimToken,
      leaseUntilMs: claim.leaseUntilMs,
      deadlineMs: claim.leaseUntilMs,
    };
  }
}
