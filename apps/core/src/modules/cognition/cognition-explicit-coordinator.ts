import { createHash, randomUUID } from 'node:crypto';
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
  TERMINAL_STATE_TO_FINAL_RESULT,
  TYPE_ALLOWED_INFLUENCE,
  type CognitionTargetSpanRef,
} from './cognition-contract.js';
import {
  COGNITION_INTERPRETATION_MAX_ROUNDS_KEY,
  COGNITION_SEMANTIC_REBASE_MAX_KEY,
} from './cognition-configuration.js';
import type { CognitionOperationRecord } from './cognition-persistence-contract.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import type { CognitionDirectCommandCoordinator } from './cognition-direct-command-coordinator.js';
import type { CognitionAutomaticWorker } from './cognition-automatic-worker.js';
import type { CognitionAdmissionPolicy } from './cognition-admission-policy.js';
import type { CognitionRelationPolicy } from './cognition-relation-policy.js';
import type { CognitionSourceProvenancePolicy } from './cognition-source-provenance-policy.js';
import {
  ExactQuoteIndexUnavailable,
  ExactQuoteTooShort,
} from '../source-evidence/source-evidence-values.js';
import {
  ClaimLostDuringModelCall,
  CognitionHeadConflict,
  type CognitionOrchestrationOwnerPort,
  isDirectCognitionCommand,
  type AdmittedInterpretation,
  type ProposalCommitOutcome,
} from './cognition-orchestration-internals.js';

const DRIVE_PASS_STATE_GUARD = 8;

export class CognitionExplicitCoordinator {
  constructor(
    private readonly dependencies: CognitionDependencies,
    private readonly owner: CognitionOrchestrationOwnerPort,
    private readonly admission: CognitionAdmissionPolicy,
    private readonly automatic: CognitionAutomaticWorker,
    private readonly direct: CognitionDirectCommandCoordinator,
    private readonly relations: CognitionRelationPolicy,
    private readonly provenance: CognitionSourceProvenancePolicy,
  ) {}

  async driveClaimed(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    for (let guard = 0; guard < DRIVE_PASS_STATE_GUARD; guard += 1) {
      if (guard > 0) await scheduler.yield();
      const current = this.dependencies.repository.getOperation(claim.workId);
      if (current === null || current.claimToken !== claim.claimToken) {
        return;
      }
      const automatic = current.triggerKind === 'AUTOMATIC_WINDOW';
      const command = automatic
        ? null
        : this.dependencies.repository.findCommandByOperationId(current.operationId);
      switch (current.state) {
        case 'received':
        case 'waiting_for_evidence':
          if (automatic) {
            this.automatic.planWindowPhase(claim.claimToken, current);
          } else if (command !== null && isDirectCognitionCommand(command.kind)) {
            this.direct.applyDirectCommandPhase(claim.claimToken, current);
          } else {
            await this.resolveTargetPhase(claim.claimToken, current);
          }
          continue;
        case 'target_resolved':
        case 'retry_pending':
          await this.interpretPhase(claim, current, signal);
          continue;
        case 'applying':
          if (automatic) {
            this.automatic.applyAutomaticPhase(claim.claimToken, current);
          } else {
            this.applyPhase(claim.claimToken, current);
          }
          continue;
        default:
          return;
      }
    }
    throw new CognitionWorkInvariantViolation(claim.workId);
  }

