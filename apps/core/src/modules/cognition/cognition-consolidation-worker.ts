import { createHash, randomUUID } from 'node:crypto';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import { COGNITION_CONSOLIDATION_PRIORITY, CognitionStateCorrupt, type CognitionTargetSpanRef } from './cognition-contract.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import type { CognitionAdmissionPolicy } from './cognition-admission-policy.js';
import type { CognitionRelationPolicy } from './cognition-relation-policy.js';
import type { CognitionSourceProvenancePolicy } from './cognition-source-provenance-policy.js';
import type { CognitionOperationRecord } from './cognition-persistence-contract.js';
import { COGNITION_CONSOLIDATION_MAX_DENIED_AGENTS } from './cognition-consolidation-contract.js';
import type { AdmittedInterpretation, ProposalDecisionBatch } from './cognition-orchestration-internals.js';
import { COGNITION_SEMANTIC_REBASE_MAX_KEY } from './cognition-configuration.js';
import { freezeCognitionOperationPolicy } from './cognition-policy-port.js';
import { CognitionLexicalIndexStale } from './cognition-contract.js';

class CognitionConsolidationCutStale extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export function scheduleConsolidationCuts(
  dependencies: Pick<CognitionDependencies, 'repository' | 'configuration' | 'policy'>,
  episodeId: string,
  subjectKey: string,
  nowMs: number,
): readonly string[] {
  return dependencies.repository.transact(() =>
    dependencies.repository.planConsolidationCuts({ episodeId, subjectKey }).map((plan) => {
      const digestHex = createHash('sha256').update(JSON.stringify(plan), 'utf8').digest('hex');
      const operationId = randomUUID();
      const triggerId = randomUUID();
      dependencies.repository.insertTrigger({
        triggerId,
        kind: 'AUTOMATIC_WINDOW',
        sourceRevisionId: null,
        observedDeletionGeneration: 0,
        processorVersion: 'global-cognition-consolidation-v1',
        priority: COGNITION_CONSOLIDATION_PRIORITY,
        createdAtMs: nowMs,
        requestIdFingerprint: digestHex,
        subjectKey,
      });
      dependencies.repository.insertOperation({
        operationId,
        operationKind: 'CONSOLIDATION',
        triggerId,
        state: 'received',
        inputDigest: `sha256:${digestHex}`,
        permissionSnapshot: null,
        ...freezeCognitionOperationPolicy(dependencies.configuration, dependencies.policy, nowMs, 'CONSOLIDATION'),
        interpretationRounds: 0,
        retryCount: 0,
        nextRunAtMs: nowMs,
        waitingDeadlineMs: null,
        lastErrorCode: null,
        claimToken: null,
        claimedAtMs: null,
        leaseUntilMs: null,
        resultRevisionId: null,
        failureCode: null,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        terminalAtMs: null,
      });
      dependencies.repository.insertConsolidationCut({
        ...plan,
        cutId: randomUUID(),
        operationId,
        cutDigest: `sha256:${digestHex}`,
        createdAtMs: nowMs,
      });
      return operationId;
    }),
  );
}

/** Drives immutable consolidation cuts through the existing Cognition owner. */
export class CognitionConsolidationWorker {
  constructor(
    private readonly dependencies: CognitionDependencies,
    private readonly admission: CognitionAdmissionPolicy,
    private readonly relations: CognitionRelationPolicy,
    private readonly provenance: CognitionSourceProvenancePolicy,
  ) {}

  preparePhase(claimToken: string, operation: CognitionOperationRecord): void {
    const cut = this.requireCut(operation);
    if (!this.cutStillCurrent(cut.inputRevisionIds)) {
      this.terminateStale(operation, claimToken, 'CONSOLIDATION_HEAD_CUT_STALE');
      return;
    }
    const spans = this.readSpans(cut.evidenceSpanRefs);
    if (spans.length !== cut.evidenceSpanRefs.length || spans.some((span) => !span.eligibleForCognition)) {
      this.terminateStale(operation, claimToken, 'CONSOLIDATION_EVIDENCE_CUT_STALE');
      return;
    }
    if (this.provenance.barrierTripped(cut.evidenceSpanRefs, operation.observedDeletionGeneration)) {
      this.terminateStale(operation, claimToken, 'DISCARDED_DELETED_GENERATION');
      return;
    }
    this.dependencies.repository.transact(() => {
      if (
        !this.dependencies.repository.transitionOperation(operation.operationId, claimToken, {
          state: 'target_resolved',
          nextRunAtMs: null,
          lastErrorCode: null,
        })
      )
        return;
      this.dependencies.repository.updateTriggerTargetRefs(
        operation.triggerId,
        cut.evidenceSpanRefs[0]?.sourceRevisionId ?? null,
        cut.evidenceSpanRefs,
        [],
        operation.observedDeletionGeneration,
      );
    });
  }

