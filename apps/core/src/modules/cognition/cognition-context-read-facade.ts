import { sourceDeletionBarrierKey } from '../data-lifecycle/data-lifecycle-contract.js';
import type {
  CognitionEvidencePort,
  CognitionEligibilityPort,
  CognitionRepository,
  CognitionRevisionHeadRecord,
} from './cognition.js';
import type {
  CognitionTargetSpanRef,
  ContextCandidateInspection,
  CurrentCognitionRevision,
} from './cognition-contract.js';

/**
 * The complete, read-only Cognition seam consumed by Context. Keeping this
 * judgment outside the command/model lane makes its two exclusion reasons
 * independently reviewable while retaining Cognition as the one owner of
 * current-head and evidence-provenance truth.
 */
export class CognitionContextReadFacade {
  constructor(
    private readonly dependencies: {
      readonly repository: CognitionRepository;
      readonly sourceEvidence: CognitionEvidencePort;
      readonly dataLifecycle: CognitionEligibilityPort;
    },
  ) {}

  readCurrent(revisionIds: readonly string[]): readonly CurrentCognitionRevision[] {
    const requested = [...new Set(revisionIds)];
    if (requested.length === 0) {
      return [];
    }
    const headsByRevision = new Map(
      this.dependencies.repository.listRevisionHeads(requested).map((head) => [head.revisionId, head]),
    );
    const suspended = new Set(
      this.dependencies.repository.suspendedCognitionIds(
        [...headsByRevision.values()].map((head) => head.cognitionId),
      ),
    );
    const heads = requested.flatMap((revisionId) => {
      const head = headsByRevision.get(revisionId);
      return head === undefined ||
        !head.isCurrentHead ||
        head.lifecycle !== 'ACTIVE' ||
        head.deleted ||
        suspended.has(head.cognitionId)
        ? []
        : [head];
    });
    const evidenceByRevision = new Map<string, Array<{
      evidenceSpanId: string;
      sourceRevisionId: string;
    }>>();
    for (const link of this.dependencies.repository.listRevisionEvidenceRefsForRevisions(
      heads.map((head) => head.revisionId),
    )) {
      const links = evidenceByRevision.get(link.revisionId) ?? [];
      links.push({
        evidenceSpanId: link.evidenceSpanId,
        sourceRevisionId: link.sourceRevisionId,
      });
      evidenceByRevision.set(link.revisionId, links);
    }
    const refsByRevision = this.resolveRefSourcesForHeads(heads, evidenceByRevision);
    return heads.flatMap((head) => {
      const evidence = evidenceByRevision.get(head.revisionId) ?? [];
      const refs = refsByRevision.get(head.revisionId) ?? [];
      return refs.length !== evidence.length || this.deletionBarrierTripped(refs)
        ? []
        : [this.toCurrentRevision(head, refs)];
    });
  }

  inspectCandidate(revisionId: string): ContextCandidateInspection | null {
    const head = this.dependencies.repository.getRevisionHead(revisionId);
    return head === null ? null : this.inspectHead(head);
  }

  inspectCognition(cognitionId: string): ContextCandidateInspection | null {
    const head = this.dependencies.repository.getCurrentHead(cognitionId);
    return head === null ? null : this.inspectHead(head);
  }

  private inspectHead(head: CognitionRevisionHeadRecord): ContextCandidateInspection {
    if (
      !head.isCurrentHead ||
      head.lifecycle !== 'ACTIVE' ||
      this.dependencies.repository.isSourceChangeSuspended(head.cognitionId)
    ) {
      return {
        kind: 'EXCLUDED',
        cognitionId: head.cognitionId,
        revisionId: head.revisionId,
        reasonCode: 'EXCLUDED_RETRACTED',
      };
    }
    const evidence = this.dependencies.repository.listRevisionEvidenceRefs(head.revisionId);
    const refs = this.resolveRefSources(head.scopeProjectId, evidence);
    if (head.deleted || refs.length !== evidence.length || this.deletionBarrierTripped(refs)) {
      return {
        kind: 'EXCLUDED',
        cognitionId: head.cognitionId,
        revisionId: head.revisionId,
        reasonCode: 'EXCLUDED_SOURCE_DELETED',
      };
    }
    return {
      kind: 'CURRENT',
      revision: this.toCurrentRevision(head, refs),
    };
  }

