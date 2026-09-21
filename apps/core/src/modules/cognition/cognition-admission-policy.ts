import { randomUUID } from 'node:crypto';
import type { EvidenceBundle } from '../source-evidence/source-evidence-contract.js';
import {
  CognitionModelEvidenceTimeSchema,
  CognitionInterpretationBatchSchema,
  cognitionJudgmentStandardBatchIssue,
  CognitionModelPermanentFailure,
  type CognitionModelCandidateRevision,
  type CognitionInterpretationBatch,
  type CognitionModelRequest,
  type CognitionModelSpanRole,
} from './cognition-model-port.js';
import { temporalValidityEquals } from './cognition-domain-contract.js';
import type { CognitionAdmissionReasonCode } from './cognition-domain-contract.js';
import { applySemanticMerge, commitCognitionProposal } from './cognition-admission-commit.js';
import {
  COGNITION_AUTOMATIC_WINDOW_PRIORITY,
  COGNITION_MANUAL_FILE_PRIORITY,
  CognitionStateCorrupt,
  SOURCE_ROLE_ALLOWED_TYPES,
  TYPE_ALLOWED_INFLUENCE,
  distillationSubjectKey,
  type CognitionTargetSpanRef,
  type DistillationSubjectRef,
} from './cognition-contract.js';
import type {
  CognitionCommandRecord,
  CognitionInterpretationRecord,
  CognitionOperationRecord,
  CognitionRevisionHeadRecord,
  DistillationStateRecord,
} from './cognition-persistence-contract.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import { recordModelFailureHole } from './cognition-failure-coverage.js';
import { applicabilityEquals } from './cognition-relation-policy.js';
import type { CognitionSourceProvenancePolicy } from './cognition-source-provenance-policy.js';
import {
  CognitionHeadConflict,
  CognitionClaimLost,
  USER_CONFIRMATION_REQUIRED_TYPES,
  cognitionProposalIdentity,
  digestOfStatement,
  type AdmittedInterpretation,
  type ProposalDecision,
  type ProposalDecisionReinforced,
  type ProposalDecisionMerged,
  type TerminalFinalization,
  type CognitionOrchestrationOwnerPort,
} from './cognition-orchestration-internals.js';
import { judgmentStandardPayloadDigest, judgmentStandardProposalSemanticDigest } from './judgment-standard-digest.js';

export interface JudgmentStandardProposalAssessment {
  readonly reasonCode:
    | 'JUDGMENT_STANDARD_NO_EXACT_USER_NORM'
    | 'JUDGMENT_STANDARD_PROVENANCE_GATE_INSUFFICIENT'
    | 'JUDGMENT_STANDARD_DIRECT_SIGNALS_NOT_AVAILABLE';
  readonly decisionEpisodeCount: number;
  readonly provenanceGroupCount: number;
  readonly groupProjectionGeneration: number;
  readonly sourceCutDigest: string;
}

export class CognitionAdmissionPolicy {
  constructor(
    private readonly dependencies: CognitionDependencies,
    private readonly owner: CognitionOrchestrationOwnerPort,
    private readonly provenance: CognitionSourceProvenancePolicy,
  ) {}

  private get repository() {
    return this.dependencies.repository;
  }

