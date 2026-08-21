import type { CognitionReadPort } from '../cognition/cognition-contract.js';
import type { EvidenceBundle, EvidenceReadRequest, EvidenceSpanView } from '../source-evidence/source-evidence-contract.js';
import { readExactEvidenceSpans } from '../source-evidence/read-exact-evidence-spans.js';
import {
  CONTEXT_EVIDENCE_SPANS_PER_CANDIDATE_MAX,
  ContextIndexStale,
  type ContextEvidencePackagerPort,
  type ContextEvidenceSpan,
  type PackagedContextCandidate,
} from './context-contract.js';

interface ContextSourceEvidencePort {
  read(request: EvidenceReadRequest): EvidenceBundle;
}

/** Context-owned composition only: Cognition owns links and current heads;
 * SourceEvidence owns exact span identity, coordinates, quote verification and
 * readability. This class stores neither and never substitutes display text. */
export class ContextEvidencePackager implements ContextEvidencePackagerPort {
  constructor(
    private readonly dependencies: {
      readonly cognition: Pick<CognitionReadPort, 'readCurrent'>;
      readonly sourceEvidence: ContextSourceEvidencePort;
    },
  ) {}

  package(candidateRefs: readonly { readonly revisionId: string; readonly cognitionId: string }[]): readonly PackagedContextCandidate[] {
    if (candidateRefs.length === 0) return [];
    const uniqueRevisionIds = [...new Set(candidateRefs.map(({ revisionId }) => revisionId))];
    if (uniqueRevisionIds.length !== candidateRefs.length) throw new ContextIndexStale();
    const revisions = this.dependencies.cognition.readCurrent(uniqueRevisionIds);
    const byRevision = new Map(revisions.map((revision) => [revision.revisionId, revision]));
    if (revisions.length !== byRevision.size || byRevision.size !== candidateRefs.length) {
      throw new ContextIndexStale();
    }

    const ordered = candidateRefs.map((candidateRef) => {
      const revision = byRevision.get(candidateRef.revisionId);
      if (
        revision?.cognitionId !== candidateRef.cognitionId ||
        revision.evidenceRefs.length === 0 ||
        revision.evidenceRefs.length > CONTEXT_EVIDENCE_SPANS_PER_CANDIDATE_MAX
      ) {
        throw new ContextIndexStale();
      }
      return revision;
    });
    for (const revision of ordered) {
      const linkKeys = new Set(revision.evidenceRefs.map((link) => `${link.evidenceSpanId}\u0000${link.sourceRevisionId}\u0000${link.linkRole}`));
      if (linkKeys.size !== revision.evidenceRefs.length) throw new ContextIndexStale();
    }
    const spanIds = [...new Set(ordered.flatMap(({ evidenceRefs }) => evidenceRefs.map(({ evidenceSpanId }) => evidenceSpanId)))];
    const requestedSpanIds = new Set(spanIds);
    const spans = readExactEvidenceSpans(this.dependencies.sourceEvidence, 'CONTEXT_PACKAGING', spanIds);
    const spansById = new Map<string, EvidenceSpanView>();
    for (const span of spans) {
      if (!requestedSpanIds.has(span.evidenceSpanId) || spansById.has(span.evidenceSpanId)) {
        throw new ContextIndexStale();
      }
      spansById.set(span.evidenceSpanId, span);
    }
    if (spansById.size !== spanIds.length) throw new ContextIndexStale();

    return ordered.map((revision) => ({
      revision,
      evidenceSpans: revision.evidenceRefs.map((link) => {
        const span = spansById.get(link.evidenceSpanId);
        if (span?.sourceRevisionId !== link.sourceRevisionId || !span.eligibleForContext) {
          throw new ContextIndexStale();
        }
        return {
          evidenceSpanId: span.evidenceSpanId,
          sourceRevisionId: span.sourceRevisionId,
          sourceId: span.sourceId,
          revisionSeq: span.revisionSeq,
          fragmentOrdinal: span.fragmentOrdinal,
          role: span.role,
          linkRole: link.linkRole,
          linkOrdinal: link.ordinal,
          startUtf8Byte: span.startUtf8Byte,
          endUtf8Byte: span.endUtf8Byte,
          quoteSha256: span.quoteSha256,
          lineStart: span.lineStart,
          lineEnd: span.lineEnd,
        };
      }),
      evidenceContents: revision.evidenceRefs.map((link) => {
        const span = spansById.get(link.evidenceSpanId)!;
        return {
          evidenceSpanId: span.evidenceSpanId,
          quoteSha256: span.quoteSha256,
          quote: span.quote,
        };
      }),
    }));
  }
}

export function sameContextEvidenceSpans(left: readonly ContextEvidenceSpan[], right: readonly ContextEvidenceSpan[]): boolean {
  return (
    left.length === right.length &&
    left.every((span, index) => {
      const other = right[index];
      return (
        other !== undefined &&
        span.evidenceSpanId === other.evidenceSpanId &&
        span.sourceRevisionId === other.sourceRevisionId &&
        span.sourceId === other.sourceId &&
        span.revisionSeq === other.revisionSeq &&
        span.fragmentOrdinal === other.fragmentOrdinal &&
        span.role === other.role &&
        span.linkRole === other.linkRole &&
        span.linkOrdinal === other.linkOrdinal &&
        span.startUtf8Byte === other.startUtf8Byte &&
        span.endUtf8Byte === other.endUtf8Byte &&
        span.quoteSha256 === other.quoteSha256 &&
        span.lineStart === other.lineStart &&
        span.lineEnd === other.lineEnd
      );
    })
  );
}