    /** received / waiting_for_evidence → target_resolved | waiting | needs_target. */
  private async resolveTargetPhase(
    claimToken: string,
    operation: CognitionOperationRecord,
  ): Promise<void> {
    const command = this.admission.requireCommand(operation.operationId);
    const terminateAs = (
      state: 'needs_target' | 'discarded_deleted_generation',
      detailCode: string,
    ): void => {
      this.admission.terminate(operation, claimToken, {
        state,
        finalResult: TERMINAL_STATE_TO_FINAL_RESULT[state],
        detailCode,
      });
    };
    const waitOrTimeout = (detailCode: string): void => {
      const now = Date.now();
      const deadline = operation.createdAtMs + this.dependencies.evidenceWaitMaxMs();
      if (now >= deadline) {
        terminateAs('needs_target', detailCode);
        return;
      }
      this.dependencies.repository.transitionOperation(operation.operationId, claimToken, {
        state: 'waiting_for_evidence',
        nextRunAtMs: now + this.dependencies.retryPolicy.delayMs(1, operation.operationId),
        waitingDeadlineMs: deadline,
        lastErrorCode: null,
        releaseClaim: true,
      });
    };
    const resolveTo = (refs: readonly CognitionTargetSpanRef[]): void => {
      // The barrier observation was frozen at submit: any barrier — older
      // than the command or landing right now — refuses the work instead of
      // resurrecting deleted content into a cognition.
      if (this.provenance.barrierTripped(refs, operation.observedDeletionGeneration)) {
        terminateAs('discarded_deleted_generation', 'DISCARDED_DELETED_GENERATION');
        return;
      }
      this.dependencies.repository.transact(() => {
        this.dependencies.repository.updateTriggerTargetRefs(
          operation.triggerId,
          refs[0]?.sourceRevisionId ?? null,
          refs,
          [],
          operation.observedDeletionGeneration,
        );
        this.dependencies.repository.transitionOperation(operation.operationId, claimToken, {
          state: 'target_resolved',
          nextRunAtMs: null,
          waitingDeadlineMs: null,
          lastErrorCode: null,
        });
      });
    };
    const hint = command.targetHint;
    if (hint === null) {
      if (command.channel === 'HOOK') {
        // Target priority level 3 (F1-06): the Hook-detected intent targets
        // the bounded most recent eligible Agent reply in the single user
        // space — never a guessed native session or the whole conversation.
        const recent = this.dependencies.sourceEvidence.findLatestRoleSpan(
          'AGENT_GENERATED',
        );
        if (recent !== null && recent.eligibleForCognition) {
          resolveTo([
            {
              evidenceSpanId: recent.evidenceSpanId,
              sourceRevisionId: recent.sourceRevisionId,
              sourceId: recent.sourceId,
            },
          ]);
          return;
        }
      }
      terminateAs('needs_target', 'TARGET_HINT_MISSING');
      return;
    }
    if (hint.kind === 'EVIDENCE_REFS') {
      const bundle = this.dependencies.sourceEvidence.read({
        mode: 'EXACT_SPANS',
        purpose: 'EXPLICIT_COMMAND',
        evidenceSpanIds: hint.evidenceSpanIds,
      });
      if (bundle.spans.length !== hint.evidenceSpanIds.length) {
        waitOrTimeout('TARGET_EVIDENCE_REF_NOT_FOUND');
        return;
      }
      if (bundle.spans.some((span) => !span.eligibleForCognition || !this.admission.modelRoleFor(span.role))) {
        terminateAs('needs_target', 'TARGET_EVIDENCE_INELIGIBLE');
        return;
      }
      resolveTo(
        bundle.spans.map((span) => ({
          evidenceSpanId: span.evidenceSpanId,
          sourceRevisionId: span.sourceRevisionId,
          sourceId: span.sourceId,
        })),
      );
      return;
    }
    if (hint.kind === 'COGNITION_ID') {
      // Direct commands are dispatched before target resolution. Reaching
      // this branch means a non-direct command carried an invalid target.
      throw new CognitionStateCorrupt();
    }
    let resolution: Awaited<ReturnType<CognitionDependencies['sourceEvidence']['resolveExactQuote']>>;
    try {
      resolution = await this.dependencies.sourceEvidence.resolveExactQuote({ quote: hint.quote });
    } catch (error) {
      if (error instanceof ExactQuoteTooShort) {
        terminateAs('needs_target', 'TARGET_QUOTE_TOO_SHORT');
        return;
      }
      if (error instanceof ExactQuoteIndexUnavailable && error.readiness === 'UPDATING') {
        waitOrTimeout('TARGET_QUOTE_INDEX_UPDATING');
        return;
      }
      throw error;
    }
    if (resolution.outcome === 'NOT_FOUND') {
      waitOrTimeout('TARGET_QUOTE_NOT_FOUND');
      return;
    }
    if (resolution.outcome === 'AMBIGUOUS') {
      terminateAs('needs_target', 'TARGET_QUOTE_AMBIGUOUS');
      return;
    }
    if (!resolution.span.eligibleForCognition || !this.admission.modelRoleFor(resolution.span.role)) {
      terminateAs('needs_target', 'TARGET_EVIDENCE_INELIGIBLE');
      return;
    }
    resolveTo([
      {
        evidenceSpanId: resolution.span.evidenceSpanId,
        sourceRevisionId: resolution.span.sourceRevisionId,
        sourceId: resolution.span.sourceId,
      },
    ]);
  }

