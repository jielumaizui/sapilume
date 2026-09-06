import type {
  CognitionContextEvidencePort,
  CognitionContextEvidenceRef,
  CognitionContextHeadRecord,
  CognitionContextRepository,
} from './cognition-context-read-port.js';
import type { CognitionTargetSpanRef, CurrentCognitionRevision } from './cognition-contract.js';

/** Current-head judgment plus dynamic BASIS readability; no suspension/cache truth. */
export class CognitionContextReadFacade {
  constructor(
    private readonly dependencies: {
      readonly repository: CognitionContextRepository;
      readonly sourceEvidence: CognitionContextEvidencePort;
    },
  ) {}

  readCurrent(revisionIds: readonly string[]): readonly CurrentCognitionRevision[] {
    const requested = [...new Set(revisionIds)];
    const heads = this.dependencies.repository.listRevisionHeads(requested).filter((head) => head.isCurrentHead && head.lifecycle === 'ACTIVE');
    const linksByRevision = new Map<string, CognitionContextEvidenceRef[]>();
    for (const link of this.dependencies.repository.listRevisionEvidenceRefsForRevisions(heads.map((head) => head.revisionId))) {
      const links = linksByRevision.get(link.revisionId) ?? [];
      links.push(link);
      linksByRevision.set(link.revisionId, links);
    }
    const allSpanIds = [...new Set([...linksByRevision.values()].flat().map((link) => link.evidenceSpanId))];
    const refsBySpan = this.resolveRefs(allSpanIds);
    const conflicted = new Set(this.dependencies.repository.listConflictedRevisionIds(heads.map((head) => head.revisionId)));
    return heads.map((head) => this.toCurrentRevision(head, linksByRevision.get(head.revisionId) ?? [], refsBySpan, conflicted.has(head.revisionId)));
  }

  private resolveRefs(spanIds: readonly string[]): ReadonlyMap<string, CognitionTargetSpanRef> {
    if (spanIds.length === 0) return new Map();
    const spans = this.dependencies.sourceEvidence.read({
      mode: 'EXACT_SPANS',
      purpose: 'CONTEXT_ELIGIBILITY',
      evidenceSpanIds: [...new Set(spanIds)],
    }).spans;
    return new Map(
      spans
        .filter((span) => span.eligibleForContext)
        .map((span) => [
          span.evidenceSpanId,
          {
            evidenceSpanId: span.evidenceSpanId,
            sourceRevisionId: span.sourceRevisionId,
            sourceId: span.sourceId,
          },
        ]),
    );
  }

  private toCurrentRevision(
    head: CognitionContextHeadRecord,
    links: readonly CognitionContextEvidenceRef[],
    refsBySpan: ReadonlyMap<string, CognitionTargetSpanRef>,
    conflicted: boolean,
  ): CurrentCognitionRevision {
    const validRefs = links.flatMap((link) => {
      const ref = refsBySpan.get(link.evidenceSpanId);
      return ref !== undefined && ref.sourceRevisionId === link.sourceRevisionId ? [ref] : [];
    });
    const basis = links.filter((link) => link.linkRole === 'BASIS');
    const readableBasis = basis.filter((link) => {
      const ref = refsBySpan.get(link.evidenceSpanId);
      return ref !== undefined && ref.sourceRevisionId === link.sourceRevisionId;
    }).length;
    const provenanceHealth = readableBasis === basis.length ? 'HEALTHY' : readableBasis === 0 ? 'MISSING' : 'DEGRADED';
    return {
      revisionId: head.revisionId,
      cognitionId: head.cognitionId,
      statement: head.statement,
      type: head.type,
      applicability: head.applicability,
      allowedInfluence: head.allowedInfluence,
      temporalValidity: head.temporalValidity,
      uncertainty: head.uncertainty,
      assertion: head.assertion,
      provenanceHealth,
      conflictNotice: conflicted ? 'CONFLICTING_CURRENT_COGNITION' : null,
      revisionCreatedAtMs: head.revisionCreatedAtMs,
      sourceIds: [...new Set(validRefs.map((ref) => ref.sourceId))],
      evidenceRefs: links.map((link) => ({ ...link })),
    };
  }
}