  requestCandidates(operation: CognitionOperationRecord, claimToken: string) {
    const cut = this.requireCut(operation);
    const heads = this.dependencies.repository.listRevisionHeads(cut.inputRevisionIds);
    if (heads.length !== cut.inputRevisionIds.length || !this.cutStillCurrent(cut.inputRevisionIds)) {
      this.terminateStale(operation, claimToken, 'CONSOLIDATION_HEAD_CUT_STALE');
      return null;
    }
    return heads.map((head) => ({
      revisionId: head.revisionId,
      statement: head.statement,
      temporalValidity: head.temporalValidity,
    }));
  }

  cutFenceStillValid(operation: CognitionOperationRecord, claimToken: string): boolean {
    const cut = this.requireCut(operation);
    try {
      this.requireCommitCutFacts(cut.inputRevisionIds, cut.evidenceSpanRefs, operation.observedDeletionGeneration);
      this.currentDenyUnion(cut);
      return true;
    } catch (error) {
      if (!(error instanceof CognitionConsolidationCutStale)) throw error;
      this.terminateStale(operation, claimToken, error.code);
      return false;
    }
  }

  applyPhase(claim: OwnerWorkClaim, operation: CognitionOperationRecord): void {
    const cut = this.requireCut(operation);
    const modelOutput = this.dependencies.repository.successfulModelOutput(operation.operationId);
    if (modelOutput?.consolidationJudgment === null || modelOutput?.consolidationJudgment === undefined) {
      throw new CognitionStateCorrupt();
    }
    const interpretations = modelOutput.interpretations;
    if (modelOutput.consolidationJudgment.decision === 'NO_CHANGE') {
      if (interpretations.length !== 0) throw new CognitionStateCorrupt();
      try {
        this.completeNoChange(claim, operation, cut.inputRevisionIds, cut.evidenceSpanRefs);
      } catch (error) {
        if (!(error instanceof CognitionConsolidationCutStale)) throw error;
        this.terminateStale(operation, claim.claimToken, error.code);
      }
      return;
    }
    const refsById = new Map(cut.evidenceSpanRefs.map((ref) => [ref.evidenceSpanId, ref]));
    const spanRoles = new Map(this.readSpans(cut.evidenceSpanRefs).map((span) => [span.evidenceSpanId, span.role] as const));
    const candidates = this.admission.admitAutomaticInterpretations(interpretations, refsById, spanRoles);
    const restrict = (candidate: AdmittedInterpretation): AdmittedInterpretation | null => {
      const influence = candidate.influence.filter((value) => cut.allowedInfluence.includes(value));
      return influence.length === 0 ? null : { ...candidate, influence };
    };
    const admitted = candidates.admitted.map(restrict).filter((value) => value !== null);
    const workshop = candidates.workshop.map(restrict).filter((value) => value !== null);
    if (admitted.length + workshop.length === 0) {
      this.terminateStale(operation, claim.claimToken, 'CONSOLIDATION_NO_ADMISSIBLE_JUDGMENT');
      return;
    }
    try {
      this.commitProposals(claim, operation, cut, admitted, workshop);
    } catch (error) {
      if (error instanceof CognitionLexicalIndexStale) {
        this.admission.deferInterpretForStaleLexicalIndex(operation, claim.claimToken);
        return;
      }
      if (error instanceof CognitionConsolidationCutStale) {
        this.terminateStale(operation, claim.claimToken, error.code);
        return;
      }
      throw error;
    }
  }

  private commitProposals(
    claim: OwnerWorkClaim,
    operation: CognitionOperationRecord,
    cut: NonNullable<ReturnType<CognitionDependencies['repository']['getConsolidationCut']>>,
    admitted: readonly AdmittedInterpretation[],
    workshop: readonly AdmittedInterpretation[],
  ): void {
    this.dependencies.repository.transact(() => {
      const current = this.dependencies.repository.getOperation(operation.operationId);
      if (current?.claimToken !== claim.claimToken || current.state !== 'applying') return;
      this.requireCommitCut(cut, current);
      const batch: ProposalDecisionBatch = { byIdentity: new Map(), byDigest: new Map() };
      const decisions = admitted.map((candidate) =>
        this.relations.decideProposalCommit(
          {
            operation,
            admitted: candidate,
            assertion: candidate.interpretation.proposedType === 'WorldClaim' ? 'SOURCE_ASSERTED_UNVERIFIED' : 'AUTO_DERIVED',
            refsById: new Map(cut.evidenceSpanRefs.map((ref) => [ref.evidenceSpanId, ref])),
          },
          batch,
        ),
      );
      const denyUnion = this.currentDenyUnion(cut);
      const rebaseBudget = {
        spent: 0,
        max: this.dependencies.configuration.effective(COGNITION_SEMANTIC_REBASE_MAX_KEY),
      };
      let resultRevisionId: string | null = null;
      for (const decision of decisions) {
        resultRevisionId = this.admission.applyProposalDecision(operation, decision, Date.now(), rebaseBudget) ?? resultRevisionId;
        this.dependencies.repository.applyConsolidationDeniedAgents(decision.cognitionId, denyUnion, this.dependencies.userId(), Date.now());
      }
      for (const candidate of workshop) {
        this.admission.deferWorkshopProposal(operation, candidate, Date.now());
      }
      this.admission.transitionTerminalLocked(current, claim.claimToken, null, {
        state: 'completed',
        finalResult: resultRevisionId === null ? 'NO_CHANGE' : 'SAVED',
        detailCode: 'CONSOLIDATION_JUDGMENT_APPLIED',
        resultRevisionId,
      });
    });
  }