  admitAutomaticInterpretations(
    interpretations: readonly CognitionInterpretationRecord[],
    refsById: ReadonlyMap<string, CognitionTargetSpanRef>,
    spanRoles: ReadonlyMap<string, keyof typeof SOURCE_ROLE_ALLOWED_TYPES>,
  ): { admitted: AdmittedInterpretation[]; workshop: AdmittedInterpretation[]; skipped: number } {
    const admitted: AdmittedInterpretation[] = [];
    const workshop: AdmittedInterpretation[] = [];
    let skipped = 0;
    for (const interpretation of interpretations) {
      const cited = interpretation.targetSpanIds.filter((spanId) => refsById.has(spanId));
      if (cited.length !== interpretation.targetSpanIds.length) {
        throw new CognitionStateCorrupt();
      }
      const citedRoles = new Set(
        cited.map((spanId) => {
          const role = spanRoles.get(spanId);
          if (role === undefined) {
            throw new CognitionStateCorrupt();
          }
          return role;
        }),
      );
      if (![...citedRoles].every((role) => SOURCE_ROLE_ALLOWED_TYPES[role].includes(interpretation.proposedType))) {
        skipped += 1;
        continue;
      }
      const influence = interpretation.proposedAllowedInfluence.filter((entry) => TYPE_ALLOWED_INFLUENCE[interpretation.proposedType].includes(entry));
      if (influence.length === 0) {
        skipped += 1;
        continue;
      }
      const candidate = {
        interpretation,
        citedSpanIds: cited,
        citedRevisionIds: [...new Set(cited.map((spanId) => refsById.get(spanId)?.sourceRevisionId ?? ''))],
        influence,
      } satisfies AdmittedInterpretation;
      if (interpretation.proposedType === 'ProcedureHypothesis') {
        workshop.push(candidate);
        continue;
      }
      if (interpretation.uncertainty > 0.25) {
        skipped += 1;
        continue;
      }
      if (USER_CONFIRMATION_REQUIRED_TYPES.includes(interpretation.proposedType as never) && ![...citedRoles].includes('USER')) {
        // Agent-generated content becomes a user type only with an explicit
        // user confirmation; an automatic window is not one.
        skipped += 1;
        continue;
      }
      admitted.push(candidate);
    }
    return { admitted, workshop, skipped };
  }

  /** Persist a Workshop-only proposal and its terminal admission trace. */
  deferWorkshopProposal(
    operation: CognitionOperationRecord,
    candidate: AdmittedInterpretation,
    nowMs: number,
    standardAssessment: JudgmentStandardProposalAssessment | null = null,
  ): string {
    const standard = candidate.interpretation.judgmentStandard ?? null;
    if ((standard === null) !== (standardAssessment === null)) throw new CognitionStateCorrupt();
    const standardPayloadDigest = standard === null ? null : judgmentStandardPayloadDigest(standard.payload);
    const standardSemanticDigest = standard === null ? null : judgmentStandardProposalSemanticDigest(standard);
    const identity = cognitionProposalIdentity({
      sourceRevisionIds: candidate.citedRevisionIds,
      evidenceSpanIds: candidate.citedSpanIds,
      statement: candidate.interpretation.statement,
      type: candidate.interpretation.proposedType,
      applicability: candidate.interpretation.applicability,
      temporalValidity: candidate.interpretation.temporalValidity,
      semanticDigest: standardSemanticDigest,
    });
    const existing = this.repository.findProposalByIdentity(identity);
    const proposalId = existing?.proposalId ?? randomUUID();
    if (existing === null) {
      this.repository.insertProposal({
        proposalId,
        proposalIdentity: identity,
        operationId: operation.operationId,
        interpretationId: candidate.interpretation.interpretationId,
        canonicalStatement: candidate.interpretation.statement,
        statementDigest: digestOfStatement(candidate.interpretation.statement),
        type: candidate.interpretation.proposedType,
        applicability: candidate.interpretation.applicability,
        effectiveAllowedInfluence: [...candidate.influence],
        temporalValidity: candidate.interpretation.temporalValidity,
        uncertainty: candidate.interpretation.uncertainty,
        assertionStatus: candidate.interpretation.assertionStatus,
        disposition: 'DEFERRED',
        cognitionId: null,
        createdAtMs: nowMs,
      });
      if (standard !== null && standardAssessment !== null) {
        this.repository.insertJudgmentStandardProposalPayload({
          proposalId,
          payload: standard.payload,
          authorEvidenceSpanId: standard.authorEvidenceSpanId,
          applicabilityEvidenceSpanIds: standard.applicabilityEvidenceSpanIds,
          decisionEpisodeCount: standardAssessment.decisionEpisodeCount,
          provenanceGroupCount: standardAssessment.provenanceGroupCount,
          groupProjectionGeneration: standardAssessment.groupProjectionGeneration,
          sourceCutDigest: standardAssessment.sourceCutDigest,
          createdAtMs: nowMs,
        });
      }
    } else if (standardPayloadDigest !== null && this.repository.judgmentStandardProposalPayloadDigest(proposalId) !== standardPayloadDigest) {
      throw new CognitionStateCorrupt();
    }
    const admissionDecisionId = randomUUID();
    const reasonCode: CognitionAdmissionReasonCode =
      existing === null ? (standardAssessment?.reasonCode ?? 'WORKSHOP_REVIEW_REQUIRED') : 'DUPLICATE_PROPOSAL_IDENTITY';
    this.repository.insertAdmissionDecision({
      admissionDecisionId,
      operationId: operation.operationId,
      proposalId,
      decision: existing === null ? 'DEFERRED' : 'DUPLICATE',
      reasonCode,
      explanation: null,
      resultCognitionId: existing?.cognitionId ?? null,
      resultRevisionId: null,
      createdAtMs: nowMs,
    });
    if (existing === null) {
      this.repository.attachProposalAdmissionDecision(proposalId, admissionDecisionId);
    }
    for (const relation of standard === null ? [] : candidate.interpretation.relationJudgments) {
      if (relation.kind === 'SAME') throw new CognitionStateCorrupt();
      this.repository.insertRelationCandidate({
        candidateId: randomUUID(),
        interpretationId: candidate.interpretation.interpretationId,
        operationId: operation.operationId,
        fromProposalId: proposalId,
        fromCognitionId: null,
        fromRevisionId: null,
        toRevisionId: relation.revisionId,
        relationType: relation.kind,
        confidence: relation.confidence,
        explanation: relation.explanation,
        state: 'PROPOSED',
        decisionReasonCode: reasonCode,
        createdAtMs: nowMs,
      });
    }
    return proposalId;
  }