  /** target_resolved / retry_pending → interpreting → applying | retry_pending | terminal. */
  private async interpretPhase(
    claim: OwnerWorkClaim,
    operation: CognitionOperationRecord,
    signal: AbortSignal,
  ): Promise<void> {
    const command = this.dependencies.repository.findCommandByOperationId(operation.operationId);
    const refs = operation.targetSpanRefs;
    if (refs.length === 0) {
      throw new CognitionStateCorrupt();
    }
    const maxRounds = this.dependencies.configuration.effective(
      COGNITION_INTERPRETATION_MAX_ROUNDS_KEY,
    );
    if (operation.interpretationRounds >= maxRounds) {
      this.admission.terminate(operation, claim.claimToken, {
        state: 'failed',
        finalResult: 'FAILED',
        detailCode: 'COGNITION_INTERPRETATION_ROUNDS_EXHAUSTED',
      });
      this.dependencies.onTerminalFailure?.({
        operationId: operation.operationId,
        errorCode: 'COGNITION_INTERPRETATION_ROUNDS_EXHAUSTED',
        attempts: operation.retryCount,
      });
      return;
    }
    // The delete barrier precedes any model call, unconditionally.
    if (this.provenance.barrierTripped(refs, operation.observedDeletionGeneration)) {
      this.admission.terminate(operation, claim.claimToken, {
        state: 'discarded_deleted_generation',
        finalResult: 'REFUSED',
        detailCode: 'DISCARDED_DELETED_GENERATION',
      });
      return;
    }
    let snapshot = operation.permissionSnapshot;
    let model = await this.dependencies.modelResolver(snapshot);
    if (model === null) {
      this.admission.terminate(operation, claim.claimToken, {
        state: snapshot === null ? 'blocked_model_setup' : 'failed',
        finalResult: snapshot === null ? 'MODEL_SETUP_REQUIRED' : 'FAILED',
        detailCode: snapshot === null ? null : 'MODEL_PROFILE_SNAPSHOT_STALE',
      });
      return;
    }
    // Prospective permission: a started operation keeps its frozen snapshot;
    // a never-started one is re-judged now.
    if (snapshot === null) {
      const eligibility = this.dependencies.dataLifecycle.checkEligibility({
        useKind: 'MODEL_PROCESSING',
        userId: this.dependencies.userId(),
        scope: exactDataUseScope({
          processingLocation: 'REMOTE',
          provider: model.profileId,
          profileGeneration: model.profileGeneration,
        }),
      });
      if (!eligibility.eligible) {
        this.admission.terminate(operation, claim.claimToken, {
          state: 'blocked_permission',
          finalResult: 'MODEL_PERMISSION_REQUIRED',
          detailCode: null,
        });
        return;
      }
      snapshot = {
        generation: eligibility.generation,
        matchedPermissionIds: eligibility.matchedPermissionIds,
        providerId: model.profileId,
        profileGeneration: model.profileGeneration,
        processingLocation: 'REMOTE',
        destinationFingerprint: model.destinationFingerprint,
        capabilityFingerprint: model.capabilityFingerprint,
      };
      // Close the active-profile race before any body leaves the process.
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
    const round = operation.interpretationRounds + 1;
    const spansBundle = this.dependencies.sourceEvidence.read({
      mode: 'EXACT_SPANS',
      purpose:
        operation.triggerKind === 'AUTOMATIC_WINDOW' ? 'AUTOMATIC_COVERAGE' : 'EXPLICIT_COMMAND',
      evidenceSpanIds: [...operation.targetSpanRefs, ...operation.contextSpanRefs].map(
        (ref) => ref.evidenceSpanId,
      ),
    });
    if (spansBundle.spans.length !== operation.targetSpanRefs.length + operation.contextSpanRefs.length) {
      throw new CognitionStateCorrupt();
    }
    // Current global heads the model may judge relations against after the
    // owner has revalidated typed applicability and temporal validity.
    // against. The recall fails closed while the lexical watermark lags —
    // before the model call, so no round is burned on a stale index.
    let requestCandidates: CognitionModelCandidateRevision[];
    try {
      requestCandidates = this.relations.recallRequestCandidates(operation, spansBundle);
    } catch (error) {
      if (error instanceof CognitionLexicalIndexStale) {
        this.admission.deferInterpretForStaleLexicalIndex(operation, claim.claimToken);
        return;
      }
      throw error;
    }
    const request = this.admission.buildModelRequest(command, operation, spansBundle, round, requestCandidates);
    this.dependencies.repository.transitionOperation(operation.operationId, claim.claimToken, {
      state: 'interpreting',
      interpretationRounds: round,
      permissionSnapshot: snapshot,
      lastErrorCode: null,
    });
    const startedAtMs = Date.now();
    const deadlineMs = startedAtMs + this.dependencies.modelTimeoutMs();
    // A work lease protects exclusive ownership; it is not the user-configured
    // HTTP deadline. Before outbound I/O, extend the exact held claim through
    // the configured model window and retain the original lease duration for
    // the post-response owner transaction. Without this CAS renewal, a valid
    // 120s model timeout is silently clipped by the normal 30s work lease.
    const settlementLeaseMs = Math.max(1, claim.leaseUntilMs - startedAtMs);
    if (!this.owner.renewClaim(claim, deadlineMs + settlementLeaseMs)) {
      // Another owner/recovery path won the claim before model I/O. It owns
      // the next transition; never send a duplicated request under a stale
      // token.
      return;
    }
    try {
      const result = await model.adapter.interpret(request, { deadlineMs, signal });
      // A profile edit/retire during the request invalidates the result. The
      // call may finish under prospective permission, but stale output never
      // enters Cognition or becomes a reusable model-call success receipt.
      if (await this.dependencies.modelResolver(snapshot) === null) {
        throw new CognitionModelPermanentFailure(
          'MODEL_PROFILE_SNAPSHOT_STALE',
          'the frozen model profile changed before the result could commit',
          null,
          result.httpAttempts,
        );
      }
      const batch = this.admission.validateModelBatch(result.batch, request, result.httpAttempts);
      const latencyMs = Date.now() - startedAtMs;
      const modelCallId = randomUUID();
      // Claim-lost rollback: a delete sweep that landed mid-call wins; the
      // whole post-call write (model call record, interpretations, applying
      // transition) rolls back together.
      this.dependencies.repository.transact(() => {
        const transitioned = this.dependencies.repository.transitionOperation(
          operation.operationId,
          claim.claimToken,
          { state: 'applying' },
        );
        if (!transitioned) {
          throw new ClaimLostDuringModelCall();
        }
        this.dependencies.repository.insertModelCall({
          modelCallId,
          operationId: operation.operationId,
          roundNo: round,
          httpAttempts: result.httpAttempts,
          repairUsed: result.repairsUsed,
          latencyMs,
          status: 'SUCCEEDED',
          errorCode: null,
          modelRole: 'INTERPRETATION',
          modelProfileFingerprint: modelProfileFingerprint(model.profileId, model.profileGeneration),
          inputTokenCount: null,
          outputTokenCount: null,
          costMicrounits: null,
          createdAtMs: Date.now(),
        });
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
            relationKind: interpretation.relation?.kind ?? null,
            relationRevisionId: interpretation.relation?.revisionId ?? null,
            relationConfidence: interpretation.relation?.confidence ?? null,
            relationExplanation: interpretation.relation?.explanation ?? null,
            createdAtMs: Date.now(),
          });
        }
      });
    } catch (error) {
      if (error instanceof ClaimLostDuringModelCall) {
        return;
      }
      const latencyMs = Date.now() - startedAtMs;
      if (error instanceof CognitionModelTransientFailure || error instanceof CognitionModelCallAborted) {
        const aborted = error instanceof CognitionModelCallAborted;
        this.dependencies.repository.transact(() => {
          this.dependencies.repository.insertModelCall({
            modelCallId: randomUUID(),
            operationId: operation.operationId,
            roundNo: round,
            httpAttempts: aborted ? 0 : error.attemptsUsed,
            repairUsed: 0,
            latencyMs,
            status: aborted ? 'ABORTED' : 'TRANSIENT_FAILURE',
            errorCode: error.code,
            modelRole: 'INTERPRETATION',
            modelProfileFingerprint: modelProfileFingerprint(model.profileId, model.profileGeneration),
            inputTokenCount: null,
            outputTokenCount: null,
            costMicrounits: null,
            createdAtMs: Date.now(),
          });
          this.dependencies.repository.transitionOperation(operation.operationId, claim.claimToken, {
            state: 'retry_pending',
            nextRunAtMs:
              Date.now() + this.dependencies.retryPolicy.delayMs(round, operation.operationId),
            lastErrorCode: error.code,
            releaseClaim: true,
          });
        });
        return;
      }
      if (error instanceof CognitionModelPermanentFailure) {
        this.dependencies.repository.transact(() => {
          this.dependencies.repository.insertModelCall({
            modelCallId: randomUUID(),
            operationId: operation.operationId,
            roundNo: round,
            httpAttempts: error.attemptsUsed,
            repairUsed: 0,
            latencyMs,
            status: 'PERMANENT_FAILURE',
            errorCode: error.code,
            modelRole: 'INTERPRETATION',
            modelProfileFingerprint: modelProfileFingerprint(model.profileId, model.profileGeneration),
            inputTokenCount: null,
            outputTokenCount: null,
            costMicrounits: null,
            createdAtMs: Date.now(),
          });
        });
        this.admission.terminate(operation, claim.claimToken, {
          state: 'failed',
          finalResult: 'FAILED',
          detailCode: error.code,
        });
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

  /** applying → completed | discarded | failed (the commit transaction). */
  private applyPhase(claimToken: string, operation: CognitionOperationRecord): void {
    const command = this.admission.requireCommand(operation.operationId);
    const refs = operation.targetSpanRefs;
    const refsById = new Map(refs.map((ref) => [ref.evidenceSpanId, ref]));
    const rounds = this.dependencies.repository.listInterpretations(operation.operationId);
    const latestRound = Math.max(...rounds.map((entry) => entry.roundNo));
    const interpretations = rounds.filter((entry) => entry.roundNo === latestRound);
    if (interpretations.length === 0) {
      throw new CognitionStateCorrupt();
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
    let skippedUncertain = 0;
    let skippedCapped = 0;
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
      if (
        ![...citedRoles].every((role) => SOURCE_ROLE_ALLOWED_TYPES[role].includes(interpretation.proposedType))
      ) {
        skippedCapped += 1;
        continue;
      }
      const influence = interpretation.proposedAllowedInfluence.filter((entry) =>
        TYPE_ALLOWED_INFLUENCE[interpretation.proposedType].includes(entry),
      );
      if (influence.length === 0) {
        skippedCapped += 1;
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
        skippedUncertain += 1;
        continue;
      }
      admitted.push(candidate);
    }
    if (admitted.length === 0) {
      if (workshop.length > 0) {
        this.applyWorkshopOnly(
          claimToken,
          operation,
          command.commandId,
          refs,
          refsById,
          workshop,
        );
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
      if (
        current === null ||
        current.claimToken !== claimToken ||
        current.state !== 'applying'
      ) {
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
      const evidenceGone =
        spansNow.spans.length !== winner.citedSpanIds.length ||
        spansNow.spans.some((span) => !span.eligibleForCognition);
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
          assertion:
            winner.interpretation.proposedType === 'WorldClaim'
              ? 'SOURCE_ASSERTED_UNVERIFIED'
              : 'USER_CONFIRMED',
          refsById,
        },
        { byIdentity: new Map(), byDigest: new Map() },
      );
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
      // A handled explicit target is recorded as a non-contiguous EXPLICIT
      // segment; it never advances the AUTOMATIC cursor.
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
      );
      // Procedure hypotheses and non-winning admissible interpretations remain
      // reviewable Workshop proposals with an immutable admission trace.
      for (const deferred of [...workshop, ...rest]) {
        this.admission.deferWorkshopProposal(operation, deferred, now);
      }
      this.admission.transitionTerminalLocked(current, claimToken, command.commandId, {
        state: 'completed',
        finalResult:
          outcome.outcome === 'REINFORCED'
            ? 'SAVED'
            : 'SAVED',
        detailCode:
          outcome.outcome === 'REINFORCED'
            ? 'REINFORCED_EXISTING_COGNITION'
            : null,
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
      if (
        current === null ||
        current.claimToken !== claimToken ||
        current.state !== 'applying'
      ) {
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
      const citedSpanIds = [
        ...new Set(workshop.flatMap((candidate) => [...candidate.citedSpanIds])),
      ];
      const spansNow = this.dependencies.sourceEvidence.read({
        mode: 'EXACT_SPANS',
        purpose: 'EXPLICIT_COMMAND',
        evidenceSpanIds: citedSpanIds,
      });
      if (
        spansNow.spans.length !== citedSpanIds.length ||
        spansNow.spans.some((span) => !span.eligibleForCognition)
      ) {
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
      );
      this.admission.transitionTerminalLocked(current, claimToken, commandId, {
        state: 'completed',
        finalResult: 'SAVED_WITH_LIMITS',
        detailCode: 'PROCEDURE_HYPOTHESIS_DEFERRED_TO_WORKSHOP',
      });
    });
  }
}

function modelProfileFingerprint(profileId: string, generation: number): string {
  return createHash('sha256').update(`${profileId}\u0000${generation}`, 'utf8').digest('hex');
}