  private toCurrentRevision(
    head: CognitionRevisionHeadRecord,
    refs: readonly CognitionTargetSpanRef[],
  ): CurrentCognitionRevision {
    return {
      revisionId: head.revisionId,
      cognitionId: head.cognitionId,
      statement: head.statement,
      type: head.type,
      effectiveScope: head.effectiveScope,
      scopeProjectId: head.scopeProjectId,
      scopeAgentRegistrationId: head.scopeAgentRegistrationId,
      allowedInfluence: head.allowedInfluence,
      temporalValidity: head.temporalValidity,
      uncertainty: head.uncertainty,
      assertion: head.assertion,
      revisionCreatedAtMs: head.revisionCreatedAtMs,
      sourceIds: [...new Set(refs.map((ref) => ref.sourceId))],
    };
  }

  private resolveRefSources(
    projectId: string,
    links: readonly { readonly evidenceSpanId: string; readonly sourceRevisionId: string }[],
  ): readonly CognitionTargetSpanRef[] {
    if (links.length === 0) return [];
    const bundle = this.dependencies.sourceEvidence.read({
      mode: 'EXACT_SPANS',
      projectId,
      purpose: 'AUTOMATIC_COVERAGE',
      evidenceSpanIds: links.map((link) => link.evidenceSpanId),
    });
    return bundle.spans.map((span) => ({
      evidenceSpanId: span.evidenceSpanId,
      sourceRevisionId: span.sourceRevisionId,
      sourceId: span.sourceId,
    }));
  }

  /**
   * Context candidate selection is bounded but can still contain several
   * dozen rows. Batch the Cognition owner reads, then group exact
   * SourceEvidence verification by provenance Project. Every returned span is
   * still byte/hash-verified by SourceEvidence and every source still passes
   * the deletion-barrier check below.
   */
  private resolveRefSourcesForHeads(
    heads: readonly CognitionRevisionHeadRecord[],
    evidenceByRevision: ReadonlyMap<string, readonly {
      evidenceSpanId: string;
      sourceRevisionId: string;
    }[]>,
  ): ReadonlyMap<string, readonly CognitionTargetSpanRef[]> {
    const linksByProject = new Map<string, Array<{
      evidenceSpanId: string;
      sourceRevisionId: string;
    }>>();
    for (const head of heads) {
      const links = evidenceByRevision.get(head.revisionId) ?? [];
      const grouped = linksByProject.get(head.scopeProjectId) ?? [];
      grouped.push(...links);
      linksByProject.set(head.scopeProjectId, grouped);
    }
    const refsByProjectAndSpan = new Map<string, CognitionTargetSpanRef>();
    for (const [projectId, links] of linksByProject) {
      const spans = this.dependencies.sourceEvidence.read({
        mode: 'EXACT_SPANS',
        projectId,
        purpose: 'AUTOMATIC_COVERAGE',
        evidenceSpanIds: [...new Set(links.map((link) => link.evidenceSpanId))],
      }).spans;
      for (const span of spans) {
        refsByProjectAndSpan.set(`${projectId}\u0000${span.evidenceSpanId}`, {
          evidenceSpanId: span.evidenceSpanId,
          sourceRevisionId: span.sourceRevisionId,
          sourceId: span.sourceId,
        });
      }
    }
    const refsByRevision = new Map<string, readonly CognitionTargetSpanRef[]>();
    for (const head of heads) {
      const refs = (evidenceByRevision.get(head.revisionId) ?? []).flatMap((link) => {
        const ref = refsByProjectAndSpan.get(`${head.scopeProjectId}\u0000${link.evidenceSpanId}`);
        return ref === undefined || ref.sourceRevisionId !== link.sourceRevisionId ? [] : [ref];
      });
      refsByRevision.set(head.revisionId, refs);
    }
    return refsByRevision;
  }

  private deletionBarrierTripped(refs: readonly CognitionTargetSpanRef[]): boolean {
    for (const sourceId of new Set(refs.map((ref) => ref.sourceId))) {
      const target = this.dependencies.sourceEvidence.findSourceDeletionTarget(sourceId);
      if (target === null) return true;
      if (
        this.dependencies.dataLifecycle.deletionBarrierFor(
          'source',
          sourceDeletionBarrierKey(target),
        ) !== null
      ) {
        return true;
      }
    }
    return false;
  }
}