  /** Applies one decision atomically; the head moves by CAS. */
  applyProposalDecision(
    operation: CognitionOperationRecord,
    decision: ProposalDecision,
    nowMs: number,
    rebaseBudget: { spent: number; max: number },
  ): string | null {
    if (decision.outcome === 'NO_CHANGE') {
      return null;
    }
    if (decision.outcome === 'REINFORCED') {
      return this.applyReinforcementDecision(operation, decision, nowMs, rebaseBudget);
    }
    if (decision.outcome === 'MERGED') {
      return this.applyMergeDecision(operation, decision, nowMs);
    }
    const finalType = decision.admitted.interpretation.proposedType;
    if (finalType === 'ProcedureHypothesis') throw new CognitionStateCorrupt();
    const basisRefs = [...decision.basisRefs.values()];
    const identity = cognitionProposalIdentity({
      sourceRevisionIds: [...decision.citedRevisionIds],
      evidenceSpanIds: basisRefs.map((ref) => ref.evidenceSpanId),
      statement: decision.admitted.interpretation.statement,
      type: finalType,
      applicability: decision.admitted.interpretation.applicability,
      temporalValidity: decision.admitted.interpretation.temporalValidity,
    });
    this.dependencies.repository.insertCognitionWithFirstRevision({
      cognitionId: decision.cognitionId,
      revisionId: decision.revisionId,
      statement: decision.admitted.interpretation.statement,
      type: finalType,
      applicability: decision.admitted.interpretation.applicability,
      allowedInfluence: [...decision.admitted.influence],
      temporalValidity: decision.admitted.interpretation.temporalValidity,
      uncertainty: decision.admitted.interpretation.uncertainty,
      assertion: decision.assertion,
      createdByOperationId: operation.operationId,
      basisSpanRefs: basisRefs.map((ref, ordinal) => ({ ...ref, ordinal })),
      createdAtMs: nowMs,
    });
    const proposalId = commitCognitionProposal({
      repository: this.dependencies.repository,
      identity,
      existing: decision.existingProposal,
      admitted: decision.admitted,
      operationId: operation.operationId,
      cognitionId: decision.cognitionId,
      nowMs,
    });
    const admissionDecisionId = randomUUID();
    this.dependencies.repository.insertAdmissionDecision({
      admissionDecisionId,
      operationId: operation.operationId,
      proposalId,
      decision: 'ACCEPT',
      reasonCode: 'ADMITTED_NEW_COGNITION',
      explanation: null,
      resultCognitionId: decision.cognitionId,
      resultRevisionId: decision.revisionId,
      createdAtMs: nowMs,
    });
    this.dependencies.repository.attachProposalAdmissionDecision(proposalId, admissionDecisionId);
    for (const candidate of decision.relationCandidates) {
      this.dependencies.repository.insertRelationCandidate({
        candidateId: candidate.candidateId,
        interpretationId: decision.admitted.interpretation.interpretationId,
        operationId: operation.operationId,
        fromProposalId: proposalId,
        fromCognitionId: decision.cognitionId,
        fromRevisionId: decision.revisionId,
        toRevisionId: candidate.relatedRevisionId,
        relationType: candidate.kind,
        confidence: candidate.confidence,
        explanation: candidate.explanation,
        state: candidate.admitted ? 'PROPOSED' : 'REJECTED',
        decisionReasonCode: candidate.rejectionReasonCode,
        createdAtMs: nowMs,
      });
    }
    // An admitted candidate lands as one revision-bound relation alongside
    // the new cognition. Admission remains the only final-decision owner.
    for (const candidate of decision.relationCandidates.filter((entry) => entry.admitted)) {
      const relationId = randomUUID();
      this.dependencies.repository.insertSemanticRelation({
        relationId,
        fromRevisionId: decision.revisionId,
        toRevisionId: candidate.relatedRevisionId,
        relation: candidate.kind,
        explanation: candidate.explanation,
        admissionDecisionId,
        createdByOperationId: operation.operationId,
        createdAtMs: nowMs,
      });
      this.dependencies.repository.acceptRelationCandidate({
        candidateId: candidate.candidateId,
        fromProposalId: proposalId,
        fromCognitionId: decision.cognitionId,
        fromRevisionId: decision.revisionId,
        admissionDecisionId,
        relationId,
        updatedAtMs: nowMs,
      });
    }
    this.dependencies.lexicalReceipts.recordProjectionWork({
      revisionId: decision.revisionId,
      cognitionId: decision.cognitionId,
      supersedesRevisionId: null,
      createdAtMs: nowMs,
    });
    return decision.revisionId;
  }

