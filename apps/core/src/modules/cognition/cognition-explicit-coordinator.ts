import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { scheduler } from 'node:timers/promises';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import {
  CognitionModelCallAborted,
  CognitionModelPermanentFailure,
  CognitionModelTransientFailure,
  type CognitionModelCandidateRevision,
} from './cognition-model-port.js';
import {
  CognitionLexicalIndexStale,
  CognitionStateCorrupt,
  CognitionWorkInvariantViolation,
  SOURCE_ROLE_ALLOWED_TYPES,
  TYPE_ALLOWED_INFLUENCE,
  type CognitionTargetSpanRef,
} from './cognition-contract.js';
import {
  COGNITION_INTERPRETATION_MAX_ROUNDS_KEY,
  COGNITION_MODEL_STRUCTURED_REPAIR_KEY,
  COGNITION_MODEL_TOTAL_ATTEMPTS_KEY,
  COGNITION_SEMANTIC_REBASE_MAX_KEY,
} from './cognition-configuration.js';
import type { CognitionOperationRecord } from './cognition-persistence-contract.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import type { CognitionOrganization } from './cognition-organization.js';
import type { CognitionDirectCommandCoordinator } from './cognition-direct-command-coordinator.js';
import type { CognitionAutomaticWorker } from './cognition-automatic-worker.js';
import type { CognitionConsolidationWorker } from './cognition-consolidation-worker.js';
import type { CognitionAdmissionPolicy } from './cognition-admission-policy.js';
import type { CognitionRelationPolicy } from './cognition-relation-policy.js';
import type { CognitionSourceProvenancePolicy } from './cognition-source-provenance-policy.js';
import { cognitionModelCallRecord, resumeSuccessfulModelOutput } from './cognition-model-call-record.js';
import { cognitionRemotePermissionStillValid } from './cognition-remote-permission-fence.js';
import { cognitionModelAttemptObserver, cognitionModelInputBindingDigest } from './cognition-model-attempt-facts.js';
import { resolveCognitionOperationGuidance } from './cognition-policy-port.js';
import { freezeCognitionModelPermission } from './cognition-model-permission.js';
import { CognitionTargetResolver } from './cognition-target-resolver.js';
import { applyJudgmentStandardProposal } from './cognition-judgment-standard-proposal.js';
import {
  CognitionClaimLost,
  CognitionHeadConflict,
  type CognitionOrchestrationOwnerPort,
  isDirectCognitionCommand,
  type AdmittedInterpretation,
  type ProposalCommitOutcome,
} from './cognition-orchestration-internals.js';

const DRIVE_PASS_STATE_GUARD = 8;

export class CognitionExplicitCoordinator {
  private readonly targets: CognitionTargetResolver;

  constructor(
    private readonly dependencies: CognitionDependencies,
    private readonly owner: CognitionOrchestrationOwnerPort,
    private readonly admission: CognitionAdmissionPolicy,
    private readonly automatic: CognitionAutomaticWorker,
    private readonly consolidation: CognitionConsolidationWorker,
    private readonly direct: CognitionDirectCommandCoordinator,
    private readonly relations: CognitionRelationPolicy,
    private readonly provenance: CognitionSourceProvenancePolicy,
    private readonly organization: CognitionOrganization,
  ) {
    this.targets = new CognitionTargetResolver(dependencies, admission, provenance);
  }

