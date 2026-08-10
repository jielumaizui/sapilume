import { randomUUID } from 'node:crypto';
import type { EvidenceBundle } from '../source-evidence/source-evidence-contract.js';
import {
  COGNITION_RELATION_CANDIDATE_LIMIT,
  CognitionStateCorrupt,
  type CognitionTargetSpanRef,
} from './cognition-contract.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import {
  temporalValidityEquals,
  canonicalTemporalValidity,
  type CognitionModelCandidateRevision,
  type CognitionType,
  type TemporalValidity,
} from './cognition-model-port.js';
import {
  digestOfStatement,
  proposalIdentityOf,
  type AdmittedInterpretation,
  type CognitionOrchestrationOwnerPort,
  type ProposalDecision,
  type ProposalDecisionBatch,
  type ProposalDecisionNew,
  type ProposalDecisionReinforced,
} from './cognition-orchestration-internals.js';
import type {
  CognitionCommandRecord,
  CognitionOperationRecord,
  CognitionProposalRecord,
  CognitionRevisionHeadRecord,
} from './cognition-persistence-contract.js';
import type { CognitionSourceProvenancePolicy } from './cognition-source-provenance-policy.js';

/** Bounded relation recall plus owner-truth revalidation; FTS never becomes truth. */
export class CognitionRelationPolicy {
  constructor(
    private readonly dependencies: CognitionDependencies,
    private readonly owner: CognitionOrchestrationOwnerPort,
    private readonly provenance: CognitionSourceProvenancePolicy,
  ) {}

  verifiedCandidateHead(
    revisionId: string,
    type: CognitionType,
    scopeProjectId: string,
    scopeAgentRegistrationId: string | null,
    temporalValidity: TemporalValidity,
    scopeAgentExact: boolean,
  ): {
    readonly head: CognitionRevisionHeadRecord;
    readonly basisRefs: readonly CognitionTargetSpanRef[];
  } | null {
    const head = this.dependencies.repository.getRevisionHead(revisionId);
    if (
      head === null ||
      !head.isCurrentHead ||
      head.lifecycle !== 'ACTIVE' ||
      head.deleted ||
      head.type !== type ||
      head.scopeProjectId !== scopeProjectId ||
      !temporalValidityEquals(head.temporalValidity, temporalValidity)
    ) {
      return null;
    }
    if (scopeAgentExact && head.scopeAgentRegistrationId !== scopeAgentRegistrationId) return null;
    if (
      scopeAgentRegistrationId !== null &&
      head.scopeAgentRegistrationId !== scopeAgentRegistrationId
    ) {
      return null;
    }
    const basis = this.dependencies.repository.listRevisionBasisRefs(head.revisionId);
    const refs = this.provenance.resolve(scopeProjectId, basis);
    if (refs.length !== basis.length || this.provenance.barrierTripped(refs, 0)) return null;
    return { head, basisRefs: refs };
  }

