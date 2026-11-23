import { createHash } from 'node:crypto';
import { ownerWorkErrorCode, type LocalOwnerWorkPass, type OwnerWorkClaim, type OwnerWorkFailure } from '../../support/durable-work/owner-work-contract.js';
import type { CognitionLexicalProjection, DistillationSubjectRef } from './cognition-contract.js';
import {
  type COGNITION_TERMINAL_STATES,
  type CognitionCommandKind,
  type CognitionOperationState,
  type CognitionTargetSpanRef,
  type ExplicitCommandResult,
  normalizeStatementText,
} from './cognition-contract.js';
import {
  type AllowedInfluence,
  type ApplicabilityProfile,
  type CognitionRelationType,
  canonicalTemporalValidity,
  type ProposedCognitionType,
  type TemporalValidity,
} from './cognition-domain-contract.js';
import type {
  CognitionInterpretationRecord,
  CognitionProposalRecord,
  CognitionRepository,
  CognitionRevisionHeadRecord,
  DistillationStateRecord,
} from './cognition-persistence-contract.js';

/** Narrow callbacks into the sole Cognition owner; orchestration services own no state. */
export interface CognitionOrchestrationOwnerPort {
  ensureSubject(ref: DistillationSubjectRef): DistillationStateRecord;
  insertAutomaticOperation(subjectKey: string, priority: number, sourceRevisionId: string | null): string;
  scheduleConsolidation(episodeId: string, subjectKey: string, nowMs: number): readonly string[];
  conversationEpisodeSettled?(episodeId: string): void;
  readLexicalProjection(revisionId: string): CognitionLexicalProjection | null;
  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean;
}

const LOCAL_QUOTE_PASS_LIMIT = 4;
const LOCAL_QUOTE_PASS_BUDGET_MS = 4;

/** Only synchronous local quote work shares a commit. All other work leaves a single ordinary claim. */
export function settleLocalQuotePass(
  repository: Pick<CognitionRepository, 'transact'>,
  claimNext: () => OwnerWorkClaim | null,
  settleLocalQuote: (claim: OwnerWorkClaim) => boolean,
  failClaim: (claim: OwnerWorkClaim, failure: OwnerWorkFailure) => void,
): LocalOwnerWorkPass {
  return repository.transact(() => {
    const deadline = performance.now() + LOCAL_QUOTE_PASS_BUDGET_MS;
    let completed = 0;
    do {
      const claim = claimNext();
      if (claim === null) break;
      try {
        // Preserve prior settlements if this claim fails and its savepoint rolls back.
        if (!repository.transact(() => settleLocalQuote(claim))) return { completed, claim };
      } catch (error) {
        failClaim(claim, { errorCode: ownerWorkErrorCode(error) });
      }
      completed += 1;
    } while (completed < LOCAL_QUOTE_PASS_LIMIT && performance.now() < deadline);
    return { completed, claim: null };
  });
}

export const USER_CONFIRMATION_REQUIRED_TYPES = ['UserPreference', 'UserDirective', 'UserDecision', 'UserBelief'] as const;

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

export class CognitionClaimLost extends Error {}

export function isDirectCognitionCommand(kind: CognitionCommandKind): kind is 'CORRECT' | 'FORGET' {
  return kind === 'CORRECT' || kind === 'FORGET';
}

export function proposalIdentityOf(admitted: AdmittedInterpretation): string {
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
  readonly semanticDigest?: string | null;
}): string {
  const canonical = {
    evidenceSpanIds: [...new Set(input.evidenceSpanIds)].sort(),
    sourceRevisionIds: [...new Set(input.sourceRevisionIds)].sort(),
    statementDigest: digestOfStatement(input.statement),
    type: input.type,
    applicability: input.applicability,
    temporalValidity: canonicalTemporalValidity(input.temporalValidity),
    ...(input.semanticDigest == null ? {} : { semanticDigest: input.semanticDigest }),
  };
  return `sha256:${createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')}`;
}

export function digestOfStatement(statement: string): string {
  return `sha256:${createHash('sha256').update(normalizeStatementText(statement), 'utf8').digest('hex')}`;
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
