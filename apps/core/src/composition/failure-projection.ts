import type { SqliteSourceEvidenceRepository } from '../adapters/sqlite/source-evidence-repository.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { NeedsAttention } from '../support/needs-attention.js';
import { supportErrorCode } from '../support/error-code.js';

/** Keeps boot/rebind failure summaries on their canonical owner reads. */
export function buildFailureProjection(input: {
  readonly dataLifecycle: Pick<DataLifecycle, 'failedDeletionOperations'>;
  readonly sourceEvidence: Pick<SourceEvidence, 'connectorCapture' | 'conversationHistory'>;
  readonly sourceRepository: Pick<SqliteSourceEvidenceRepository, 'exactQuoteIndex'>;
  readonly needsAttention: NeedsAttention;
}) {
  const deletion = () => {
    const failures = input.dataLifecycle.failedDeletionOperations();
    const latest = failures.at(-1);
    input.needsAttention.synchronize(
      'SOURCE_DELETION_FAILED',
      'source-deletion',
      latest === undefined
        ? null
        : `${failures.length} source deletion(s) failed; latest owner ${latest.participantName} exhausted ${latest.attempts} attempts (${latest.errorCode})`,
    );
  };
  const connector = () => {
    const summary = input.sourceEvidence.connectorCapture.failureSummary();
    input.needsAttention.synchronize(
      'CONNECTOR_EVENT_FAILED',
      'source-connector-inbox',
      summary === null
        ? null
        : [
            `${summary.count} accepted event(s) failed;`,
            `latest ${summary.latestEventKind} exhausted ${summary.latestAttempts} attempts (${summary.latestErrorCode})`,
          ].join(' '),
    );
  };
  const exactQuote = () =>
    input.needsAttention.synchronize(
      'BACKGROUND_WORK_FAILED',
      'source-exact-quote-index',
      input.sourceRepository.exactQuoteIndex.readiness() === 'FAILED'
        ? 'Source exact quote indexing has terminally failed and exact targeting is unavailable'
        : null,
    );
  const history = () => {
    const failures = input.sourceEvidence.conversationHistory.failedHistoryImportOperations();
    const latest = failures.at(-1);
    input.needsAttention.synchronize(
      'BACKGROUND_WORK_FAILED',
      'source-conversation-history',
      latest === undefined
        ? null
        : `${failures.length} history import(s) failed; latest exhausted ${latest.attemptCount} attempts (${latest.lastErrorCode ?? 'unknown'})`,
    );
  };
  const safely = (owner: string, synchronize: () => void) => {
    try {
      synchronize();
    } catch (error) {
      process.stderr.write(`[sapilume] ${owner} failure projection failed (${supportErrorCode(error)})\n`);
    }
  };
  return {
    synchronize: () => {
      deletion();
      connector();
      exactQuote();
      history();
    },
    deletion: () => safely('source deletion', deletion),
    connector: () => safely('connector inbox', connector),
    exactQuote: () => safely('source exact quote', exactQuote),
    history: () => safely('conversation history', history),
  };
}
