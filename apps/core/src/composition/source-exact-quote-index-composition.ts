import { SqliteSourceExactQuoteIndexRepository } from '../adapters/sqlite/source-exact-quote-index-repository.js';
import { WindowsSourceExactQuoteIndexExecution } from '../adapters/sqlite/windows-source-exact-quote-index-execution.js';
import { WindowsSqliteSourceExactQuoteIndexRepository } from '../adapters/sqlite/windows-source-exact-quote-index-repository.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import {
  BaselineSourceExactQuoteIndexExecution,
  SourceExactQuoteIndexWork,
  type SourceExactQuoteIndexExecution,
} from '../modules/source-evidence/source-exact-quote-index-work.js';
import type { DeletionRetryPolicy } from '../modules/data-lifecycle/data-lifecycle.js';
import { recordActivityWithAttention, type ActivitySupportProjection } from '../support/activity-log-support.js';

export interface SourceExactQuoteIndexComposition {
  readonly repository: SqliteSourceExactQuoteIndexRepository;
  readonly execution: SourceExactQuoteIndexExecution;
}

export function createSourceExactQuoteOwner(input: {
  readonly composition: SourceExactQuoteIndexComposition;
  readonly retryPolicy: DeletionRetryPolicy;
  readonly claimLeaseMs: number;
  readonly supportProjection: ActivitySupportProjection;
  readonly onTerminalFailure: () => void;
}): SourceExactQuoteIndexWork {
  return new SourceExactQuoteIndexWork({
    repository: input.composition.repository,
    execution: input.composition.execution,
    retryPolicy: input.retryPolicy,
    claimLeaseMs: input.claimLeaseMs,
    onTerminalFailure: (failure) => {
      recordActivityWithAttention(
        input.supportProjection,
        'BACKGROUND_WORK_FAILED',
        'source-exact-quote-index',
        failure.receiptId,
        `Exact quote indexing exhausted ${failure.attempts} attempts (${failure.errorCode})`,
      );
      input.onTerminalFailure();
    },
  });
}

/** The only platform selection point for exact-quote execution semantics. */
export function createSourceExactQuoteIndexComposition(
  database: SqliteDatabase,
  platform: NodeJS.Platform = process.platform,
): SourceExactQuoteIndexComposition {
  if (platform === 'win32') {
    const repository = new WindowsSqliteSourceExactQuoteIndexRepository(database);
    return { repository, execution: new WindowsSourceExactQuoteIndexExecution(repository) };
  }
  const repository = new SqliteSourceExactQuoteIndexRepository(database);
  return { repository, execution: new BaselineSourceExactQuoteIndexExecution(repository) };
}