  private applyMergeDecision(operation: CognitionOperationRecord, decision: ProposalDecisionMerged, nowMs: number): string {
    return applySemanticMerge({ dependencies: this.dependencies, operation, decision, nowMs });
  }

  /** Rebase a moved head only while it still converges; otherwise surface a CAS conflict. */
  private applyReinforcementDecision(
    operation: CognitionOperationRecord,
    decision: ProposalDecisionReinforced,
    nowMs: number,
    rebaseBudget: { spent: number; max: number },
  ): string {
    const expectedStatementDigest = digestOfStatement(decision.head.statement);
    let head = decision.head;
    let mergedBasisRefs = decision.mergedBasisRefs;
    let successorRevisionId = decision.successorRevisionId;
    for (;;) {
      const current = this.dependencies.repository.getCurrentHead(decision.cognitionId);
      if (current !== null && current.revisionId === head.revisionId) {
        this.dependencies.repository.insertRevisionSuccessor({
          revisionId: successorRevisionId,
          cognitionId: head.cognitionId,
          revisionNo: head.revisionNo + 1,
          statement: head.statement,
          type: head.type,
          applicability: head.applicability,
          allowedInfluence: head.allowedInfluence,
          temporalValidity: head.temporalValidity,
          uncertainty: head.uncertainty,
          // An explicit confirmation upgrades an auto-derived head to a
          // confirmation revision on the same cognition; anything else keeps
          // the head's own assertion.
          assertion: decision.inputAssertion === 'USER_CONFIRMED' && head.assertion === 'AUTO_DERIVED' ? 'USER_CONFIRMED' : head.assertion,
          createdByOperationId: operation.operationId,
          parentRevisionId: head.revisionId,
          parentRelation: 'REVISES',
          revisionLifecycle: 'ACTIVE',
          basisSpanRefs: mergedBasisRefs.map((ref, ordinal) => ({ ...ref, ordinal })),
          createdAtMs: nowMs,
        });
        if (!this.dependencies.repository.compareAndSwapHead(decision.cognitionId, head.revisionId, successorRevisionId)) {
          // Unreachable inside one transaction (the probe above read the same
          // head); kept as the honest guard against a moved head.
          throw new CognitionHeadConflict();
        }
        const proposalId = commitCognitionProposal({
          repository: this.dependencies.repository,
          identity: decision.identity,
          existing: decision.existingProposal,
          admitted: decision.admitted,
          operationId: operation.operationId,
          cognitionId: decision.cognitionId,
          nowMs,
        });
        const admissionDecisionId = randomUUID();
        this.dependencies.repository.insertAdmissionDecision({
          admissionDecisionId,
          operationId: operation.operationId,
          proposalId,
          decision: 'MERGE',
          reasonCode: 'REINFORCED_CURRENT_HEAD',
          explanation: null,
          resultCognitionId: decision.cognitionId,
          resultRevisionId: successorRevisionId,
          createdAtMs: nowMs,
        });
        this.dependencies.repository.attachProposalAdmissionDecision(proposalId, admissionDecisionId);
        this.dependencies.lexicalReceipts.recordProjectionWork({
          revisionId: successorRevisionId,
          cognitionId: decision.cognitionId,
          supersedesRevisionId: head.revisionId,
          createdAtMs: nowMs,
        });
        return successorRevisionId;
      }
      // The head moved: rebase semantically or conflict out.
      if (rebaseBudget.spent >= rebaseBudget.max) {
        throw new CognitionHeadConflict();
      }
      rebaseBudget.spent += 1;
      if (
        current === null ||
        current.lifecycle !== 'ACTIVE' ||
        current.deleted ||
        digestOfStatement(current.statement) !== expectedStatementDigest ||
        !applicabilityEquals(current.applicability, decision.admitted.interpretation.applicability) ||
        !temporalValidityEquals(current.temporalValidity, decision.admitted.interpretation.temporalValidity)
      ) {
        throw new CognitionHeadConflict();
      }
      const currentBasis = this.dependencies.repository.listRevisionBasisRefs(current.revisionId);
      const currentRefs = this.provenance.resolve(currentBasis);
      if (currentRefs.length !== currentBasis.length || this.provenance.barrierTripped(currentRefs, 0)) {
        throw new CognitionHeadConflict();
      }
      const merged = new Map<string, CognitionTargetSpanRef>();
      for (const ref of currentRefs) {
        merged.set(ref.evidenceSpanId, ref);
      }
      for (const spanId of decision.admitted.citedSpanIds) {
        const ref = merged.get(spanId);
        if (ref === undefined) {
          const source = decision.mergedBasisRefs.find((candidate) => candidate.evidenceSpanId === spanId);
          if (source === undefined) {
            throw new CognitionStateCorrupt();
          }
          merged.set(spanId, source);
        }
      }
      head = current;
      mergedBasisRefs = [...merged.values()];
      successorRevisionId = randomUUID();
    }
  }

