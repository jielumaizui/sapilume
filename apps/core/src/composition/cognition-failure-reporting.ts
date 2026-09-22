import type { CognitionTerminalFailure } from '../modules/cognition/cognition-persistence-contract.js';
import type { ActivitySupportProjection } from '../support/activity-log-support.js';
import { recordActivityWithAttention } from '../support/activity-log-support.js';
import type { LexicalTerminalFailure } from '../support/lexical-index/cognition-lexical-index.js';
import type { NeedsAttention } from '../support/needs-attention.js';

/** Cognition background failures keep their original activity and attention owners. */
export function buildCognitionFailureReporting(needsAttention: NeedsAttention, supportProjection: ActivitySupportProjection) {
  return {
    lexical: (failure: LexicalTerminalFailure) => {
      needsAttention.open(
        'LEXICAL_PROJECTION_STALE',
        'cognition-lexical-index',
        `lexical projection work exhausted bounded retries (${failure.errorCode}); the index rebuilds in the background`,
      );
      recordActivityWithAttention(
        supportProjection,
        'LEXICAL_PROJECTION_FAILED',
        'cognition-lexical-index',
        failure.receiptId,
        `lexical projection receipt exhausted bounded retries (${failure.errorCode})`,
      );
    },
    operation: (failure: CognitionTerminalFailure) => {
      recordActivityWithAttention(
        supportProjection,
        'COGNITION_MODEL_WORK_FAILED',
        'cognition-operation',
        failure.operationId,
        `cognition operation exhausted bounded retries (${failure.errorCode})`,
      );
    },
  };
}