  private completeNoChange(
    claim: OwnerWorkClaim,
    operation: CognitionOperationRecord,
    revisionIds: readonly string[],
    refs: readonly CognitionTargetSpanRef[],
  ): void {
    this.dependencies.repository.transact(() => {
      const current = this.dependencies.repository.getOperation(operation.operationId);
      if (current?.claimToken !== claim.claimToken || current.state !== 'applying') return;
      this.requireCommitCutFacts(revisionIds, refs, operation.observedDeletionGeneration);
      this.admission.transitionTerminalLocked(current, claim.claimToken, null, {
        state: 'completed',
        finalResult: 'NO_CHANGE',
        detailCode: 'CONSOLIDATION_NO_CHANGE',
      });
    });
  }

  private requireCommitCut(
    cut: NonNullable<ReturnType<CognitionDependencies['repository']['getConsolidationCut']>>,
    operation: CognitionOperationRecord,
  ): void {
    this.requireCommitCutFacts(cut.inputRevisionIds, cut.evidenceSpanRefs, operation.observedDeletionGeneration);
  }

  private requireCommitCutFacts(revisionIds: readonly string[], refs: readonly CognitionTargetSpanRef[], generation: number): void {
    if (!this.cutStillCurrent(revisionIds)) {
      throw new CognitionConsolidationCutStale('CONSOLIDATION_HEAD_CUT_STALE');
    }
    if (!this.evidenceStillEligible(refs)) {
      throw new CognitionConsolidationCutStale('CONSOLIDATION_EVIDENCE_CUT_STALE');
    }
    if (this.provenance.barrierTripped(refs, generation)) {
      throw new CognitionConsolidationCutStale('DISCARDED_DELETED_GENERATION');
    }
  }

  private evidenceStillEligible(refs: readonly CognitionTargetSpanRef[]): boolean {
    const spans = this.readSpans(refs);
    return spans.length === refs.length && spans.every((span) => span.eligibleForCognition);
  }

  private currentDenyUnion(cut: NonNullable<ReturnType<CognitionDependencies['repository']['getConsolidationCut']>>): readonly string[] {
    const union = [...new Set([...cut.deniedAgentIds, ...this.dependencies.repository.currentConsolidationDeniedAgentIds(cut.inputRevisionIds)])];
    if (union.length > COGNITION_CONSOLIDATION_MAX_DENIED_AGENTS) {
      throw new CognitionConsolidationCutStale('CONSOLIDATION_DENY_CUT_UNBOUNDED');
    }
    return union;
  }

  private readSpans(refs: readonly CognitionTargetSpanRef[]) {
    return this.dependencies.sourceEvidence.read({
      mode: 'EXACT_SPANS',
      purpose: 'COGNITION_CONSOLIDATION',
      evidenceSpanIds: refs.map((ref) => ref.evidenceSpanId),
    }).spans;
  }

  private cutStillCurrent(revisionIds: readonly string[]): boolean {
    const heads = this.dependencies.repository.listRevisionHeads(revisionIds);
    return heads.length === revisionIds.length && heads.every((head) => head.isCurrentHead && head.lifecycle === 'ACTIVE' && !head.deleted);
  }

  private requireCut(operation: CognitionOperationRecord) {
    if (operation.operationKind !== 'CONSOLIDATION') throw new CognitionStateCorrupt();
    const cut = this.dependencies.repository.getConsolidationCut(operation.operationId);
    if (cut === null || cut.cutDigest !== operation.inputDigest) throw new CognitionStateCorrupt();
    return cut;
  }

  private terminateStale(operation: CognitionOperationRecord, claimToken: string, code: string): void {
    this.admission.terminate(operation, claimToken, {
      state: code === 'DISCARDED_DELETED_GENERATION' ? 'discarded_deleted_generation' : 'conflict',
      finalResult: code === 'DISCARDED_DELETED_GENERATION' ? 'REFUSED' : 'CONFLICT_RETRY_REQUIRED',
      detailCode: code,
    });
  }
}