  /**
   * EXPLICIT segments: the handled target is recorded per durable subject as
   * a non-contiguous segment. The AUTOMATIC cursor never moves here, and the
   * later automatic window converges through the same proposal identity.
   */
  recordExplicitSegments(
    refs: readonly CognitionTargetSpanRef[],
    operationId: string,
    nowMs: number,
    result: import('./cognition-persistence-contract.js').ExplicitCoverageResult,
  ): void {
    interface Group {
      readonly ref: DistillationSubjectRef;
      readonly spans: string[];
      readonly revisions: Set<string>;
      readonly seqs: number[];
    }
    const groups = new Map<string, Group>();
    for (const ref of refs) {
      const context = this.dependencies.sourceEvidence.distillationSubjectForRevision(ref.sourceRevisionId);
      if (context === null) {
        continue;
      }
      const subjectRef: DistillationSubjectRef =
        context.sourceKind === 'AGENT_CONVERSATION'
          ? {
              kind: 'CONVERSATION_STREAM',
              agentRegistrationId: context.agentRegistrationId,
              connectorInstallationId: context.connectorInstallationId,
              nativeSessionId: context.nativeSessionId,
            }
          : {
              kind: 'FILE_DISTILLATION',
              sourceRevisionId: ref.sourceRevisionId,
            };
      const key = distillationSubjectKey(subjectRef);
      const group = groups.get(key) ?? {
        ref: subjectRef,
        spans: [],
        revisions: new Set<string>(),
        seqs: [],
      };
      group.spans.push(ref.evidenceSpanId);
      group.revisions.add(ref.sourceRevisionId);
      group.seqs.push(context.acceptanceSeq);
      groups.set(key, group);
    }
    for (const [subjectKey, group] of groups) {
      this.owner.ensureSubject(group.ref);
      this.repository.insertCoverageSegment({
        segmentId: randomUUID(),
        subjectKey,
        episodeId: null,
        contractVersion: 'P2_EXPLICIT_V1',
        channel: 'EXPLICIT',
        kind: 'COVERED',
        startSeq: Math.min(...group.seqs),
        endSeq: Math.max(...group.seqs),
        scanThroughSeq: Math.max(...group.seqs),
        partialThroughOrdinal: 0,
        sourceRevisionRefs: [...group.revisions],
        evidenceSpanRefs: group.spans,
        overlapRevisionRefs: null,
        windowStatus: 'COVERED',
        windowResult: result,
        boundaryReview: null,
        revisitTrigger: null,
        gapCode: null,
        operationId,
        createdAtMs: nowMs,
      });
    }
  }

