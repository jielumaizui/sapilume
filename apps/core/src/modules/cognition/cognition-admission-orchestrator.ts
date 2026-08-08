import { randomUUID } from 'node:crypto';
import { sourceDeletionBarrierKey } from '../data-lifecycle/data-lifecycle-contract.js';
import type {
  EvidenceBundle,
} from '../source-evidence/source-evidence-contract.js';
import {
  CognitionModelEvidenceTimeSchema,
  CognitionInterpretationBatchSchema,
  CognitionModelPermanentFailure,
  canonicalTemporalValidity,
  temporalValidityEquals,
  type CognitionModelCandidateRevision,
  type CognitionInterpretationBatch,
  type CognitionModelRequest,
  type CognitionModelSpanRole,
  type CognitionType,
  type TemporalValidity,
} from './cognition-model-port.js';
import {
  COGNITION_RELATION_CANDIDATE_LIMIT,
  CognitionStateCorrupt,
  SOURCE_ROLE_ALLOWED_TYPES,
  TYPE_ALLOWED_INFLUENCE,
  cognitionProposalIdentity,
  distillationSubjectKey,
  type CognitionTargetSpanRef,
  type DistillationSubjectRef,
} from './cognition-contract.js';
import type {
  CognitionCommandRecord,
  CognitionInterpretationRecord,
  CognitionOperationRecord,
  CognitionProposalRecord,
  CognitionRevisionHeadRecord,
  DistillationStateRecord,
} from './cognition-persistence-contract.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import {
  CognitionHeadConflict,
  USER_CONFIRMATION_REQUIRED_TYPES,
  digestOfStatement,
  proposalIdentityOf,
  type AdmittedInterpretation,
  type ProposalDecision,
  type ProposalDecisionBatch,
  type ProposalDecisionNew,
  type ProposalDecisionReinforced,
  type TerminalFinalization,
} from './cognition-orchestration-internals.js';
import { CognitionAutomaticCoverage } from './cognition-automatic-coverage.js';

export abstract class CognitionAdmissionOrchestrator extends CognitionAutomaticCoverage {
  protected constructor(dependencies: CognitionDependencies) {
    super(dependencies);
  }

  protected admitAutomaticInterpretations(
    interpretations: readonly CognitionInterpretationRecord[],
    refsById: ReadonlyMap<string, CognitionTargetSpanRef>,
    spanRoles: ReadonlyMap<string, keyof typeof SOURCE_ROLE_ALLOWED_TYPES>,
    state: DistillationStateRecord,
  ): { admitted: AdmittedInterpretation[]; skipped: number } {
    const admitted: AdmittedInterpretation[] = [];
    let skipped = 0;
    for (const interpretation of interpretations) {
      if (interpretation.persistence !== 'DURABLE' || interpretation.proposedScope === 'TASK_LOCAL') {
        skipped += 1;
        continue;
      }
      if (interpretation.uncertainty !== 'LOW') {
        skipped += 1;
        continue;
      }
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
      if (
        ![...citedRoles].every((role) =>
          SOURCE_ROLE_ALLOWED_TYPES[role].includes(interpretation.proposedType),
        )
      ) {
        skipped += 1;
        continue;
      }
      const influence = interpretation.proposedAllowedInfluence.filter((entry) =>
        TYPE_ALLOWED_INFLUENCE[interpretation.proposedType].includes(entry),
      );
      if (influence.length === 0) {
        skipped += 1;
        continue;
      }
      if (
        USER_CONFIRMATION_REQUIRED_TYPES.includes(interpretation.proposedType as never) &&
        ![...citedRoles].includes('USER')
      ) {
        // Agent-generated content becomes a user type only with an explicit
        // user confirmation; an automatic window is not one.
        skipped += 1;
        continue;
      }
      const scopeAgent =
        interpretation.proposedScope === 'PROJECT_AGENT' ? state.agentRegistrationId : null;
      admitted.push({
        interpretation,
        citedSpanIds: cited,
        citedRevisionIds: [
          ...new Set(cited.map((spanId) => refsById.get(spanId)?.sourceRevisionId ?? '')),
        ],
        influence,
        effectiveScope: scopeAgent === null ? 'PROJECT' : 'PROJECT_AGENT',
        scopeAgentRegistrationId: scopeAgent,
        narrowed: interpretation.proposedScope !== 'PROJECT' && scopeAgent === null,
      });
    }
    return { admitted, skipped };
  }

