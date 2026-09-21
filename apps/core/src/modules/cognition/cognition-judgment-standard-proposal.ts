import { CognitionStateCorrupt, normalizeStatementText, TYPE_ALLOWED_INFLUENCE, type CognitionTargetSpanRef } from './cognition-contract.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import type { CognitionAdmissionPolicy } from './cognition-admission-policy.js';
import type { AdmittedInterpretation } from './cognition-orchestration-internals.js';
import type { CognitionInterpretationRecord, CognitionOperationRecord } from './cognition-persistence-contract.js';
import type { CognitionSourceProvenancePolicy } from './cognition-source-provenance-policy.js';

export function applyJudgmentStandardProposal(input: {
  readonly claimToken: string;
  readonly operation: CognitionOperationRecord;
  readonly commandId: string;
  readonly refs: readonly CognitionTargetSpanRef[];
  readonly refsById: ReadonlyMap<string, CognitionTargetSpanRef>;
  readonly interpretations: readonly CognitionInterpretationRecord[];
  readonly dependencies: CognitionDependencies;
  readonly admission: CognitionAdmissionPolicy;
  readonly provenance: CognitionSourceProvenancePolicy;
}): void {
  const { claimToken, operation, commandId, refs, refsById, interpretations, dependencies, admission, provenance } = input;
  const interpretation = interpretations.length === 1 ? interpretations[0] : undefined;
  const standard = interpretation?.judgmentStandard;
  if (interpretation === undefined || interpretation.proposedType !== 'UserDecision' || standard == null) throw new CognitionStateCorrupt();
  const citedSpanIds = [...new Set(interpretation.targetSpanIds)];
  if (citedSpanIds.length !== interpretation.targetSpanIds.length || citedSpanIds.some((spanId) => !refsById.has(spanId))) {
    throw new CognitionStateCorrupt();
  }
  const influence = interpretation.proposedAllowedInfluence.filter((entry) => TYPE_ALLOWED_INFLUENCE.UserDecision.includes(entry));
  if (influence.length === 0) throw new CognitionStateCorrupt();
  const now = Date.now();
  dependencies.repository.transact(() => {
    const current = dependencies.repository.getOperation(operation.operationId);
    if (current === null || current.claimToken !== claimToken || current.state !== 'applying') return;
    if (provenance.barrierTripped(refs, current.observedDeletionGeneration)) {
      admission.transitionTerminalLocked(current, claimToken, commandId, {
        state: 'discarded_deleted_generation',
        finalResult: 'REFUSED',
        detailCode: 'DISCARDED_DELETED_GENERATION',
      });
      return;
    }
    const bundle = dependencies.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'EXPLICIT_COMMAND', evidenceSpanIds: citedSpanIds });
    if (bundle.spans.length !== citedSpanIds.length || bundle.spans.some((span) => !span.eligibleForCognition)) {
      admission.transitionTerminalLocked(current, claimToken, commandId, {
        state: 'failed',
        finalResult: 'FAILED',
        detailCode: 'COGNITION_EVIDENCE_VANISHED',
      });
      return;
    }
    if (
      JSON.stringify(standard.payload.applicability) !== JSON.stringify(interpretation.applicability) ||
      standard.applicabilityEvidenceSpanIds.some((spanId) => !citedSpanIds.includes(spanId))
    )
      throw new CognitionStateCorrupt();
    const author = standard.authorEvidenceSpanId === null ? null : (bundle.spans.find((span) => span.evidenceSpanId === standard.authorEvidenceSpanId) ?? null);
    if (
      standard.authorEvidenceSpanId !== null &&
      (author === null || author.role !== 'USER' || !normalizeStatementText(author.quote).includes(normalizeStatementText(interpretation.statement)))
    )
      throw new CognitionStateCorrupt();
    const projection = dependencies.sourceEvidence.evidenceProvenance(citedSpanIds);
    const decisionEpisodeCount = new Set(projection.items.map((item) => item.decisionEpisodeKey)).size;
    const provenanceGroupCount = new Set(projection.items.flatMap((item) => (item.provenanceGroupKey === null ? [] : [item.provenanceGroupKey]))).size;
    const reasonCode =
      author === null
        ? 'JUDGMENT_STANDARD_NO_EXACT_USER_NORM'
        : decisionEpisodeCount < 3 || provenanceGroupCount < 2
          ? 'JUDGMENT_STANDARD_PROVENANCE_GATE_INSUFFICIENT'
          : 'JUDGMENT_STANDARD_DIRECT_SIGNALS_NOT_AVAILABLE';
    const candidate: AdmittedInterpretation = {
      interpretation,
      citedSpanIds,
      citedRevisionIds: [...new Set(citedSpanIds.map((spanId) => refsById.get(spanId)!.sourceRevisionId))],
      influence,
    };
    admission.deferWorkshopProposal(current, candidate, now, {
      reasonCode,
      decisionEpisodeCount,
      provenanceGroupCount,
      groupProjectionGeneration: projection.groupProjectionGeneration,
      sourceCutDigest: projection.sourceCutDigest,
    });
    admission.recordExplicitSegments(
      citedSpanIds.map((spanId) => refsById.get(spanId)!),
      operation.operationId,
      now,
      { kind: 'EXPLICIT_HANDLED', committedCognitionIds: [], reinforcedCognitionIds: [], reviewCandidateCount: 1 },
    );
    admission.transitionTerminalLocked(current, claimToken, commandId, {
      state: 'completed',
      finalResult: 'SAVED_WITH_LIMITS',
      detailCode: 'JUDGMENT_STANDARD_PROPOSAL_DEFERRED',
    });
  });
}
