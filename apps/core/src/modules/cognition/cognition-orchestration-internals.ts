import { createHash } from 'node:crypto';
import {
  COGNITION_TERMINAL_STATES,
  normalizeStatementText,
  type CognitionCommandKind,
  type CognitionOperationState,
  type CognitionTargetSpanRef,
  type ExplicitCommandResult,
} from './cognition-contract.js';
import {
  canonicalTemporalValidity,
  type AllowedInfluence,
  type ApplicabilityProfile,
  type CognitionRelationType,
  type ProposedCognitionType,
  type TemporalValidity,
} from './cognition-domain-contract.js';
import type {
  CognitionInterpretationRecord,
  CognitionProposalRecord,
  CognitionRevisionHeadRecord,
} from './cognition-persistence-contract.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import type {
  CognitionLexicalProjection,
  DistillationSubjectRef,
} from './cognition-contract.js';
import type { DistillationStateRecord } from './cognition-persistence-contract.js';

/** Narrow callbacks into the sole Cognition owner; orchestration services own no state. */
export interface CognitionOrchestrationOwnerPort {
  ensureSubject(ref: DistillationSubjectRef): DistillationStateRecord;
  insertAutomaticOperation(
    subjectKey: string,
    priority: number,
    sourceRevisionId: string | null,
  ): string;
  scheduleConsolidation(episodeId: string, subjectKey: string, nowMs: number): readonly string[];
  readLexicalProjection(revisionId: string): CognitionLexicalProjection | null;
  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean;
}

export const USER_CONFIRMATION_REQUIRED_TYPES = [
  'UserPreference',
  'UserDirective',
  'UserDecision',
  'UserBelief',
] as const;

export interface AdmittedInterpretation {
  readonly interpretation: CognitionInterpretationRecord;
  readonly citedSpanIds: readonly string[];
  readonly citedRevisionIds: readonly string[];
  readonly influence: readonly AllowedInfluence[];
}

export type ProposalCommitOutcome =
  | { readonly outcome: 'NO_CHANGE'; readonly cognitionId: string }
  | {
      readonly outcome: 'COMMITTED_NEW' | 'REINFORCED';
      readonly cognitionId: string;
      readonly revisionId: string;
    };

export class CognitionHeadConflict extends Error {}

/** The post-call commit lost its claim to a delete sweep; roll back quietly. */
export class ClaimLostDuringModelCall extends Error {}

export function isDirectCognitionCommand(
  kind: CognitionCommandKind,
): kind is 'CORRECT' | 'FORGET' {
  return kind === 'CORRECT' || kind === 'FORGET';
}

export function proposalIdentityOf(
  admitted: AdmittedInterpretation,
): string {
  return cognitionProposalIdentity({
    sourceRevisionIds: admitted.citedRevisionIds,
    evidenceSpanIds: admitted.citedSpanIds,
    statement: admitted.interpretation.statement,
    type: admitted.interpretation.proposedType,
    applicability: admitted.interpretation.applicability,
    temporalValidity: admitted.interpretation.temporalValidity,
  });
}

/** Channel-independent Proposal identity; request and model-call ids never enter it. */
export function cognitionProposalIdentity(input: {
  readonly sourceRevisionIds: readonly string[];
  readonly evidenceSpanIds: readonly string[];
  readonly statement: string;
  readonly type: ProposedCognitionType;
  readonly applicability: ApplicabilityProfile;
  readonly temporalValidity: TemporalValidity;
}): string {
  const canonical = {
    evidenceSpanIds: [...new Set(input.evidenceSpanIds)].sort(),
    sourceRevisionIds: [...new Set(input.sourceRevisionIds)].sort(),
    statementDigest: digestOfStatement(input.statement),
    type: input.type,
    applicability: input.applicability,
    temporalValidity: canonicalTemporalValidity(input.temporalValidity),
  };
  return `sha256:${createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')}`;
}

export function digestOfStatement(statement: string): string {
  return `sha256:${createHash('sha256')
    .update(normalizeStatementText(statement), 'utf8')
    .digest('hex')}`;
}

export interface ProposalDecisionNew {
  outcome: 'COMMITTED_NEW';
  readonly cognitionId: string;
  readonly revisionId: string;
  readonly existingProposal: CognitionProposalRecord | null;
  readonly admitted: AdmittedInterpretation;
  readonly assertion: 'USER_CONFIRMED' | 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
  readonly basisRefs: Map<string, CognitionTargetSpanRef>;
  readonly citedRevisionIds: Set<string>;
  readonly relationCandidates: readonly {
    readonly candidateId: string;
    readonly kind: CognitionRelationType;
    readonly relatedRevisionId: string;
    readonly explanation: string | null;
    readonly confidence: number;
    readonly admitted: boolean;
    readonly rejectionReasonCode: string | null;
  }[];
}

export interface ProposalDecisionReinforced {
  outcome: 'REINFORCED';
  readonly cognitionId: string;
  readonly successorRevisionId: string;
  readonly identity: string;
  readonly existingProposal: CognitionProposalRecord | null;
  readonly admitted: AdmittedInterpretation;
  readonly head: CognitionRevisionHeadRecord;
  readonly mergedBasisRefs: readonly CognitionTargetSpanRef[];
  readonly inputAssertion: 'USER_CONFIRMED' | 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
}

export interface ProposalDecisionMerged {
  outcome: 'MERGED';
  readonly cognitionId: string;
  readonly successorRevisionId: string;
  readonly identity: string;
  readonly existingProposal: CognitionProposalRecord | null;
  readonly admitted: AdmittedInterpretation;
  readonly parents: readonly CognitionRevisionHeadRecord[];
  readonly mergedBasisRefs: readonly CognitionTargetSpanRef[];
  readonly effectiveInfluence: readonly import('./cognition-domain-contract.js').AllowedInfluence[];
  readonly inputAssertion: 'USER_CONFIRMED' | 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
}

export type ProposalDecision =
  | { readonly outcome: 'NO_CHANGE'; readonly cognitionId: string }
  | ProposalDecisionNew
  | ProposalDecisionReinforced
  | ProposalDecisionMerged;

export interface ProposalDecisionBatch {
  readonly byIdentity: Map<string, string>;
  readonly byDigest: Map<string, ProposalDecisionNew>;
}

export type TerminalFinalization = {
  readonly state: CognitionOperationState & (typeof COGNITION_TERMINAL_STATES)[number];
  readonly finalResult: ExplicitCommandResult;
  readonly detailCode: string | null;
  readonly cognitionId?: string | null;
  readonly resultRevisionId?: string | null;
};
