import type {
  OwnerWorkClaim,
  OwnerWorkFailure,
  OwnerWorkParticipant,
} from '../../support/durable-work/owner-work-contract.js';
import type { SourceConnectorInboxRecord } from './source-evidence-contract.js';
import type { SourceEvidence } from './source-evidence.js';

export class SourceConnectorWorkInvariantViolation extends Error {
  readonly code = 'SOURCE_CONNECTOR_WORK_INVARIANT_VIOLATION';

  constructor(workId: string) {
    super(`claimed SourceEvidence work ${workId} returned without a terminal owner transition`);
    this.name = 'SourceConnectorWorkInvariantViolation';
  }
}

export interface SourceConnectorTerminalFailure {
  readonly inboxId: string;
  readonly eventKind: SourceConnectorInboxRecord['eventKind'];
  readonly errorCode: string;
  readonly attempts: number;
}

export interface SourceConnectorRetryPolicy {
  readonly maxAttempts: number;
  readonly delayMs: (attempt: number, workId: string) => number;
}

/** SourceEvidence-owned CAPTURE work; the inbox row is its only durable state. */
export class SourceConnectorCaptureWork implements OwnerWorkParticipant {
  readonly participantId = 'source-connector-capture';
  readonly lane = 'CAPTURE' as const;

  constructor(
    private readonly dependencies: {
      sourceEvidence: SourceEvidence;
      drain: (input: {
        inboxId: string;
        claimToken: string;
      }) => 'committed' | 'discarded' | 'failed-corrupt';
      retryPolicy: SourceConnectorRetryPolicy;
      claimLeaseMs: number;
      terminalReceiptRetentionMs: number;
      onTerminalFailure: (failure: SourceConnectorTerminalFailure) => void;
    },
  ) {
    if (
      !Number.isSafeInteger(dependencies.claimLeaseMs) ||
      dependencies.claimLeaseMs < 1 ||
      !Number.isSafeInteger(dependencies.terminalReceiptRetentionMs) ||
      dependencies.terminalReceiptRetentionMs < 1 ||
      !Number.isSafeInteger(dependencies.retryPolicy.maxAttempts) ||
      dependencies.retryPolicy.maxAttempts < 1
    ) {
      throw new Error('Source connector lease, retention and retry limits must be positive safe integers');
    }
  }

  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    this.dependencies.sourceEvidence.purgeTerminalConnectorInbox(
      Math.max(0, nowMs - this.dependencies.terminalReceiptRetentionMs),
      100,
    );
    return this.dependencies.sourceEvidence
      .claimDueConnectorInbox(nowMs, limit, this.dependencies.claimLeaseMs)
      .map((claimed) => ({
        ownerId: this.participantId,
        workId: claimed.record.inboxId,
        claimToken: claimed.claimToken,
        leaseUntilMs: claimed.leaseUntilMs,
        deadlineMs: claimed.leaseUntilMs,
      }));
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return this.dependencies.sourceEvidence.renewConnectorInboxClaim(
      claim.workId,
      claim.claimToken,
      leaseUntilMs,
    );
  }

  async executeClaim(claim: OwnerWorkClaim, _signal: AbortSignal): Promise<void> {
    const held = this.heldClaim(claim);
    const outcome = this.dependencies.drain({
      inboxId: claim.workId,
      claimToken: claim.claimToken,
    });
    const completed = this.dependencies.sourceEvidence.connectorInbox(claim.workId);
    if (completed === null || completed.status === 'running') {
      throw new SourceConnectorWorkInvariantViolation(claim.workId);
    }
    if (outcome === 'failed-corrupt') {
      this.dependencies.onTerminalFailure({
        inboxId: claim.workId,
        eventKind: held.eventKind,
        errorCode: 'CONNECTOR_INBOX_STATE_CORRUPT',
        attempts: completed.retryCount,
      });
    }
  }

  failClaim(claim: OwnerWorkClaim, failure: OwnerWorkFailure): void {
    const row = this.dependencies.sourceEvidence.connectorInbox(claim.workId);
    if (row === null) throw new SourceConnectorWorkInvariantViolation(claim.workId);
    if (row.status !== 'running' || row.claimToken !== claim.claimToken) {
      if (row.status !== 'accepted' && row.status !== 'retry_wait') return;
      throw new SourceConnectorWorkInvariantViolation(claim.workId);
    }
    const attempts = row.retryCount + 1;
    if (attempts >= this.dependencies.retryPolicy.maxAttempts) {
      this.dependencies.sourceEvidence.failConnectorInboxClaim(
        claim.workId,
        claim.claimToken,
        failure.errorCode,
      );
      this.dependencies.onTerminalFailure({
        inboxId: claim.workId,
        eventKind: row.eventKind,
        errorCode: failure.errorCode,
        attempts,
      });
      return;
    }
    this.dependencies.sourceEvidence.retryConnectorInboxClaim(
      claim.workId,
      claim.claimToken,
      Date.now() + this.dependencies.retryPolicy.delayMs(attempts, claim.workId),
      failure.errorCode,
    );
  }

  private heldClaim(claim: OwnerWorkClaim): SourceConnectorInboxRecord {
    const row = this.dependencies.sourceEvidence.connectorInbox(claim.workId);
    if (row === null || row.status !== 'running' || row.claimToken !== claim.claimToken) {
      throw new SourceConnectorWorkInvariantViolation(claim.workId);
    }
    return row;
  }
}
