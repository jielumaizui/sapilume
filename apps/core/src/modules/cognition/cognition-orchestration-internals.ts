import { createHash } from 'node:crypto';
import {
  COGNITION_TERMINAL_STATES,
  cognitionProposalIdentity,
  normalizeStatementText,
  type CognitionCommandKind,
  type CognitionOperationState,
  type CognitionTargetSpanRef,
  type ExplicitCommandResult,
} from './cognition-contract.js';
import type { AllowedInfluence } from './cognition-model-port.js';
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
  readonly relation: {
    readonly kind: 'NARROWS' | 'CONTRADICTS';
    readonly relatedRevisionId: string;
  } | null;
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

export type ProposalDecision =
  | { readonly outcome: 'NO_CHANGE'; readonly cognitionId: string }
  | ProposalDecisionNew
  | ProposalDecisionReinforced;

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