  async driveClaimed(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    try {
      for (let guard = 0; guard < DRIVE_PASS_STATE_GUARD; guard += 1) {
        if (guard > 0) await scheduler.yield();
        const current = this.dependencies.repository.getOperation(claim.workId);
        if (current === null || current.claimToken !== claim.claimToken) {
          return;
        }
        const consolidating = current.operationKind === 'CONSOLIDATION';
        const automatic = !consolidating && current.triggerKind === 'AUTOMATIC_WINDOW';
        const command = automatic || consolidating ? null : this.dependencies.repository.findCommandByOperationId(current.operationId);
        switch (current.state) {
          case 'received':
          case 'waiting_for_evidence':
            if (automatic) {
              this.automatic.planWindowPhase(claim.claimToken, current);
            } else if (consolidating) {
              this.consolidation.preparePhase(claim.claimToken, current);
            } else if (command !== null && isDirectCognitionCommand(command.kind)) {
              this.direct.applyDirectCommandPhase(claim.claimToken, current);
            } else {
              await this.targets.resolve(claim.claimToken, current);
            }
            continue;
          case 'target_resolved':
            await this.interpretPhase(claim, current, signal);
            continue;
          case 'retry_pending':
            if (!resumeSuccessfulModelOutput(this.dependencies.repository, current.operationId, claim.claimToken))
              await this.interpretPhase(claim, current, signal);
            continue;
          case 'applying':
            if (!(await cognitionRemotePermissionStillValid(this.dependencies, this.admission, current))) return;
            if (automatic) {
              this.automatic.applyAutomaticPhase(claim.claimToken, current);
            } else if (consolidating) {
              this.consolidation.applyPhase(claim, current);
            } else {
              this.applyPhase(claim.claimToken, current);
            }
            continue;
          default:
            return;
        }
      }
      throw new CognitionWorkInvariantViolation(claim.workId);
    } catch (error) {
      if (error instanceof CognitionClaimLost) return;
      throw error;
    }
  }

  settleLocalQuote(claim: OwnerWorkClaim): boolean {
    return this.targets.settleLocalQuote(claim, (operation) => {
      if (this.interpretationReady(operation, claim.claimToken)) this.settleMissingModel(operation, claim.claimToken);
    });
  }

  private interpretationReady(operation: CognitionOperationRecord, claimToken: string): boolean {
    const refs = operation.targetSpanRefs;
    if (refs.length === 0) {
      throw new CognitionStateCorrupt();
    }
    const maxRounds = operation.effectiveMaxRounds ?? this.dependencies.configuration.effective(COGNITION_INTERPRETATION_MAX_ROUNDS_KEY);
    if (this.dependencies.repository.hasUnsettledModelRound(operation.operationId)) {
      this.admission.terminate(operation, claimToken, {
        state: 'failed',
        finalResult: 'FAILED',
        detailCode: 'UNKNOWN_ATTEMPT',
      });
      return false;
    }
    if (operation.interpretationRounds >= maxRounds) {
      const terminated = this.admission.terminate(operation, claimToken, {
        state: 'failed',
        finalResult: 'FAILED',
        detailCode: 'COGNITION_INTERPRETATION_ROUNDS_EXHAUSTED',
      });
      if (!terminated) return false;
      this.dependencies.onTerminalFailure?.({
        operationId: operation.operationId,
        errorCode: 'COGNITION_INTERPRETATION_ROUNDS_EXHAUSTED',
        attempts: operation.retryCount,
      });
      return false;
    }
    if (this.provenance.barrierTripped(refs, operation.observedDeletionGeneration)) {
      this.admission.terminate(operation, claimToken, {
        state: 'discarded_deleted_generation',
        finalResult: 'REFUSED',
        detailCode: 'DISCARDED_DELETED_GENERATION',
      });
      return false;
    }
    if ([...refs, ...operation.contextSpanRefs].some((ref) => this.dependencies.modelInputSourceAllowed?.(ref.sourceId) === false)) {
      this.admission.terminate(operation, claimToken, { state: 'blocked_permission', finalResult: 'MODEL_PERMISSION_REQUIRED', detailCode: null });
      return false;
    }
    return true;
  }

  private settleMissingModel(operation: CognitionOperationRecord, claimToken: string): void {
    const snapshot = operation.permissionSnapshot;
    this.admission.terminate(operation, claimToken, {
      state: snapshot === null ? 'blocked_model_setup' : 'failed',
      finalResult: snapshot === null ? 'MODEL_SETUP_REQUIRED' : 'FAILED',
      detailCode: snapshot === null ? null : 'MODEL_PROFILE_SNAPSHOT_STALE',
    });
  }