  /** The canonical full-body unit of one stream revision. */
  headVisible(head: CognitionRevisionHeadRecord): boolean {
    return head.lifecycle === 'ACTIVE' && head.isCurrentHead;
  }

  /** Stale lexical index before the model call: bounded retry, no burned round. */
  deferInterpretForStaleLexicalIndex(operation: CognitionOperationRecord, claimToken: string): void {
    const attempts = operation.retryCount + 1;
    if (attempts >= this.dependencies.retryPolicy.maxAttempts) {
      const terminated = this.terminate(operation, claimToken, {
        state: 'failed',
        finalResult: 'FAILED',
        detailCode: 'COGNITION_LEXICAL_INDEX_STALE',
      });
      if (!terminated) return;
      this.dependencies.onTerminalFailure?.({
        operationId: operation.operationId,
        errorCode: 'COGNITION_LEXICAL_INDEX_STALE',
        attempts,
      });
      return;
    }
    this.dependencies.repository.transitionOperation(operation.operationId, claimToken, {
      state: 'retry_pending',
      retryCount: attempts,
      nextRunAtMs: Date.now() + this.dependencies.retryPolicy.delayMs(attempts, operation.operationId),
      lastErrorCode: 'COGNITION_LEXICAL_INDEX_STALE',
      releaseClaim: true,
    });
  }

