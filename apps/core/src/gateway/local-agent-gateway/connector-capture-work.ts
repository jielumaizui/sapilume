import type {
  ConnectorInboxRecord,
  SqliteConnectorInboxRepository,
} from '../../adapters/sqlite/connector-inbox-repository.js';
import type { DeletionRetryPolicy } from '../../modules/data-lifecycle/data-lifecycle.js';
import type {
  OwnerWorkClaim,
  OwnerWorkFailure,
  OwnerWorkParticipant,
} from '../../support/durable-work/owner-work-contract.js';

/** executeClaim returned successfully but the owner row is still running. */
export class OwnerWorkInvariantViolation extends Error {
  readonly code = 'OWNER_WORK_INVARIANT_VIOLATION';

  constructor(workId: string) {
    super(`claimed owner work ${workId} returned without a terminal owner-state transition`);
    this.name = 'OwnerWorkInvariantViolation';
  }
}

export interface CaptureTerminalFailure {
  readonly inboxId: string;
  readonly eventKind: ConnectorInboxRecord['eventKind'];
  readonly errorCode: string;
  readonly attempts: number;
}

/**
 * The CAPTURE lane participant for the ConnectorInbox owner. The inbox row
 * is the only durable work state; this participant claims due rows, drives
 * the owner drain (business result and completion commit in one owner
 * transaction) and applies the bounded retry policy on failures. It never
 * copies payload or business state anywhere.
 */
export class ConnectorCaptureWork implements OwnerWorkParticipant {
  readonly participantId = 'connector-capture-work';
  readonly lane = 'CAPTURE' as const;

  constructor(
    private readonly dependencies: {
      inbox: SqliteConnectorInboxRepository;
      drain: (input: {
        inboxId: string;
        claimToken: string;
      }) => 'committed' | 'discarded' | 'failed-corrupt';
      retryPolicy: DeletionRetryPolicy;
      claimLeaseMs: number;
      terminalReceiptRetentionMs: number;
      onTerminalFailure: (failure: CaptureTerminalFailure) => void;
    },
  ) {
    if (
      !Number.isSafeInteger(dependencies.claimLeaseMs) ||
      dependencies.claimLeaseMs < 1 ||
      !Number.isSafeInteger(dependencies.terminalReceiptRetentionMs) ||
      dependencies.terminalReceiptRetentionMs < 1
    ) {
      throw new Error('capture work lease and receipt retention must be positive safe integers');
    }
  }

  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    // The runner poll is the only always-scheduled entry this owner has, so
    // bounded terminal-receipt housekeeping rides it; it never blocks claims.
    this.dependencies.inbox.purgeTerminalReceipts(
      Math.max(0, nowMs - this.dependencies.terminalReceiptRetentionMs),
      100,
    );
    return this.dependencies.inbox
      .claimDue(nowMs, limit, this.dependencies.claimLeaseMs)
      .map((claimed) => ({
        ownerId: this.participantId,
        workId: claimed.record.inboxId,
        claimToken: claimed.claimToken,
        leaseUntilMs: claimed.leaseUntilMs,
        deadlineMs: claimed.leaseUntilMs,
      }));
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return this.dependencies.inbox.renewClaim(claim.workId, claim.claimToken, leaseUntilMs);
  }

  async executeClaim(claim: OwnerWorkClaim, _signal: AbortSignal): Promise<void> {
    const held = this.dependencies.inbox.get(claim.workId);
    if (held === null || held.status !== 'running' || held.claimToken !== claim.claimToken) {
      // The claim is not held (already completed, discarded or recovered):
      // the owner drain must not run for it.
      throw new OwnerWorkInvariantViolation(claim.workId);
    }
    const outcome = this.dependencies.drain({
      inboxId: claim.workId,
      claimToken: claim.claimToken,
    });
    const row = this.dependencies.inbox.get(claim.workId);
    if (row === null || row.status === 'running') {
      // The owner transaction must have committed a terminal transition.
      throw new OwnerWorkInvariantViolation(claim.workId);
    }
    if (outcome === 'failed-corrupt') {
      this.dependencies.onTerminalFailure({
        inboxId: claim.workId,
        eventKind: row.eventKind,
        errorCode: 'CONNECTOR_INBOX_STATE_CORRUPT',
        attempts: row.retryCount,
      });
    }
  }

  failClaim(claim: OwnerWorkClaim, failure: OwnerWorkFailure): void {
    const row = this.dependencies.inbox.get(claim.workId);
    if (row === null) {
      throw new OwnerWorkInvariantViolation(claim.workId);
    }
    if (row.status !== 'running' || row.claimToken !== claim.claimToken) {
      // The owner itself already transitioned the row (for example a
      // tombstone discarded it): nothing here may touch another claim.
      if (row.status !== 'accepted' && row.status !== 'retry_wait') {
        return;
      }
      throw new OwnerWorkInvariantViolation(claim.workId);
    }
    const attempts = row.retryCount + 1;
    if (attempts >= this.dependencies.retryPolicy.maxAttempts) {
      this.dependencies.inbox.failClaimTerminal(claim.workId, claim.claimToken, failure.errorCode);
      this.dependencies.onTerminalFailure({
        inboxId: claim.workId,
        eventKind: row.eventKind,
        errorCode: failure.errorCode,
        attempts,
      });
      return;
    }
    this.dependencies.inbox.failClaimRetry(
      claim.workId,
      claim.claimToken,
      Date.now() + this.dependencies.retryPolicy.delayMs(attempts, claim.workId),
      failure.errorCode,
    );
  }
}