  /** target_resolved / retry_pending → interpreting → applying | retry_pending | terminal. */
  private async interpretPhase(claim: OwnerWorkClaim, operation: CognitionOperationRecord, signal: AbortSignal): Promise<void> {
    const command = this.dependencies.repository.findCommandByOperationId(operation.operationId);
    if (!this.interpretationReady(operation, claim.claimToken)) return;
    let snapshot = operation.permissionSnapshot;
    let model = await this.dependencies.modelResolver(snapshot);
    if (model === null) {
      this.settleMissingModel(operation, claim.claimToken);
      return;
    }
    if (snapshot === null) {
      const modelPurpose = operation.modelPurpose;
      snapshot = freezeCognitionModelPermission(
        model,
        this.dependencies.dataLifecycle,
        this.dependencies.userId(),
        [...operation.targetSpanRefs, ...operation.contextSpanRefs].map((ref) => ref.sourceId),
        modelPurpose,
      );
      if (snapshot === null) {
        this.admission.terminate(operation, claim.claimToken, {
          state: 'blocked_permission',
          finalResult: 'MODEL_PERMISSION_REQUIRED',
          detailCode: null,
        });
        return;
      }
      model = await this.dependencies.modelResolver(snapshot);
      if (model === null) {
        this.admission.terminate(operation, claim.claimToken, {
          state: 'failed',
          finalResult: 'FAILED',
          detailCode: 'MODEL_PROFILE_SNAPSHOT_STALE',
        });
        return;
      }
    }
    let permittedOperation = { ...operation, permissionSnapshot: snapshot };
    if (!(await cognitionRemotePermissionStillValid(this.dependencies, this.admission, permittedOperation))) return;
    const guidanceText = this.policyGuidance(operation, claim.claimToken);
    if (guidanceText === null) return;
    if (operation.operationKind === 'CONSOLIDATION' && !this.consolidation.cutFenceStillValid(operation, claim.claimToken)) return;
    const round = operation.interpretationRounds + 1;
    const frozen = operation.modelPreparation;
    if (
      frozen !== null &&
      (frozen.profileId !== model.profileId ||
        frozen.profileGeneration !== model.profileGeneration ||
        frozen.destinationFingerprint !== model.destinationFingerprint ||
        frozen.capabilityFingerprint !== model.capabilityFingerprint ||
        frozen.targetSpanIds.join('\0') !== operation.targetSpanRefs.map((ref) => ref.evidenceSpanId).join('\0') ||
        frozen.contextSpanIds.join('\0') !== operation.contextSpanRefs.map((ref) => ref.evidenceSpanId).join('\0'))
    ) {
      this.admission.terminate(operation, claim.claimToken, { state: 'failed', finalResult: 'FAILED', detailCode: 'INPUT_UNAVAILABLE' });
      return;
    }
    const spansBundle = this.dependencies.sourceEvidence.read({
      mode: 'EXACT_SPANS',
      purpose:
        operation.operationKind === 'CONSOLIDATION'
          ? 'COGNITION_CONSOLIDATION'
          : operation.triggerKind === 'AUTOMATIC_WINDOW'
            ? 'AUTOMATIC_COVERAGE'
            : 'EXPLICIT_COMMAND',
      evidenceSpanIds: [...operation.targetSpanRefs, ...operation.contextSpanRefs].map((ref) => ref.evidenceSpanId),
    });
    if (spansBundle.spans.length !== operation.targetSpanRefs.length + operation.contextSpanRefs.length) {
      throw new CognitionStateCorrupt();
    }
    let requestCandidates: CognitionModelCandidateRevision[];
    try {
      requestCandidates =
        operation.operationKind === 'CONSOLIDATION'
          ? (this.consolidation.requestCandidates(operation, claim.claimToken) ?? [])
          : frozen === null
            ? this.relations.recallRequestCandidates(operation, spansBundle)
            : (this.relations.readFrozenRequestCandidates(frozen.candidateRevisionIds) ?? []);
    } catch (error) {
      if (error instanceof CognitionLexicalIndexStale) {
        this.admission.deferInterpretForStaleLexicalIndex(operation, claim.claimToken);
        return;
      }
      throw error;
    }
    if (frozen !== null && requestCandidates.map((candidate) => candidate.revisionId).join('\0') !== frozen.candidateRevisionIds.join('\0')) {
      this.admission.terminate(operation, claim.claimToken, { state: 'failed', finalResult: 'FAILED', detailCode: 'INPUT_UNAVAILABLE' });
      return;
    }
    if (operation.operationKind === 'CONSOLIDATION' && requestCandidates.length === 0) return;
    const candidateSources = (candidate: CognitionModelCandidateRevision) =>
      this.provenance.resolve(this.dependencies.repository.listRevisionBasisRefs(candidate.revisionId));
    if (frozen === null) {
      const eligible = requestCandidates.filter((candidate) => {
        const basis = this.dependencies.repository.listRevisionBasisRefs(candidate.revisionId),
          sources = candidateSources(candidate);
        return (
          sources.length === basis.length &&
          sources.every((ref) => this.dependencies.modelInputSourceAllowed?.(ref.sourceId) !== false) &&
          freezeCognitionModelPermission(
            model!,
            this.dependencies.dataLifecycle,
            this.dependencies.userId(),
            sources.map((ref) => ref.sourceId),
            operation.modelPurpose,
          ) !== null
        );
      });
      if (operation.operationKind === 'CONSOLIDATION' && eligible.length !== requestCandidates.length) {
        this.admission.terminate(operation, claim.claimToken, { state: 'blocked_permission', finalResult: 'MODEL_PERMISSION_REQUIRED', detailCode: null });
        return;
      }
      requestCandidates = eligible;
      snapshot = freezeCognitionModelPermission(
        model,
        this.dependencies.dataLifecycle,
        this.dependencies.userId(),
        [...operation.targetSpanRefs, ...operation.contextSpanRefs, ...requestCandidates.flatMap(candidateSources)].map((ref) => ref.sourceId),
        operation.modelPurpose,
      );
      if (snapshot === null) {
        this.admission.terminate(operation, claim.claimToken, { state: 'blocked_permission', finalResult: 'MODEL_PERMISSION_REQUIRED', detailCode: null });
        return;
      }
    }
    permittedOperation = { ...operation, permissionSnapshot: snapshot };
    const request = { ...this.admission.buildModelRequest(command, operation, spansBundle, round, requestCandidates), guidanceText };
    const inputBindingDigest = cognitionModelInputBindingDigest(request);
    if (frozen !== null && frozen.inputBindingDigest !== inputBindingDigest) {
      this.admission.terminate(operation, claim.claimToken, { state: 'failed', finalResult: 'FAILED', detailCode: 'INPUT_UNAVAILABLE' });
      return;
    }
    const preparation = frozen ?? {
      profileId: model.profileId,
      profileGeneration: model.profileGeneration,
      destinationFingerprint: model.destinationFingerprint,
      capabilityFingerprint: model.capabilityFingerprint,
      targetSpanIds: operation.targetSpanRefs.map((ref) => ref.evidenceSpanId),
      contextSpanIds: operation.contextSpanRefs.map((ref) => ref.evidenceSpanId),
      candidateRevisionIds: requestCandidates.map((candidate) => candidate.revisionId),
      referenceTimeMs: request.referenceTimeMs,
      inputBindingDigest,
      attemptLimit: this.dependencies.configuration.effective(COGNITION_MODEL_TOTAL_ATTEMPTS_KEY),
      repairLimit: this.dependencies.configuration.effective(COGNITION_MODEL_STRUCTURED_REPAIR_KEY),
    };
    const prepared = this.dependencies.repository.transact(() => {
      if (frozen === null && this.dependencies.modelProfileCurrent?.(preparation.profileId, preparation.profileGeneration) === false) return false;
      if (frozen === null && !this.dependencies.repository.freezeModelPreparation(operation.operationId, claim.claimToken, preparation)) return false;
      const transitioned = this.dependencies.repository.transitionOperation(operation.operationId, claim.claimToken, {
        state: 'interpreting',
        interpretationRounds: round,
        permissionSnapshot: snapshot,
        lastErrorCode: null,
      });
      if (transitioned && frozen === null && operation.operationKind === 'INTERPRETATION') {
        this.dependencies.policy.prepared({
          operationId: operation.operationId,
          policyCandidateId: operation.policyCandidateId,
          policyEvaluationId: operation.policyEvaluationId,
        });
      }
      return transitioned;
    });
    if (!prepared) return;
    const startedAtMs = Date.now();
    const startedAtMonotonicMs = performance.now();
    const deadlineMs = startedAtMs + model.timeoutMs;
    // Extend the exact claim through the model deadline and settlement transaction.
    const settlementLeaseMs = Math.max(1, claim.leaseUntilMs - startedAtMs);
    if (!this.owner.renewClaim(claim, deadlineMs + settlementLeaseMs)) {
      // Another owner won before egress; never send under a stale claim.
      return;
    }
    const modelCallId = randomUUID();
    const callBase = (latencyMs: number) => ({
      modelCallId,
      operationId: operation.operationId,
      roundNo: round,
      latencyMs,
      profileId: model.profileId,
      profileGeneration: model.profileGeneration,
      callKind: operation.operationKind,
      modelPurpose: operation.modelPurpose,
      inputBindingDigest,
      attemptLimit: preparation.attemptLimit,
      repairLimit: preparation.repairLimit,
      attemptSummary: this.dependencies.repository.modelAttemptSummary(modelCallId),
      createdAtMs: Date.now(),
    });
    try {
      const result = await model.adapter.interpret(request, {
        deadlineMs,
        signal,
        attemptLimit: preparation.attemptLimit,
        repairLimit: preparation.repairLimit,
        attempt: cognitionModelAttemptObserver(this.dependencies, permittedOperation, model, modelCallId, round),
      });
      if (!(await cognitionRemotePermissionStillValid(this.dependencies, this.admission, permittedOperation))) return;
      if (this.policyGuidance(operation, claim.claimToken) === null) return;
      if (operation.operationKind === 'CONSOLIDATION' && !this.consolidation.cutFenceStillValid(operation, claim.claimToken)) return;
      const batch = this.admission.validateModelBatch(result.batch, request, result.httpAttempts);
      const latencyMs = Math.trunc(performance.now() - startedAtMonotonicMs);
      // A mid-call delete/claim loss rolls back the whole post-call owner transaction.
      this.dependencies.repository.transact(() => {
        const transitioned = this.dependencies.repository.transitionOperation(operation.operationId, claim.claimToken, {
          state: 'applying',
        });
        if (!transitioned) {
          throw new CognitionClaimLost();
        }
        this.dependencies.repository.insertModelCall(
          cognitionModelCallRecord(
            {
              ...callBase(latencyMs),
              outcome: {
                httpAttempts: result.httpAttempts,
                repairUsed: result.repairsUsed,
                status: 'SUCCEEDED',
                errorCode: null,
              },
              createdAtMs: Date.now(),
            },
            {
              windowContentResult: batch.windowContentResult ?? null,
              windowBoundaryReview: batch.windowBoundaryReview ?? null,
              consolidationJudgment: batch.consolidationJudgment ?? null,
            },
          ),
        );
        for (const displayName of batch.topicSuggestions ?? []) this.organization.suggestTopic(displayName, operation.operationId);
        for (const interpretation of batch.interpretations) {
          this.dependencies.repository.insertInterpretation({
            interpretationId: randomUUID(),
            operationId: operation.operationId,
            modelCallId,
            roundNo: round,
            statement: interpretation.statement,
            proposedType: interpretation.type,
            applicability: interpretation.applicability,
            proposedAllowedInfluence: [...interpretation.allowedInfluence],
            temporalValidity: interpretation.temporalValidity,
            uncertainty: 1 - interpretation.confidence,
            assertionStatus: interpretation.assertionStatus,
            rationaleSummary: interpretation.rationaleSummary,
            targetSpanIds: [...interpretation.targetSpanIds],
            sourceRevisionIds: [...interpretation.sourceRevisionIds],
            relationJudgments: [...interpretation.relations],
            judgmentStandard: interpretation.judgmentStandard ?? null,
            createdAtMs: Date.now(),
          });
        }
      });
    } catch (error) {
      if (error instanceof CognitionClaimLost) {
        return;
      }
      const latencyMs = Math.trunc(performance.now() - startedAtMonotonicMs);
      if (error instanceof CognitionModelTransientFailure || error instanceof CognitionModelCallAborted) {
        const aborted = error instanceof CognitionModelCallAborted;
        this.dependencies.repository.transact(() => {
          if (
            !this.dependencies.repository.transitionOperation(operation.operationId, claim.claimToken, {
              state: 'retry_pending',
              nextRunAtMs: Date.now() + this.dependencies.retryPolicy.delayMs(round, operation.operationId),
              lastErrorCode: error.code,
              releaseClaim: true,
            })
          )
            return;
          this.dependencies.repository.insertModelCall(
            cognitionModelCallRecord({
              ...callBase(latencyMs),
              outcome: {
                httpAttempts: this.dependencies.repository.modelAttemptSummary(modelCallId).attempts || (aborted ? 0 : error.attemptsUsed),
                repairUsed: 0,
                status: aborted ? 'ABORTED' : 'TRANSIENT_FAILURE',
                errorCode: error.code,
              },
              createdAtMs: Date.now(),
            }),
          );
        });
        return;
      }
      if (error instanceof CognitionModelPermanentFailure) {
        const terminated = this.dependencies.repository.transact(() => {
          if (
            !this.admission.terminate(operation, claim.claimToken, {
              state: 'failed',
              finalResult: 'FAILED',
              detailCode: error.code,
            })
          )
            return false;
          this.dependencies.repository.insertModelCall(
            cognitionModelCallRecord({
              ...callBase(latencyMs),
              outcome: {
                httpAttempts: this.dependencies.repository.modelAttemptSummary(modelCallId).attempts || error.attemptsUsed,
                repairUsed: 0,
                status: 'PERMANENT_FAILURE',
                errorCode: error.code,
              },
              createdAtMs: Date.now(),
            }),
          );
          return true;
        });
        if (!terminated) return;
        this.dependencies.onTerminalFailure?.({
          operationId: operation.operationId,
          errorCode: error.code,
          attempts: operation.retryCount,
        });
        return;
      }
      throw error;
    }
  }

