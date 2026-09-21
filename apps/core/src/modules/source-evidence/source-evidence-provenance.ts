import { createHash } from 'node:crypto';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { EvidenceProvenanceProjection, EvidenceSpanView, SourceRecord } from './source-evidence-contract.js';
import { sourceDigest, SourceEvidenceReadInvalid, SourceEvidenceStateCorrupt, stableOriginKey } from './source-evidence-values.js';

const RUN_FEEDBACK_ORIGINS = ['RUN_FEEDBACK', 'TASK_OUTCOME_FEEDBACK'].map((origin) => stableOriginKey('USER_COMMAND', [origin]));

/** Folds exact eligible spans into content-free P5 provenance identities. */
export function deriveEvidenceProvenance(input: {
  readonly evidenceSpanIds: readonly string[];
  readonly readSpans: (evidenceSpanIds: readonly string[]) => readonly EvidenceSpanView[];
  readonly findSource: (sourceId: string) => SourceRecord | null;
  readonly originRunIdForRevision: (sourceId: string, sourceRevisionId: string) => string | null;
}): EvidenceProvenanceProjection {
  const ids = [...new Set(input.evidenceSpanIds)];
  const spans = input.readSpans(ids);
  if (spans.length !== ids.length || spans.some((span) => !span.eligibleForCognition)) {
    throw new SourceEvidenceReadInvalid('provenance projection requires exact eligible spans');
  }
  const items = spans.map((span) => {
    const source = input.findSource(span.sourceId);
    if (source === null || source.lifecycleState !== 'ACTIVE') throw new SourceEvidenceStateCorrupt();
    // A file path is an identity, not evidence of an independent upstream.
    // Without canonical document/citation lineage, all local documents are
    // conservatively one unknown episode and contribute no independent group.
    const originRunId = source.sourceKind === 'USER_COMMAND' ? input.originRunIdForRevision(source.sourceId, span.sourceRevisionId) : null;
    const wasRunFeedback =
      source.sourceKind === 'USER_COMMAND' && RUN_FEEDBACK_ORIGINS.some((prefix) => source.stableOriginKey.subarray(0, prefix.length).equals(prefix));
    const lineage =
      source.sourceKind === 'FILE'
        ? null
        : originRunId !== null
          ? { kind: 'RUN_FEEDBACK', run: originRunId }
          : wasRunFeedback
            ? null
            : source.sourceKind === 'AGENT_CONVERSATION'
              ? source.nativeSessionId === null
                ? null
                : { kind: source.sourceKind, agent: source.originAgentId, session: source.nativeSessionId }
              : { kind: source.sourceKind, origin: sourceDigest(source.stableOriginKey) };
    const key = lineage === null ? null : createHash('sha256').update(canonicalJsonScj1(lineage), 'utf8').digest('hex');
    const provenanceGroupKey = key;
    const decisionEpisodeKey = key ?? 'UNKNOWN_ORIGIN_EPISODE';
    return {
      evidenceSpanId: span.evidenceSpanId,
      sourceRevisionId: span.sourceRevisionId,
      sourceId: span.sourceId,
      sourceKind: source.sourceKind,
      sourceGeneration: source.sourceGeneration,
      decisionEpisodeKey,
      provenanceGroupKey,
    };
  });
  const cut = items
    .map((item) => ({
      sourceRevisionId: item.sourceRevisionId,
      evidenceSpanId: item.evidenceSpanId,
      sourceGeneration: item.sourceGeneration,
    }))
    .sort(
      (left, right) =>
        Buffer.compare(Buffer.from(left.sourceRevisionId), Buffer.from(right.sourceRevisionId)) ||
        Buffer.compare(Buffer.from(left.evidenceSpanId), Buffer.from(right.evidenceSpanId)) ||
        left.sourceGeneration - right.sourceGeneration,
    );
  return {
    items,
    sourceCutDigest: createHash('sha256').update(canonicalJsonScj1(cut), 'utf8').digest('hex'),
    groupProjectionGeneration: Math.max(1, ...items.map((item) => item.sourceGeneration)),
  };
}