  /**
   * Every model port is an untrusted producer, including a future local or
   * vendor-specific implementation that bypasses the OpenAI adapter. Validate
   * the complete portable contract at the Cognition owner before recording a
   * model call or any `cg_*` fact; the adapter's earlier validation is a
   * latency optimisation, never the authority boundary.
   */
  validateModelBatch(rawBatch: unknown, request: CognitionModelRequest, attemptsUsed: number): CognitionInterpretationBatch {
    const parsed = CognitionInterpretationBatchSchema.safeParse(rawBatch);
    if (!parsed.success) {
      throw new CognitionModelPermanentFailure('MODEL_OUTPUT_INVALID', 'the model port returned an invalid interpretation batch', null, attemptsUsed);
    }
    const spanWindow = new Set(request.spans.map((span) => span.spanId));
    const revisionWindow = new Set(request.spans.map((span) => span.sourceRevisionId));
    const candidateWindow = new Set(request.candidateRevisions.map((candidate) => candidate.revisionId));
    const typeWindow = new Set(request.allowedTypes);
    const content = parsed.data.windowContentResult ?? null;
    const boundary = parsed.data.windowBoundaryReview ?? null;
    const consolidation = parsed.data.consolidationJudgment ?? null;
    const automatic = request.triggerKind === 'AUTOMATIC_WINDOW';
    const consolidating = request.triggerKind === 'CONSOLIDATION';
    const boundaryExpected = request.windowBoundaryConstraint !== undefined;
    const waiting = boundary?.decision === 'WAIT_FOR_CONTEXT';
    const judgmentStandardIssue = cognitionJudgmentStandardBatchIssue(parsed.data, request);
    if (
      judgmentStandardIssue !== null ||
      automatic !== (content !== null) ||
      consolidating !== (consolidation !== null) ||
      boundaryExpected !== (boundary !== null) ||
      (!automatic && !consolidating && parsed.data.interpretations.length === 0) ||
      (consolidating && (consolidation?.decision === 'PROPOSE') !== parsed.data.interpretations.length > 0) ||
      (request.windowBoundaryConstraint === 'MUST_KEEP_OPEN' && boundary?.decision !== 'KEEP_OPEN') ||
      (boundary !== null && boundary.openClaimSpanIds.some((spanId) => !spanWindow.has(spanId))) ||
      (content !== null && (content.kind === 'PROPOSED') !== parsed.data.interpretations.length > 0) ||
      (boundary === null && content?.kind === 'DEFERRED') ||
      (boundary !== null && waiting !== (content?.kind === 'DEFERRED')) ||
      (content?.kind === 'DEFERRED' && content.revisitTrigger !== boundary?.revisitTrigger)
    ) {
      throw new CognitionModelPermanentFailure(
        'MODEL_OUTPUT_INVALID',
        `the model port returned a batch inconsistent with its request: ${judgmentStandardIssue ?? 'window-review'}`,
        null,
        attemptsUsed,
      );
    }
    const claimedMergeParents = new Set<string>();
    for (const interpretation of parsed.data.interpretations) {
      const sameCount = interpretation.relations.filter((relation) => relation.kind === 'SAME').length;
      const overlapsMerge = sameCount > 1 && interpretation.relations.some((relation) => claimedMergeParents.has(relation.revisionId));
      if (
        !typeWindow.has(interpretation.type) ||
        interpretation.targetSpanIds.some((spanId) => !spanWindow.has(spanId)) ||
        interpretation.sourceRevisionIds.some((revisionId) => !revisionWindow.has(revisionId)) ||
        interpretation.relations.some((relation) => !candidateWindow.has(relation.revisionId)) ||
        (sameCount > 0 && sameCount !== interpretation.relations.length) ||
        (sameCount > 1 && !consolidating) ||
        overlapsMerge
      ) {
        throw new CognitionModelPermanentFailure(
          'MODEL_OUTPUT_INVALID',
          'the model port referenced a value outside its authorized request window',
          null,
          attemptsUsed,
        );
      }
      if (sameCount > 1) {
        for (const relation of interpretation.relations) {
          claimedMergeParents.add(relation.revisionId);
        }
      }
    }
    return parsed.data;
  }

  buildModelRequest(
    command: CognitionCommandRecord | null,
    operation: CognitionOperationRecord,
    bundle: EvidenceBundle,
    round: number,
    candidates: readonly CognitionModelCandidateRevision[],
  ): CognitionModelRequest {
    const sourceAllowedTypes = [...new Set(bundle.spans.flatMap((span) => [...SOURCE_ROLE_ALLOWED_TYPES[span.role]]))];
    const cut = operation.operationKind === 'CONSOLIDATION' ? this.dependencies.repository.getConsolidationCut(operation.operationId) : null;
    if (operation.operationKind === 'CONSOLIDATION' && cut === null) {
      throw new CognitionStateCorrupt();
    }
    const influenceCaps = Object.fromEntries(
      Object.entries(TYPE_ALLOWED_INFLUENCE).map(([type, values]) => [
        type,
        cut === null ? values : values.filter((value) => cut.allowedInfluence.includes(value)),
      ]),
    ) as typeof TYPE_ALLOWED_INFLUENCE;
    const allowedTypes =
      operation.modelPurpose === 'JUDGMENT_STANDARD_EXTRACTION'
        ? (['UserDecision'] as const)
        : sourceAllowedTypes.filter((type) => influenceCaps[type].length > 0);
    return {
      requestId: `${operation.operationId}:${round}`,
      modelPurpose: operation.modelPurpose,
      referenceTimeMs: operation.createdAtMs,
      triggerKind:
        operation.operationKind === 'CONSOLIDATION' ? 'CONSOLIDATION' : operation.triggerKind === 'AUTOMATIC_WINDOW' ? 'AUTOMATIC_WINDOW' : 'EXPLICIT_COMMAND',
      spans: bundle.spans.map((span) => {
        const role = this.modelRoleFor(span.role);
        if (role === null) {
          // Resolution already rejects these spans; reaching this is corrupt.
          throw new CognitionStateCorrupt();
        }
        const evidenceTime = CognitionModelEvidenceTimeSchema.safeParse({
          occurredAtMs: span.occurredAtMs,
          capturedAtMs: span.capturedAtMs,
          receivedAtMs: span.receivedAtMs,
        });
        if (!evidenceTime.success) throw new CognitionStateCorrupt();
        return {
          spanId: span.evidenceSpanId,
          sourceRevisionId: span.sourceRevisionId,
          role,
          evidenceTime: evidenceTime.data,
          bodyText: span.quote,
        };
      }),
      candidateRevisions: [...candidates],
      allowedTypes,
      allowedInfluenceCaps: influenceCaps,
      windowBoundaryConstraint:
        operation.triggerKind === 'AUTOMATIC_WINDOW' && operation.windowPlan !== null && operation.windowPlan.episodeId !== null
          ? operation.windowPlan?.boundaryCloseAllowed === true
            ? 'MAY_CLOSE'
            : 'MUST_KEEP_OPEN'
          : undefined,
      explicitCommand:
        command === null
          ? undefined
          : {
              operation: command.kind as 'REMEMBER' | 'DISTILL',
              commandText: command.commandText,
            },
      consolidationRevisionIds: cut?.inputRevisionIds,
    };
  }