  decideProposalCommit(
    input: {
      readonly operation: CognitionOperationRecord;
      readonly admitted: AdmittedInterpretation;
      readonly scopeProjectId: string;
      readonly assertion: 'USER_CONFIRMED' | 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
      readonly refsById: ReadonlyMap<string, CognitionTargetSpanRef>;
    },
    batch: ProposalDecisionBatch,
  ): ProposalDecision {
    const { admitted, scopeProjectId } = input;
    const identity = proposalIdentityOf(admitted, scopeProjectId);
    const batched = batch.byIdentity.get(identity);
    if (batched !== undefined) return { outcome: 'NO_CHANGE', cognitionId: batched };
    const existing = this.dependencies.repository.findProposalByIdentity(identity);
    if (existing?.disposition === 'COMMITTED' && existing.cognitionId !== null) {
      return { outcome: 'NO_CHANGE', cognitionId: existing.cognitionId };
    }
    const statementDigest = digestOfStatement(admitted.interpretation.statement);
    const digestKey = [
      admitted.interpretation.proposedType,
      scopeProjectId,
      admitted.scopeAgentRegistrationId ?? '',
      statementDigest,
      JSON.stringify(canonicalTemporalValidity(admitted.interpretation.temporalValidity)),
    ].join(' ');
    const batchedNew = batch.byDigest.get(digestKey);
    if (batchedNew !== undefined) {
      for (const spanId of admitted.citedSpanIds) {
        const ref = input.refsById.get(spanId);
        if (ref === undefined) throw new CognitionStateCorrupt();
        batchedNew.basisRefs.set(ref.evidenceSpanId, ref);
      }
      for (const revisionId of admitted.citedRevisionIds) batchedNew.citedRevisionIds.add(revisionId);
      return { outcome: 'NO_CHANGE', cognitionId: batchedNew.cognitionId };
    }
    for (const candidate of this.dependencies.relationCandidates.relationCandidates({
      statement: admitted.interpretation.statement,
      type: admitted.interpretation.proposedType,
      scopeProjectId,
      scopeAgentRegistrationId: admitted.scopeAgentRegistrationId,
      scopeMatch: 'EXACT',
      limit: COGNITION_RELATION_CANDIDATE_LIMIT,
    })) {
      const verified = this.verifiedCandidateHead(
        candidate.revisionId,
        admitted.interpretation.proposedType,
        scopeProjectId,
        admitted.scopeAgentRegistrationId,
        admitted.interpretation.temporalValidity,
        true,
      );
      if (verified === null || digestOfStatement(verified.head.statement) !== statementDigest) continue;
      const decision = this.planReinforcement(verified.head, verified.basisRefs, input, identity, existing);
      batch.byIdentity.set(identity, verified.head.cognitionId);
      return decision;
    }
    const claim =
      admitted.interpretation.relationKind !== null &&
      admitted.interpretation.relationRevisionId !== null
        ? {
            kind: admitted.interpretation.relationKind,
            revisionId: admitted.interpretation.relationRevisionId,
          }
        : null;
    let relation: ProposalDecisionNew['relation'] = null;
    if (claim !== null) {
      const verified = this.verifiedCandidateHead(
        claim.revisionId,
        admitted.interpretation.proposedType,
        scopeProjectId,
        null,
        admitted.interpretation.temporalValidity,
        false,
      );
      if (verified !== null) {
        if (
          claim.kind === 'SAME' &&
          verified.head.scopeAgentRegistrationId === admitted.scopeAgentRegistrationId
        ) {
          const decision = this.planReinforcement(
            verified.head,
            verified.basisRefs,
            input,
            identity,
            existing,
          );
          batch.byIdentity.set(identity, verified.head.cognitionId);
          return decision;
        }
        if (
          claim.kind === 'NARROWS' &&
          verified.head.scopeAgentRegistrationId === null &&
          admitted.scopeAgentRegistrationId !== null
        ) {
          relation = { kind: 'NARROWS', relatedRevisionId: verified.head.revisionId };
        }
        if (
          claim.kind === 'CONTRADICTS' &&
          admitted.interpretation.proposedType === 'WorldClaim' &&
          verified.head.scopeAgentRegistrationId === admitted.scopeAgentRegistrationId
        ) {
          relation = { kind: 'CONTRADICTS', relatedRevisionId: verified.head.revisionId };
        }
      }
    }
    const basisRefs = new Map<string, CognitionTargetSpanRef>();
    for (const spanId of admitted.citedSpanIds) {
      const ref = input.refsById.get(spanId);
      if (ref === undefined) throw new CognitionStateCorrupt();
      basisRefs.set(ref.evidenceSpanId, ref);
    }
    const decision: ProposalDecisionNew = {
      outcome: 'COMMITTED_NEW',
      cognitionId: randomUUID(),
      revisionId: randomUUID(),
      existingProposal: existing,
      admitted,
      scopeProjectId,
      assertion: input.assertion,
      basisRefs,
      citedRevisionIds: new Set(admitted.citedRevisionIds),
      relation,
    };
    batch.byIdentity.set(identity, decision.cognitionId);
    batch.byDigest.set(digestKey, decision);
    return decision;
  }

