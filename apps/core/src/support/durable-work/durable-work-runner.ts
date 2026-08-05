import type {
  ConnectorInboxFailureSummary,
  ConnectorInboxRecord,
  SqliteConnectorInboxRepository,
} from '../../adapters/sqlite/connector-inbox-repository.js';
import type {
  DataLifecycle,
  DeletionRetryPolicy,
  DeletionTerminalFailure,
} from '../../modules/data-lifecycle/data-lifecycle.js';

class ConnectorInboxDrainIncomplete extends Error {
  readonly code = 'CONNECTOR_INBOX_DRAIN_INCOMPLETE';

  constructor() {
    super('Inbox drain returned without a terminal owner-state transition');
    this.name = 'ConnectorInboxDrainIncomplete';
  }
}

/**
 * One runner for the owners' durable state machines. ConnectorInbox rows are
 * the queue (there is no duplicate job row), while DataLifecycle owns its
 * deletion operations and participant receipts.
 */
export class DurableWorkRunner {
  private timer: NodeJS.Timeout | null = null;
  private unexpectedFailureActive = false;

  constructor(
    private readonly dependencies: {
      inbox: SqliteConnectorInboxRepository;
      dataLifecycle: DataLifecycle;
      drainInbox: (inboxId: string) => void;
      retryPolicy: DeletionRetryPolicy;
      terminalReceiptRetentionMs: number;
      onInboxTerminalFailure: (failure: {
        inboxId: string;
        eventKind: ConnectorInboxRecord['eventKind'];
        errorCode: string;
        attempts: number;
      }) => void;
      onDeletionTerminalFailure: (failure: DeletionTerminalFailure) => void;
      onFailureSnapshot: (snapshot: {
        inbox: ConnectorInboxFailureSummary | null;
        deletions: readonly DeletionTerminalFailure[];
      }) => void;
      onUnexpectedFailure: (errorCode: string) => void;
    },
  ) {
    if (
      !Number.isSafeInteger(dependencies.terminalReceiptRetentionMs) ||
      dependencies.terminalReceiptRetentionMs < 1
    ) {
      throw new Error('terminal Inbox receipt retention must be a positive safe integer');
    }
  }

  /** Processes due owner work once. Returns the number of operations attempted. */
  runDueNow(): number {
    const now = Date.now();
    const deletionResult = this.dependencies.dataLifecycle.resumePendingDeletions(now);
    for (const failure of deletionResult.terminalFailures) {
      this.dependencies.onDeletionTerminalFailure(failure);
    }
    const due = this.dependencies.inbox.dueAccepted(now, 100);
    for (const row of due) {
      try {
        this.dependencies.drainInbox(row.inboxId);
        if (this.dependencies.inbox.get(row.inboxId)?.status === 'accepted') {
          throw new ConnectorInboxDrainIncomplete();
        }
      } catch (error) {
        const attempts = row.retryCount + 1;
        const errorCode = this.errorCode(error);
        if (attempts >= this.dependencies.retryPolicy.maxAttempts) {
          this.dependencies.inbox.markFailedTerminal(row.inboxId, errorCode);
          this.dependencies.onInboxTerminalFailure({
            inboxId: row.inboxId,
            eventKind: row.eventKind,
            errorCode,
            attempts,
          });
        } else {
          this.dependencies.inbox.reschedule(
            row.inboxId,
            now + this.dependencies.retryPolicy.delayMs(attempts, row.inboxId),
            errorCode,
          );
        }
      }
    }
    this.dependencies.dataLifecycle.purgeCompletedDeletionOperations(100);
    this.dependencies.inbox.purgeTerminalReceipts(
      Math.max(0, now - this.dependencies.terminalReceiptRetentionMs),
      100,
    );
    this.dependencies.onFailureSnapshot({
      inbox: this.dependencies.inbox.terminalFailureSummary(),
      deletions: this.dependencies.dataLifecycle.failedDeletionOperations(),
    });
    return deletionResult.attemptedOperations + due.length;
  }

  start(intervalMs: number): void {
    if (this.timer !== null) {
      return;
    }
    this.timer = setInterval(() => {
      try {
        this.runDueNow();
        this.unexpectedFailureActive = false;
      } catch (error) {
        if (this.unexpectedFailureActive) {
          return;
        }
        this.unexpectedFailureActive = true;
        const workErrorCode = this.errorCode(error);
        try {
          this.dependencies.onUnexpectedFailure(workErrorCode);
        } catch (reportingError) {
          process.stderr.write(
            `[sapilume] durable work failed (${workErrorCode}); diagnostics write failed (${this.errorCode(reportingError)})\n`,
          );
        }
      }
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private errorCode(error: unknown): string {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      typeof error.code === 'string'
    ) {
      return error.code;
    }
    return error instanceof Error ? error.name : 'DURABLE_WORK_FAILED';
  }
}