  /**
   * The dedupe-close decision (reads only): exact duplicate → NO_CHANGE;
   * semantic reinforcement → an immutable successor plan; otherwise a new
   * cognition plan. The candidate port throws CognitionLexicalIndexStale
   * while the watermark lags, and every candidate is re-judged against the
   * owner truth — the FTS row is only ever a bounded ref. Batching keeps one
   * window's own commits visible to each other before any write exists.
   */
  protected decideProposalCommit(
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
    if (batched !== undefined) {
      return { outcome: 'NO_CHANGE', cognitionId: batched };
    }
    const existing = this.dependencies.repository.findProposalByIdentity(identity);
    if (existing !== null && existing.disposition === 'COMMITTED' && existing.cognitionId !== null) {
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
      // The same statement already lands in this window: merge the extra
      // evidence into the pending commit instead of duplicating the cognition.
      for (const spanId of admitted.citedSpanIds) {
        const ref = input.refsById.get(spanId);
        if (ref === undefined) {
          throw new CognitionStateCorrupt();
        }
        batchedNew.basisRefs.set(ref.evidenceSpanId, ref);
      }
      for (const revisionId of admitted.citedRevisionIds) {
        batchedNew.citedRevisionIds.add(revisionId);
      }
      return { outcome: 'NO_CHANGE', cognitionId: batchedNew.cognitionId };
    }
    const candidates = this.dependencies.relationCandidates.relationCandidates({
      statement: admitted.interpretation.statement,
      type: admitted.interpretation.proposedType,
      scopeProjectId,
      scopeAgentRegistrationId: admitted.scopeAgentRegistrationId,
      scopeMatch: 'EXACT',
      limit: COGNITION_RELATION_CANDIDATE_LIMIT,
    });
    for (const candidate of candidates) {
      const verified = this.verifiedCandidateHead(
        candidate.revisionId,
        admitted.interpretation.proposedType,
        scopeProjectId,
        admitted.scopeAgentRegistrationId,
        admitted.interpretation.temporalValidity,
        true,
      );
      if (verified === null) {
        continue;
      }
      if (digestOfStatement(verified.head.statement) !== statementDigest) {
        continue;
      }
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
    // F1-07: the model's relation judgment against a request candidate. The
    // owner verifies it against the canonical head; an unverifiable claim is
    // dropped and the candidate evaluates as a plain new cognition.
    const claim =
      admitted.interpretation.relationKind !== null &&
      admitted.interpretation.relationRevisionId !== null
        ? {
            kind: admitted.interpretation.relationKind,
            revisionId: admitted.interpretation.relationRevisionId,
          }
        : null;
    let claimRelation: {
      readonly kind: 'NARROWS' | 'CONTRADICTS';
      readonly relatedRevisionId: string;
    } | null = null;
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
          // A model-judged duplicate converges to a reinforcement even when
          // the canonical statement digests differ.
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
          claimRelation = { kind: 'NARROWS', relatedRevisionId: verified.head.revisionId };
        }
        if (
          claim.kind === 'CONTRADICTS' &&
          admitted.interpretation.proposedType === 'WorldClaim' &&
          verified.head.scopeAgentRegistrationId === admitted.scopeAgentRegistrationId
        ) {
          claimRelation = { kind: 'CONTRADICTS', relatedRevisionId: verified.head.revisionId };
        }
      }
    }
    const basisRefs = new Map<string, CognitionTargetSpanRef>();
    for (const spanId of admitted.citedSpanIds) {
      const ref = input.refsById.get(spanId);
      if (ref === undefined) {
        throw new CognitionStateCorrupt();
      }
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
      relation: claimRelation,
    };
    batch.byIdentity.set(identity, decision.cognitionId);
    batch.byDigest.set(digestKey, decision);
    return decision;
  }

  /**
   * The owner re-judge of one candidate ref (FTS or model claim): current
   * head of an ACTIVE cognition, not deleted, type and Project exact, basis
   * resolvable and not behind a deletion barrier. With `scopeAgentExact` the
   * Agent scope must match in both directions (the dedupe close); the claim
   * path passes no Agent so each relation kind applies its own scope rule.
   * Returns the head with its resolved basis refs.
   */
  private verifiedCandidateHead(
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
    if (scopeAgentExact && head.scopeAgentRegistrationId !== scopeAgentRegistrationId) {
      return null;
    }
    if (
      scopeAgentRegistrationId !== null &&
      head.scopeAgentRegistrationId !== scopeAgentRegistrationId
    ) {
      return null;
    }
    const basis = this.dependencies.repository.listRevisionBasisRefs(head.revisionId);
    const refs = this.resolveRefSources(scopeProjectId, basis);
    if (refs.length !== basis.length || this.deletionBarrierTripped(refs, 0)) {
      return null;
    }
    return { head, basisRefs: refs };
  }

  /** One immutable successor plan onto a verified head (merged BASIS union). */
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
    existing: CognitionProposalRecord | null,
  ): ProposalDecisionReinforced {
    const merged = new Map<string, CognitionTargetSpanRef>();
    for (const ref of headBasisRefs) {
      merged.set(ref.evidenceSpanId, ref);
    }
    for (const spanId of input.admitted.citedSpanIds) {
      const ref = input.refsById.get(spanId);
      if (ref === undefined) {
        throw new CognitionStateCorrupt();
      }
      merged.set(ref.evidenceSpanId, ref);
    }
    return {
      outcome: 'REINFORCED',
      cognitionId: head.cognitionId,
      successorRevisionId: randomUUID(),
      identity,
      existingProposal: existing,
      admitted: input.admitted,
      scopeProjectId: input.scopeProjectId,
      head,
      mergedBasisRefs: [...merged.values()],
      inputAssertion: input.assertion,
    };
  }

  /**
   * Applies one decision inside the caller's transaction: the canonical
   * revision truth, the COMMITTED proposal and the content-free lexical
   * receipt commit together; the head moves by CAS only. Returns the applied
   * revision id (null for a NO_CHANGE convergence).
   */
  protected applyProposalDecision(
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
    const basisRefs = [...decision.basisRefs.values()];
    const identity = cognitionProposalIdentity({
      sourceRevisionIds: [...decision.citedRevisionIds],
      evidenceSpanIds: basisRefs.map((ref) => ref.evidenceSpanId),
      statement: decision.admitted.interpretation.statement,
      type: decision.admitted.interpretation.proposedType,
      effectiveScope: decision.admitted.effectiveScope,
      scopeProjectId: decision.scopeProjectId,
      scopeAgentRegistrationId: decision.admitted.scopeAgentRegistrationId,
      temporalValidity: decision.admitted.interpretation.temporalValidity,
    });
    this.dependencies.repository.insertCognitionWithFirstRevision({
      cognitionId: decision.cognitionId,
      revisionId: decision.revisionId,
      statement: decision.admitted.interpretation.statement,
      type: decision.admitted.interpretation.proposedType,
      effectiveScope: decision.admitted.effectiveScope,
      scopeProjectId: decision.scopeProjectId,
      scopeAgentRegistrationId: decision.admitted.scopeAgentRegistrationId,
      allowedInfluence: [...decision.admitted.influence],
      temporalValidity: decision.admitted.interpretation.temporalValidity,
      uncertainty: decision.admitted.interpretation.uncertainty,
      assertion: decision.assertion,
      createdByOperationId: operation.operationId,
      scopeAuthorization: decision.admitted.effectiveScope === 'USER_GLOBAL'
        ? (decision.admitted.scopeAuthorization ?? null)
        : null,
      basisSpanRefs: basisRefs.map((ref, ordinal) => ({ ...ref, ordinal })),
      createdAtMs: nowMs,
    });
    this.insertCommittedProposalRow(identity, decision.existingProposal, decision.admitted, decision.scopeProjectId, operation.operationId, decision.cognitionId, nowMs);
    // F1-07: a verified scoped variant or obvious WorldClaim contradiction
    // lands as a relation row alongside the new cognition — never a merge.
    if (decision.relation !== null) {
      this.dependencies.repository.insertSemanticRelation({
        relationId: randomUUID(),
        revisionId: decision.revisionId,
        relatedRevisionId: decision.relation.relatedRevisionId,
        relation: decision.relation.kind,
        createdByOperationId: operation.operationId,
        createdAtMs: nowMs,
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

  /**
   * Applies a reinforcement with the F1-07 semantic rebase (design §13.4):
   * when the head moved underneath this transaction (a window batch mate
   * reinforced the same cognition), the successor is re-planned onto the
   * moved head — re-reading it, re-checking that the statement still
   * converges and re-verifying the basis — at most
   * `cognition.semantic_rebase.max` times per operation; exhaustion (or a
   * head that no longer converges) lands the operation in the explicit
   * conflict state instead of a last-write-wins.
   */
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
          effectiveScope: head.effectiveScope,
          scopeProjectId: head.scopeProjectId,
          scopeAgentRegistrationId: head.scopeAgentRegistrationId,
          scopeAuthorization: head.scopeAuthorization,
          allowedInfluence: head.allowedInfluence,
          temporalValidity: head.temporalValidity,
          uncertainty: head.uncertainty,
          // An explicit confirmation upgrades an auto-derived head to a
          // confirmation revision on the same cognition; anything else keeps
          // the head's own assertion.
          assertion:
            decision.inputAssertion === 'USER_CONFIRMED' && head.assertion === 'AUTO_DERIVED'
              ? 'USER_CONFIRMED'
              : head.assertion,
          createdByOperationId: operation.operationId,
          parentRevisionId: head.revisionId,
          basisSpanRefs: mergedBasisRefs.map((ref, ordinal) => ({ ...ref, ordinal })),
          createdAtMs: nowMs,
        });
        if (
          !this.dependencies.repository.compareAndSwapHead(
            decision.cognitionId,
            head.revisionId,
            successorRevisionId,
          )
        ) {
          // Unreachable inside one transaction (the probe above read the same
          // head); kept as the honest guard against a moved head.
          throw new CognitionHeadConflict();
        }
        this.insertCommittedProposalRow(decision.identity, decision.existingProposal, decision.admitted, decision.scopeProjectId, operation.operationId, decision.cognitionId, nowMs);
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
        !temporalValidityEquals(
          current.temporalValidity,
          decision.admitted.interpretation.temporalValidity,
        )
      ) {
        throw new CognitionHeadConflict();
      }
      const currentBasis = this.dependencies.repository.listRevisionBasisRefs(
        current.revisionId,
      );
      const currentRefs = this.resolveRefSources(decision.scopeProjectId, currentBasis);
      if (
        currentRefs.length !== currentBasis.length ||
        this.deletionBarrierTripped(currentRefs, 0)
      ) {
        throw new CognitionHeadConflict();
      }
      const merged = new Map<string, CognitionTargetSpanRef>();
      for (const ref of currentRefs) {
        merged.set(ref.evidenceSpanId, ref);
      }
      for (const spanId of decision.admitted.citedSpanIds) {
        const ref = merged.get(spanId);
        if (ref === undefined) {
          const source = decision.mergedBasisRefs.find(
            (candidate) => candidate.evidenceSpanId === spanId,
          );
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

  /** The COMMITTED proposal row: a fresh identity inserts; a DEFERRED-held identity converges. */
  private insertCommittedProposalRow(
    identity: string,
    existing: CognitionProposalRecord | null,
    admitted: AdmittedInterpretation,
    scopeProjectId: string,
    operationId: string,
    cognitionId: string,
    nowMs: number,
  ): void {
    if (existing !== null) {
      // The identity is durably owned already; converge it to the commit.
      this.dependencies.repository.commitExistingProposal(existing.proposalId, cognitionId);
      return;
    }
    this.dependencies.repository.insertProposal({
      proposalId: randomUUID(),
      proposalIdentity: identity,
      operationId,
      canonicalStatement: admitted.interpretation.statement,
      statementDigest: identity,
      type: admitted.interpretation.proposedType,
      effectiveScope: admitted.effectiveScope,
      scopeProjectId,
      scopeAgentRegistrationId: admitted.scopeAgentRegistrationId,
      effectiveAllowedInfluence: [...admitted.influence],
      temporalValidity: admitted.interpretation.temporalValidity,
      disposition: 'COMMITTED',
      cognitionId,
      createdAtMs: nowMs,
    });
  }


  /**
   * EXPLICIT segments: the handled target is recorded per durable subject as
   * a non-contiguous segment. The AUTOMATIC cursor never moves here, and the
   * later automatic window converges through the same proposal identity.
   */
  protected recordExplicitSegments(
    refs: readonly CognitionTargetSpanRef[],
    operationId: string,
    nowMs: number,
  ): void {
    interface Group {
      readonly ref: DistillationSubjectRef;
      readonly spans: string[];
      readonly revisions: Set<string>;
      readonly seqs: number[];
    }
    const groups = new Map<string, Group>();
    for (const ref of refs) {
      const context = this.dependencies.sourceEvidence.distillationSubjectForRevision(
        ref.sourceRevisionId,
      );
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
              projectId: context.projectId,
            }
          : {
              kind: 'FILE_DISTILLATION',
              sourceRevisionId: ref.sourceRevisionId,
              projectId: context.projectId,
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
      this.ensureSubject(group.ref);
      this.repository.insertCoverageSegment({
        segmentId: randomUUID(),
        subjectKey,
        channel: 'EXPLICIT',
        kind: 'COVERED',
        startSeq: Math.min(...group.seqs),
        endSeq: Math.max(...group.seqs),
        sourceRevisionRefs: [...group.revisions],
        evidenceSpanRefs: group.spans,
        overlapRevisionRefs: null,
        windowStatus: 'EXPLICIT_TARGET',
        windowResult: null,
        operationId,
        createdAtMs: nowMs,
      });
    }
  }

  // ---- F1-06: window planning helpers ----

  /** The canonical full-body unit of one stream revision. */
  protected headVisibleInProject(
    head: CognitionRevisionHeadRecord,
    projectId: string,
  ): boolean {
    return (
      !this.dependencies.repository.isSourceChangeSuspended(head.cognitionId) &&
      (head.effectiveScope === 'USER_GLOBAL' || head.scopeProjectId === projectId)
    );
  }

  /**
   * The F1-07 request-time recall (design §9.3, plan §11 F1-07): the bounded,
   * scope-compatible current heads the model may judge relations against. The
   * FTS returns bounded refs only; every candidate is re-judged against the
   * owner truth (current head, ACTIVE, not deleted, basis not behind a
   * deletion barrier, scope compatibility) before it enters the request.
   */
  protected recallRequestCandidates(
    command: CognitionCommandRecord | null,
    operation: CognitionOperationRecord,
    bundle: EvidenceBundle,
    projectId: string,
  ): CognitionModelCandidateRevision[] {
    const agentRegistrationId =
      command === null
        ? this.subjectOf(operation).agentRegistrationId
        : command.agentRegistrationId;
    const targetSpanIds = new Set(operation.targetSpanRefs.map((ref) => ref.evidenceSpanId));
    const seen = new Set<string>();
    const candidates: CognitionModelCandidateRevision[] = [];
    for (const span of bundle.spans) {
      if (!targetSpanIds.has(span.evidenceSpanId)) {
        continue;
      }
      if (candidates.length >= COGNITION_RELATION_CANDIDATE_LIMIT) {
        break;
      }
      const recalled = this.dependencies.relationCandidates.relationCandidates({
        statement: span.quote,
        type: null,
        scopeProjectId: projectId,
        scopeAgentRegistrationId: agentRegistrationId,
        scopeMatch: 'COMPATIBLE',
        limit: COGNITION_RELATION_CANDIDATE_LIMIT,
      });
      for (const candidate of recalled) {
        if (seen.has(candidate.revisionId)) {
          continue;
        }
        seen.add(candidate.revisionId);
        if (candidates.length >= COGNITION_RELATION_CANDIDATE_LIMIT) {
          break;
        }
        // The owner re-judge: an FTS row is only ever a bounded ref.
        const projection = this.readLexicalProjection(candidate.revisionId);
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

  /** Stale lexical index before the model call: bounded retry, no burned round. */
  protected deferInterpretForStaleLexicalIndex(
    operation: CognitionOperationRecord,
    claimToken: string,
  ): void {
    const attempts = operation.retryCount + 1;
    if (attempts >= this.dependencies.retryPolicy.maxAttempts) {
      this.terminate(operation, claimToken, {
        state: 'failed',
        finalResult: 'FAILED',
        detailCode: 'COGNITION_LEXICAL_INDEX_STALE',
      });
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
      nextRunAtMs:
        Date.now() + this.dependencies.retryPolicy.delayMs(attempts, operation.operationId),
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
  protected validateModelBatch(
    rawBatch: unknown,
    request: CognitionModelRequest,
    attemptsUsed: number,
  ): CognitionInterpretationBatch {
    const parsed = CognitionInterpretationBatchSchema.safeParse(rawBatch);
    if (!parsed.success) {
      throw new CognitionModelPermanentFailure(
        'MODEL_OUTPUT_INVALID',
        'the model port returned an invalid interpretation batch',
        null,
        attemptsUsed,
      );
    }
    const spanWindow = new Set(request.spans.map((span) => span.spanId));
    const revisionWindow = new Set([
      ...request.spans.map((span) => span.sourceRevisionId),
      ...request.candidateRevisions.map((candidate) => candidate.revisionId),
    ]);
    const candidateWindow = new Set(
      request.candidateRevisions.map((candidate) => candidate.revisionId),
    );
    const typeWindow = new Set(request.allowedTypes);
    for (const interpretation of parsed.data.interpretations) {
      if (
        !typeWindow.has(interpretation.type) ||
        interpretation.targetSpanIds.some((spanId) => !spanWindow.has(spanId)) ||
        interpretation.sourceRevisionIds.some((revisionId) => !revisionWindow.has(revisionId)) ||
        (interpretation.relation !== null && !candidateWindow.has(interpretation.relation.revisionId))
      ) {
        throw new CognitionModelPermanentFailure(
          'MODEL_OUTPUT_INVALID',
          'the model port referenced a value outside its authorized request window',
          null,
          attemptsUsed,
        );
      }
    }
    return parsed.data;
  }

  protected buildModelRequest(
    command: CognitionCommandRecord | null,
    operation: CognitionOperationRecord,
    bundle: EvidenceBundle,
    round: number,
    candidates: readonly CognitionModelCandidateRevision[],
  ): CognitionModelRequest {
    const allowedTypes = [
      ...new Set(
        bundle.spans.flatMap((span) => [...SOURCE_ROLE_ALLOWED_TYPES[span.role]]),
      ),
    ];
    return {
      requestId: `${operation.operationId}:${round}`,
      referenceTimeMs: operation.createdAtMs,
      triggerKind: operation.triggerKind === 'AUTOMATIC_WINDOW' ? 'AUTOMATIC_WINDOW' : 'EXPLICIT_COMMAND',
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
        if (!evidenceTime.success) {
          throw new CognitionStateCorrupt();
        }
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
      allowedInfluenceCaps: TYPE_ALLOWED_INFLUENCE,
      explicitCommand:
        command === null
          ? undefined
          : {
              operation: command.kind as 'REMEMBER' | 'DISTILL',
              commandText: command.commandText,
            },
    };
  }

  /** The durable subject of an automatic trigger (corrupt for explicit work). */
  protected subjectOf(operation: CognitionOperationRecord): DistillationStateRecord {
    if (operation.subjectKey === null) {
      throw new CognitionStateCorrupt();
    }
    const state = this.dependencies.repository.getDistillationState(operation.subjectKey);
    if (state === null) {
      throw new CognitionStateCorrupt();
    }
    return state;
  }

  protected modelRoleFor(role: keyof typeof SOURCE_ROLE_ALLOWED_TYPES): CognitionModelSpanRole | null {
    return role === 'VERIFIED_OBSERVATION' ? null : role;
  }

  /** Unconditional: any barrier newer than the trigger observation trips. */
  protected deletionBarrierTripped(
    refs: readonly CognitionTargetSpanRef[],
    observedDeletionGeneration: number,
  ): boolean {
    for (const sourceId of new Set(refs.map((ref) => ref.sourceId))) {
      const target = this.dependencies.sourceEvidence.findSourceDeletionTarget(sourceId);
      if (target === null) {
        // The source no longer resolves at all: fail closed.
        return true;
      }
      const barrier = this.dependencies.dataLifecycle.deletionBarrierFor(
        'source',
        sourceDeletionBarrierKey(target),
      );
      if (barrier !== null && barrier.generation > observedDeletionGeneration) {
        return true;
      }
    }
    return false;
  }

  protected requireCommand(operationId: string): CognitionCommandRecord {
    const command = this.dependencies.repository.findCommandByOperationId(operationId);
    if (command === null) {
      throw new CognitionStateCorrupt();
    }
    return command;
  }

  /** Terminal transition + command finalization in the caller's transaction. */
  protected transitionTerminalLocked(
    operation: CognitionOperationRecord,
    claimToken: string,
    commandId: string | null,
    finalization: TerminalFinalization,
  ): void {
    const now = Date.now();
    this.dependencies.repository.transitionOperation(operation.operationId, claimToken, {
      state: finalization.state,
      failureCode: finalization.state === 'failed' ? finalization.detailCode : null,
      resultRevisionId: finalization.resultRevisionId ?? null,
      terminalAtMs: now,
      nextRunAtMs: null,
      waitingDeadlineMs: null,
      releaseClaim: true,
    });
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

  protected terminate(
    operation: CognitionOperationRecord,
    claimToken: string,
    finalization: TerminalFinalization,
  ): void {
    this.dependencies.repository.transact(() => {
      if (finalization.state === 'failed') {
        // A model/structural failure of a planned window becomes a HOLE; the
        // contiguous cursor never advances past it.
        this.recordModelFailureHole(operation);
      }
      const command = this.dependencies.repository.findCommandByOperationId(
        operation.operationId,
      );
      this.transitionTerminalLocked(
        operation,
        claimToken,
        command?.commandId ?? null,
        finalization,
      );
    });
  }
}