  /** The durable subject of an automatic trigger (corrupt for explicit work). */
  subjectOf(operation: CognitionOperationRecord): DistillationStateRecord {
    if (operation.subjectKey === null) {
      throw new CognitionStateCorrupt();
    }
    const state = this.dependencies.repository.getDistillationState(operation.subjectKey);
    if (state === null) {
      throw new CognitionStateCorrupt();
    }
    return state;
  }

  modelRoleFor(role: keyof typeof SOURCE_ROLE_ALLOWED_TYPES): CognitionModelSpanRole {
    return role;
  }

  requireCommand(operationId: string): CognitionCommandRecord {
    const command = this.dependencies.repository.findCommandByOperationId(operationId);
    if (command === null) {
      throw new CognitionStateCorrupt();
    }
    return command;
  }

  /** Terminal transition + command finalization in the caller's transaction. */
  transitionTerminalLocked(operation: CognitionOperationRecord, claimToken: string, commandId: string | null, finalization: TerminalFinalization): void {
    const now = Date.now();
    const transitioned = this.dependencies.repository.transitionOperation(operation.operationId, claimToken, {
      state: finalization.state,
      failureCode: finalization.state === 'completed' ? null : finalization.detailCode,
      resultRevisionId: finalization.resultRevisionId ?? null,
      terminalAtMs: now,
      nextRunAtMs: null,
      waitingDeadlineMs: null,
      releaseClaim: true,
    });
    if (!transitioned) throw new CognitionClaimLost();
    // Automatic coverage work has no explicit command to finalize.
    if (commandId !== null) {
      this.dependencies.repository.finalizeCommand(commandId, {
        finalResult: finalization.finalResult,
        finalCognitionId: finalization.cognitionId ?? null,
        finalDetailCode: finalization.detailCode,
        finalizedAtMs: now,
      });
    }
  }

  terminate(operation: CognitionOperationRecord, claimToken: string, finalization: TerminalFinalization): boolean {
    return this.dependencies.repository.transact(() => {
      const current = this.repository.getOperation(operation.operationId);
      if (current?.claimToken !== claimToken) return false;
      const command = this.dependencies.repository.findCommandByOperationId(operation.operationId);
      this.transitionTerminalLocked(current, claimToken, command?.commandId ?? null, finalization);
      const continueAutomatic =
        finalization.state === 'failed' && current.triggerKind === 'AUTOMATIC_WINDOW' && current.subjectKey !== null && current.windowPlan !== null;
      if (continueAutomatic) {
        // A model/structural failure of a planned window becomes a HOLE; the
        // contiguous cursor never advances past it, while later ranges keep
        // moving from the immutable scan frontier.
        recordModelFailureHole(this.repository, current);
        this.owner.insertAutomaticOperation(
          current.subjectKey!,
          current.sourceRevisionId === null ? COGNITION_AUTOMATIC_WINDOW_PRIORITY : COGNITION_MANUAL_FILE_PRIORITY,
          current.sourceRevisionId,
        );
      }
      return true;
    });
  }
}
