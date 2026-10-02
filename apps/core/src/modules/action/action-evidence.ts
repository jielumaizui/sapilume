import type { SourceEvidence } from '../source-evidence/source-evidence.js';
import type { FrozenActionExecution } from './action-persistence-port.js';

export function readActionEvidence(sourceEvidence: SourceEvidence, execution: Pick<FrozenActionExecution, 'currentRefs' | 'userId'>) {
  const spans = sourceEvidence.read({
    mode: 'EXACT_SPANS',
    purpose: 'EXPLICIT_COMMAND',
    evidenceSpanIds: execution.currentRefs.map(({ evidenceSpanId }) => evidenceSpanId),
  }).spans;
  const byId = new Map(spans.map((span) => [span.evidenceSpanId, span]));
  return execution.currentRefs.map((ref, index) => {
    const span = byId.get(ref.evidenceSpanId);
    const source = sourceEvidence.inspectSource(ref.sourceId, { limit: 1 })?.source;
    if (
      span?.sourceId !== ref.sourceId ||
      span.sourceRevisionId !== ref.sourceRevisionId ||
      !span.eligibleForCognition ||
      source?.userId !== execution.userId ||
      source.sourceGeneration !== ref.sourceGeneration ||
      source.lifecycleState !== 'ACTIVE'
    )
      throw new Error('ACTION_INPUT_INVALIDATED');
    return { alias: `e${index}`, role: span.role, quote: span.quote };
  });
}
