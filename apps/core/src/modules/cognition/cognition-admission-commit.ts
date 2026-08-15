import { randomUUID } from 'node:crypto';
import { CognitionStateCorrupt } from './cognition-contract.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import type { CognitionType } from './cognition-domain-contract.js';
import type {
  AdmittedInterpretation,
  ProposalDecisionMerged,
} from './cognition-orchestration-internals.js';
import { digestOfStatement } from './cognition-orchestration-internals.js';
import type {
  CognitionOperationRecord,
  CognitionProposalRecord,
  CognitionRepository,
} from './cognition-persistence-contract.js';

/** Converges one admitted identity through the existing Proposal owner. */
export function commitCognitionProposal(input: {
  readonly repository: CognitionRepository;
  readonly identity: string;
  readonly existing: CognitionProposalRecord | null;
  readonly admitted: AdmittedInterpretation;
  readonly operationId: string;
  readonly cognitionId: string;
  readonly nowMs: number;
}): string {
  if (input.existing !== null) {
    input.repository.commitExistingProposal(
      input.existing.proposalId,
      input.cognitionId,
      input.nowMs,
    );
    return input.existing.proposalId;
  }
  const proposalId = randomUUID();
  input.repository.insertProposal({
    proposalId,
    proposalIdentity: input.identity,
    operationId: input.operationId,
    interpretationId: input.admitted.interpretation.interpretationId,
    canonicalStatement: input.admitted.interpretation.statement,
    statementDigest: digestOfStatement(input.admitted.interpretation.statement),
    type: input.admitted.interpretation.proposedType,
    applicability: input.admitted.interpretation.applicability,
    effectiveAllowedInfluence: [...input.admitted.influence],
    temporalValidity: input.admitted.interpretation.temporalValidity,
    uncertainty: input.admitted.interpretation.uncertainty,
    assertionStatus: input.admitted.interpretation.assertionStatus,
    disposition: 'COMMITTED',
    cognitionId: input.cognitionId,
    createdAtMs: input.nowMs,
  });
  return proposalId;
}

/** One atomic multi-head commit through lineage, Proposal and Admission owners. */
export function applySemanticMerge(input: {
  readonly dependencies: CognitionDependencies;
  readonly operation: CognitionOperationRecord;
  readonly decision: ProposalDecisionMerged;
  readonly nowMs: number;
}): string {
  const { dependencies, operation, decision, nowMs } = input;
  const primary = decision.parents[0];
  if (primary === undefined) throw new CognitionStateCorrupt();
  dependencies.repository.commitMultiHeadMerge({
    revisionId: decision.successorRevisionId,
    cognitionId: decision.cognitionId,
    revisionNo: primary.revisionNo + 1,
    statement: decision.admitted.interpretation.statement,
    type: decision.admitted.interpretation.proposedType as CognitionType,
    applicability: decision.admitted.interpretation.applicability,
    allowedInfluence: decision.effectiveInfluence,
    temporalValidity: decision.admitted.interpretation.temporalValidity,
    uncertainty: decision.admitted.interpretation.uncertainty,
    assertion: decision.inputAssertion,
    createdByOperationId: operation.operationId,
    parents: decision.parents.map((parent) => ({
      cognitionId: parent.cognitionId,
      revisionId: parent.revisionId,
    })),
    basisSpanRefs: decision.mergedBasisRefs.map((ref, ordinal) => ({ ...ref, ordinal })),
    createdAtMs: nowMs,
  });
  const proposalId = commitCognitionProposal({
    repository: dependencies.repository,
    identity: decision.identity,
    existing: decision.existingProposal,
    admitted: decision.admitted,
    operationId: operation.operationId,
    cognitionId: decision.cognitionId,
    nowMs,
  });
  const admissionDecisionId = randomUUID();
  dependencies.repository.insertAdmissionDecision({
    admissionDecisionId,
    operationId: operation.operationId,
    proposalId,
    decision: 'MERGE',
    reasonCode: 'MULTI_HEAD_SEMANTIC_MERGE',
    explanation: null,
    resultCognitionId: decision.cognitionId,
    resultRevisionId: decision.successorRevisionId,
    createdAtMs: nowMs,
  });
  dependencies.repository.attachProposalAdmissionDecision(proposalId, admissionDecisionId);
  dependencies.lexicalReceipts.recordProjectionWork({
    revisionId: decision.successorRevisionId,
    cognitionId: decision.cognitionId,
    supersedesRevisionId: primary.revisionId,
    createdAtMs: nowMs,
  });
  return decision.successorRevisionId;
}