  private policyGuidance(operation: CognitionOperationRecord, claimToken: string): string | null {
    const guidance = resolveCognitionOperationGuidance(this.dependencies.policy, operation, Date.now());
    if (guidance === null) {
      this.admission.terminate(operation, claimToken, { state: 'failed', finalResult: 'FAILED', detailCode: 'POLICY_INVALIDATED' });
    }
    return guidance;
  }

  /** applying → completed | discarded | failed (the commit transaction). */
  private applyPhase(claimToken: string, operation: CognitionOperationRecord): void {
    if (this.policyGuidance(operation, claimToken) === null) return;
    const command = this.admission.requireCommand(operation.operationId);
    const refs = operation.targetSpanRefs;
    const refsById = new Map(refs.map((ref) => [ref.evidenceSpanId, ref]));
    const modelOutput = this.dependencies.repository.successfulModelOutput(operation.operationId);
    if (modelOutput === null) throw new CognitionStateCorrupt();
    const interpretations = modelOutput.interpretations;
    if (interpretations.length === 0) {
      throw new CognitionStateCorrupt();
    }
    if (operation.modelPurpose === 'JUDGMENT_STANDARD_EXTRACTION') {
      applyJudgmentStandardProposal({
        claimToken,
        operation,
        commandId: command.commandId,
        refs,
        refsById,
        interpretations,
        dependencies: this.dependencies,
        admission: this.admission,
        provenance: this.provenance,
      });
      return;
    }
    const spanRoles = new Map(
      this.dependencies.sourceEvidence
        .read({
          mode: 'EXACT_SPANS',
          purpose: 'EXPLICIT_COMMAND',
          evidenceSpanIds: refs.map((ref) => ref.evidenceSpanId),
        })
        .spans.map((span) => [span.evidenceSpanId, span.role] as const),
    );

    const admitted: AdmittedInterpretation[] = [];
    const workshop: AdmittedInterpretation[] = [];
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
        continue;
      }
      const influence = interpretation.proposedAllowedInfluence.filter((entry) => TYPE_ALLOWED_INFLUENCE[interpretation.proposedType].includes(entry));
      if (influence.length === 0) {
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
        continue;
      }
      admitted.push(candidate);
    }
    if (admitted.length === 0) {
      if (workshop.length > 0) {
        this.applyWorkshopOnly(claimToken, operation, command.commandId, refs, refsById, workshop);
        return;
      }
      this.admission.terminate(operation, claimToken, {
        state: 'failed',
        finalResult: 'FAILED',
        detailCode: 'COGNITION_NO_ADMISSIBLE_INTERPRETATION',
      });
      this.dependencies.onTerminalFailure?.({
        operationId: operation.operationId,
        errorCode: 'COGNITION_NO_ADMISSIBLE_INTERPRETATION',
        attempts: operation.retryCount,
      });
      return;
    }
    const winner = admitted[0];
    if (winner === undefined) {
      throw new CognitionStateCorrupt();
    }
    const rest = admitted.slice(1);
    const now = Date.now();
    let finalized: 'LOST' | 'DONE';
    try {
      finalized = this.dependencies.repository.transact((): 'LOST' | 'DONE' => {
        const current = this.dependencies.repository.getOperation(operation.operationId);
        if (current === null || current.claimToken !== claimToken || current.state !== 'applying') {
          // A delete sweep won the race; it already finalized the command.
          return 'LOST';
        }
        // The commit re-checks: evidence still present and eligible, and the
        // deletion barrier has not advanced since the trigger observed it.
        const spansNow = this.dependencies.sourceEvidence.read({
          mode: 'EXACT_SPANS',
          purpose: 'EXPLICIT_COMMAND',
          evidenceSpanIds: [...winner.citedSpanIds],
        });
        const evidenceGone = spansNow.spans.length !== winner.citedSpanIds.length || spansNow.spans.some((span) => !span.eligibleForCognition);
        if (this.provenance.barrierTripped(refs, current.observedDeletionGeneration)) {
          this.admission.transitionTerminalLocked(current, claimToken, command.commandId, {
            state: 'discarded_deleted_generation',
            finalResult: 'REFUSED',
            detailCode: 'DISCARDED_DELETED_GENERATION',
          });
          return 'DONE';
        }
        if (evidenceGone) {
          this.admission.transitionTerminalLocked(current, claimToken, command.commandId, {
            state: 'failed',
            finalResult: 'FAILED',
            detailCode: 'COGNITION_EVIDENCE_VANISHED',
          });
          return 'DONE';
        }
        const decision = this.relations.decideProposalCommit(
          {
            operation,
            admitted: winner,
            assertion: winner.interpretation.proposedType === 'WorldClaim' ? 'SOURCE_ASSERTED_UNVERIFIED' : 'USER_CONFIRMED',
            refsById,
          },
          { byIdentity: new Map(), byDigest: new Map() },
        );
        if (decision.outcome === 'MERGED') throw new CognitionStateCorrupt();
        const appliedRevisionId = this.admission.applyProposalDecision(operation, decision, now, {
          spent: 0,
          max: this.dependencies.configuration.effective(COGNITION_SEMANTIC_REBASE_MAX_KEY),
        });
        const outcome: ProposalCommitOutcome =
          decision.outcome === 'NO_CHANGE'
            ? { outcome: 'NO_CHANGE', cognitionId: decision.cognitionId }
            : decision.outcome === 'REINFORCED'
              ? {
                  outcome: 'REINFORCED',
                  cognitionId: decision.cognitionId,
                  revisionId: appliedRevisionId ?? decision.successorRevisionId,
                }
              : {
                  outcome: 'COMMITTED_NEW',
                  cognitionId: decision.cognitionId,
                  revisionId: decision.revisionId,
                };
        if (outcome.outcome === 'NO_CHANGE') {
          // Exact idempotent convergence (command replay or a Hook/MCP race).
          this.admission.transitionTerminalLocked(current, claimToken, command.commandId, {
            state: 'completed',
            finalResult: 'NO_CHANGE',
            detailCode: 'NO_CHANGE_IDEMPOTENT',
            cognitionId: outcome.cognitionId,
          });
          return 'DONE';
        }
        this.admission.recordExplicitSegments(
          winner.citedSpanIds.map((spanId) => {
            const ref = refsById.get(spanId);
            if (ref === undefined) {
              throw new CognitionStateCorrupt();
            }
            return ref;
          }),
          operation.operationId,
          now,
          {
            kind: 'EXPLICIT_HANDLED',
            committedCognitionIds: outcome.outcome === 'COMMITTED_NEW' ? [outcome.cognitionId] : [],
            reinforcedCognitionIds: outcome.outcome === 'REINFORCED' ? [outcome.cognitionId] : [],
            reviewCandidateCount: workshop.length + rest.length,
          },
        );
        // Procedure hypotheses and non-winning admissible interpretations remain
        // reviewable Workshop proposals with an immutable admission trace.
        for (const deferred of [...workshop, ...rest]) {
          this.admission.deferWorkshopProposal(operation, deferred, now);
        }
        this.admission.transitionTerminalLocked(current, claimToken, command.commandId, {
          state: 'completed',
          finalResult: 'SAVED',
          detailCode: outcome.outcome === 'REINFORCED' ? 'REINFORCED_EXISTING_COGNITION' : null,
          cognitionId: outcome.cognitionId,
          resultRevisionId: outcome.revisionId,
        });
        return 'DONE';
      });
    } catch (error) {
      if (error instanceof CognitionLexicalIndexStale) {
        // The lexical watermark lags: retry with a bound, never dedupe
        // against a stale index or a bare statement digest.
        this.automatic.deferForStaleLexicalIndex(operation, claimToken);
        return;
      }
      if (error instanceof CognitionHeadConflict) {
        this.admission.terminate(operation, claimToken, {
          state: 'conflict',
          finalResult: 'CONFLICT_RETRY_REQUIRED',
          detailCode: null,
        });
        return;
      }
      throw error;
    }
    if (finalized === 'DONE') {
      return;
    }
    // 'LOST': the sweep owns the terminal transition now.
  }

  /** Commits a procedure-only explicit result to Workshop, never to final cognition truth. */
  private applyWorkshopOnly(
    claimToken: string,
    operation: CognitionOperationRecord,
    commandId: string,
    refs: readonly CognitionTargetSpanRef[],
    refsById: ReadonlyMap<string, CognitionTargetSpanRef>,
    workshop: readonly AdmittedInterpretation[],
  ): void {
    const now = Date.now();
    this.dependencies.repository.transact(() => {
      const current = this.dependencies.repository.getOperation(operation.operationId);
      if (current === null || current.claimToken !== claimToken || current.state !== 'applying') {
        return;
      }
      if (this.provenance.barrierTripped(refs, current.observedDeletionGeneration)) {
        this.admission.transitionTerminalLocked(current, claimToken, commandId, {
          state: 'discarded_deleted_generation',
          finalResult: 'REFUSED',
          detailCode: 'DISCARDED_DELETED_GENERATION',
        });
        return;
      }
      const citedSpanIds = [...new Set(workshop.flatMap((candidate) => [...candidate.citedSpanIds]))];
      const spansNow = this.dependencies.sourceEvidence.read({
        mode: 'EXACT_SPANS',
        purpose: 'EXPLICIT_COMMAND',
        evidenceSpanIds: citedSpanIds,
      });
      if (spansNow.spans.length !== citedSpanIds.length || spansNow.spans.some((span) => !span.eligibleForCognition)) {
        this.admission.transitionTerminalLocked(current, claimToken, commandId, {
          state: 'failed',
          finalResult: 'FAILED',
          detailCode: 'COGNITION_EVIDENCE_VANISHED',
        });
        return;
      }
      for (const candidate of workshop) {
        this.admission.deferWorkshopProposal(operation, candidate, now);
      }
      this.admission.recordExplicitSegments(
        citedSpanIds.map((spanId) => {
          const ref = refsById.get(spanId);
          if (ref === undefined) {
            throw new CognitionStateCorrupt();
          }
          return ref;
        }),
        operation.operationId,
        now,
        {
          kind: 'EXPLICIT_HANDLED',
          committedCognitionIds: [],
          reinforcedCognitionIds: [],
          reviewCandidateCount: workshop.length,
        },
      );
      this.admission.transitionTerminalLocked(current, claimToken, commandId, {
        state: 'completed',
        finalResult: 'SAVED_WITH_LIMITS',
        detailCode: 'PROCEDURE_HYPOTHESIS_DEFERRED_TO_WORKSHOP',
      });
    });
  }
}