  private planReinforcement(
    head: CognitionRevisionHeadRecord,
    headBasisRefs: readonly CognitionTargetSpanRef[],
    input: {
      readonly admitted: AdmittedInterpretation;
      readonly scopeProjectId: string;
      readonly assertion: 'USER_CONFIRMED' | 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
      readonly refsById: ReadonlyMap<string, CognitionTargetSpanRef>;
    },
    identity: string,
    existingProposal: CognitionProposalRecord | null,
  ): ProposalDecisionReinforced {
    const merged = new Map(headBasisRefs.map((ref) => [ref.evidenceSpanId, ref]));
    for (const spanId of input.admitted.citedSpanIds) {
      const ref = input.refsById.get(spanId);
      if (ref === undefined) throw new CognitionStateCorrupt();
      merged.set(ref.evidenceSpanId, ref);
    }
    return {
      outcome: 'REINFORCED',
      cognitionId: head.cognitionId,
      successorRevisionId: randomUUID(),
      identity,
      existingProposal,
      admitted: input.admitted,
      scopeProjectId: input.scopeProjectId,
      head,
      mergedBasisRefs: [...merged.values()],
      inputAssertion: input.assertion,
    };
  }

  recallRequestCandidates(
    command: CognitionCommandRecord | null,
    operation: CognitionOperationRecord,
    bundle: EvidenceBundle,
    projectId: string,
  ): CognitionModelCandidateRevision[] {
    const agentRegistrationId =
      command === null ? this.subjectAgentRegistrationId(operation) : command.agentRegistrationId;
    const targetSpanIds = new Set(operation.targetSpanRefs.map((ref) => ref.evidenceSpanId));
    const seen = new Set<string>();
    const candidates: CognitionModelCandidateRevision[] = [];
    for (const span of bundle.spans) {
      if (!targetSpanIds.has(span.evidenceSpanId)) continue;
      if (candidates.length >= COGNITION_RELATION_CANDIDATE_LIMIT) break;
      for (const candidate of this.dependencies.relationCandidates.relationCandidates({
        statement: span.quote,
        type: null,
        scopeProjectId: projectId,
        scopeAgentRegistrationId: agentRegistrationId,
        scopeMatch: 'COMPATIBLE',
        limit: COGNITION_RELATION_CANDIDATE_LIMIT,
      })) {
        if (seen.has(candidate.revisionId)) continue;
        seen.add(candidate.revisionId);
        if (candidates.length >= COGNITION_RELATION_CANDIDATE_LIMIT) break;
        const projection = this.owner.readLexicalProjection(candidate.revisionId);
        if (
          projection === null ||
          (projection.effectiveScope !== 'USER_GLOBAL' && projection.scopeProjectId !== projectId)
        ) {
          continue;
        }
        if (
          agentRegistrationId === null
            ? projection.scopeAgentRegistrationId !== null
            : projection.scopeAgentRegistrationId !== null &&
              projection.scopeAgentRegistrationId !== agentRegistrationId
        ) {
          continue;
        }
        candidates.push({
          revisionId: candidate.revisionId,
          statement: projection.statement,
          temporalValidity: projection.temporalValidity,
        });
      }
    }
    return candidates;
  }

  private subjectAgentRegistrationId(operation: CognitionOperationRecord): string | null {
    if (operation.subjectKey === null) throw new CognitionStateCorrupt();
    const subject = this.dependencies.repository.getDistillationState(operation.subjectKey);
    if (subject === null) throw new CognitionStateCorrupt();
    return subject.agentRegistrationId;
  }
}
