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
  readonly webProvenanceForSource: (
    sourceId: string,
  ) => { readonly provenanceGroupKey: string; readonly canonicalUrl: string; readonly contentSha256: string } | null;
}): EvidenceProvenanceProjection {
  const ids = [...new Set(input.evidenceSpanIds)];
  const spans = input.readSpans(ids);
  if (spans.length !== ids.length || spans.some((span) => !span.eligibleForCognition)) {
    throw new SourceEvidenceReadInvalid('provenance projection requires exact eligible spans');
  }
  const prepared = spans.map((span) => {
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
    const web = source.sourceKind === 'WEB' ? input.webProvenanceForSource(source.sourceId) : null;
    const key =
      source.sourceKind === 'WEB'
        ? (web?.provenanceGroupKey ?? null)
        : lineage === null
          ? null
          : createHash('sha256').update(canonicalJsonScj1(lineage), 'utf8').digest('hex');
    return { span, source, web, key };
  });
  const parents = prepared.map((_, index) => index);
  const root = (index: number): number => {
    let representative = index;
    while (parents[representative] !== representative) representative = parents[representative]!;
    while (parents[index] !== index) {
      const parent = parents[index]!;
      parents[index] = representative;
      index = parent;
    }
    return representative;
  };
  const byUrl = new Map<string, number>();
  const byContent = new Map<string, number>();
  // One canonical URL or exact retained document copy is one upstream group,
  // even when provider result URLs differ or a URL is fetched repeatedly.
  for (const [index, item] of prepared.entries()) {
    if (item.web === null) continue;
    for (const [map, value] of [
      [byUrl, item.web.canonicalUrl],
      [byContent, item.web.contentSha256],
    ] as const) {
      const prior = map.get(value);
      if (prior === undefined) map.set(value, index);
      else parents[root(index)] = root(prior);
    }
  }
  const webGroupKeys = new Map<number, string>();
  for (const [index, item] of prepared.entries()) {
    if (item.web === null) continue;
    const representative = root(index);
    const prior = webGroupKeys.get(representative);
    if (prior === undefined || item.web.provenanceGroupKey < prior) webGroupKeys.set(representative, item.web.provenanceGroupKey);
  }
  const items = prepared.map(({ span, source, web, key }, index) => {
    const provenanceGroupKey = web === null ? key : (webGroupKeys.get(root(index)) ?? key);
    const decisionEpisodeKey = provenanceGroupKey ?? 'UNKNOWN_ORIGIN_EPISODE';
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
