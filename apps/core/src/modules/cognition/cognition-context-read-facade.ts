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
    const confirmed: CurrentCognitionRevision[] = [];
    for (const revisionId of new Set(revisionIds)) {
      const inspected = this.inspectCandidate(revisionId);
      if (inspected?.kind === 'CURRENT') confirmed.push(inspected.revision);
    }
    return confirmed;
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
      revision: {
        revisionId: head.revisionId,
        cognitionId: head.cognitionId,
        statement: head.statement,
        type: head.type,
        effectiveScope: head.effectiveScope,
        scopeProjectId: head.scopeProjectId,
        scopeAgentRegistrationId: head.scopeAgentRegistrationId,
        allowedInfluence: head.allowedInfluence,
        uncertainty: head.uncertainty,
        assertion: head.assertion,
        revisionCreatedAtMs: head.revisionCreatedAtMs,
        sourceIds: [...new Set(refs.map((ref) => ref.sourceId))],
      },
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
