import { randomUUID } from 'node:crypto';
import type {
  ConversationStreamWindow,
  EvidenceSpanView,
  FileDistillationWindow,
} from '../source-evidence/source-evidence-contract.js';
import {
  COGNITION_AUTOMATIC_WINDOW_PRIORITY,
  COGNITION_MANUAL_FILE_PRIORITY,
  CognitionLexicalIndexStale,
  CognitionStateCorrupt,
  type CognitionTargetSpanRef,
} from './cognition-contract.js';
import {
  DISTILLATION_WINDOW_MAX_SPANS,
  STREAM_WINDOW_REVISION_READ_LIMIT,
  estimateSpanTokens,
  packOverlapUnits,
  planFileWindow,
  planStreamWindow,
  type CoverageTurnFacts,
  type CoverageUnitFacts,
} from './coverage-planning.js';
import {
  COGNITION_SEMANTIC_REBASE_MAX_KEY,
} from './cognition-configuration.js';
import type {
  CognitionOperationRecord,
  CognitionRepository,
  DistillationStateRecord,
  WindowPlanFacts,
} from './cognition-persistence-contract.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import { clearedOpenTail, streamHasRevisionAfter } from './cognition-coverage-progress.js';
import { recordStructuralCoverageHole } from './cognition-failure-coverage.js';
import type { CognitionAdmissionPolicy } from './cognition-admission-policy.js';
import type { CognitionSourceProvenancePolicy } from './cognition-source-provenance-policy.js';
import type { CognitionRelationPolicy } from './cognition-relation-policy.js';
import {
  CognitionHeadConflict,
  type ProposalDecisionBatch,
  type CognitionOrchestrationOwnerPort,
} from './cognition-orchestration-internals.js';

export class CognitionAutomaticWorker {
  constructor(
    private readonly dependencies: CognitionDependencies,
    private readonly owner: CognitionOrchestrationOwnerPort,
    private readonly admission: CognitionAdmissionPolicy,
    private readonly relations: CognitionRelationPolicy,
    private readonly provenance: CognitionSourceProvenancePolicy,
  ) {}

  private get repository(): CognitionRepository {
    return this.dependencies.repository;
  }

  planWindowPhase(claimToken: string, operation: CognitionOperationRecord): void {
    const state = this.admission.subjectOf(operation);
    const targetTokens = this.dependencies.distillation.effectiveTargetInputTokens();
    if (targetTokens === null) {
      // No active model: no input budget exists to plan against.
      this.admission.terminate(operation, claimToken, {
        state: 'blocked_model_setup',
        finalResult: 'MODEL_SETUP_REQUIRED',
        detailCode: null,
      });
      return;
    }
    if (state.subjectKind === 'FILE_DISTILLATION') {
      this.planFileWindow(claimToken, operation, state, targetTokens);
      return;
    }
    this.planStreamWindow(claimToken, operation, state, targetTokens);
  }

  private planStreamWindow(
    claimToken: string,
    operation: CognitionOperationRecord,
    state: DistillationStateRecord,
    targetTokens: number,
  ): void {
    if (
      state.agentRegistrationId === null ||
      state.connectorInstallationId === null ||
      state.nativeSessionId === null
    ) {
      throw new CognitionStateCorrupt();
    }
    const scan = this.repository.coverageScanProgress(state.subjectKey);
    const window = this.dependencies.sourceEvidence.readConversationStreamWindow({
      agentRegistrationId: state.agentRegistrationId,
      connectorInstallationId: state.connectorInstallationId,
      nativeSessionId: state.nativeSessionId,
      afterAcceptanceSeq: scan.scanThroughSeq,
      limit: STREAM_WINDOW_REVISION_READ_LIMIT,
    });
    const blockingTurnIndex = window.turns.findIndex((turn) => turn.integrity !== 'COMPLETE');
    const eligibleTurns = blockingTurnIndex < 0
      ? window.turns
      : window.turns.slice(0, blockingTurnIndex);
    if (eligibleTurns.length === 0 && blockingTurnIndex >= 0) {
      this.repository.transact(() => {
        const blocked = window.turns[blockingTurnIndex];
        if (blocked === undefined) throw new CognitionStateCorrupt();
        if (blocked.integrity === 'INVALID_ORDER') {
          this.recordStreamIntegrityHole(state, blocked, operation.operationId);
        } else {
          this.recordOpenTailIfPresent(state, window, operation.operationId);
        }
        this.admission.transitionTerminalLocked(operation, claimToken, null, {
          state: 'completed', finalResult: 'NO_CHANGE', detailCode: null,
        });
        if (streamHasRevisionAfter(this.dependencies, state, blocked.lastAcceptanceSeq)) {
          this.owner.insertAutomaticOperation(
            state.subjectKey, COGNITION_AUTOMATIC_WINDOW_PRIORITY, null,
          );
        }
      });
      return;
    }
    const turns: CoverageTurnFacts[] = eligibleTurns
      .map((turn) => ({
        sourceId: turn.sourceId,
        revisions: turn.revisions.map((revision) => this.canonicalUnitOf(revision)),
      }));
    const plan = planStreamWindow({
      turns,
      currentCursor: scan.scanThroughSeq,
      partialThroughOrdinal: scan.partialThroughOrdinal,
      targetTokens,
      maxSpans: DISTILLATION_WINDOW_MAX_SPANS,
      splitRevision: (unit) => this.paragraphUnitsOf(unit),
    });
    if (plan.kind === 'NO_WORK') {
      this.repository.transact(() => {
        this.recordOpenTailIfPresent(state, window, operation.operationId);
        this.admission.transitionTerminalLocked(operation, claimToken, null, {
          state: 'completed',
          finalResult: 'NO_CHANGE',
          detailCode: null,
        });
      });
      return;
    }
    if (plan.kind === 'STRUCTURAL_HOLE') {
      this.repository.transact(() => {
        recordStructuralCoverageHole({
          repository: this.repository, state, unit: plan.unit,
          operationId: operation.operationId, scanThroughSeq: plan.scanThroughSeq,
          sourceUnits: plan.turnUnits,
        });
        this.admission.transitionTerminalLocked(operation, claimToken, null, {
          state: 'completed',
          finalResult: 'NO_CHANGE',
          detailCode: null,
        });
        if (streamHasRevisionAfter(this.dependencies, state, plan.scanThroughSeq)) {
          this.owner.insertAutomaticOperation(
            state.subjectKey, COGNITION_AUTOMATIC_WINDOW_PRIORITY, null,
          );
        }
      });
      return;
    }
    const overlapRefs = this.overlapRefsFor(state);
    const lastPlannedRevisionId = plan.units.at(-1)?.sourceRevisionId;
    const lastPlannedTurnIndex = eligibleTurns.findIndex(
      (turn) => turn.revisions.some(
        (revision) => revision.sourceRevisionId === lastPlannedRevisionId,
      ),
    );
    if (lastPlannedTurnIndex < 0) throw new CognitionStateCorrupt();
    const failureTurns = eligibleTurns.slice(0, lastPlannedTurnIndex + 1);
    const failureScanThroughSeq = failureTurns.at(-1)?.lastAcceptanceSeq ?? plan.coveredThroughSeq;
    const failureSourceRevisionRefs = failureTurns.flatMap((turn) =>
      turn.revisions.map((revision) => revision.sourceRevisionId),
    );
    this.repository.transact(() => {
      const startSeq = plan.units[0]?.sequence ?? scan.scanThroughSeq;
      const episode = this.repository.getOpenConversationEpisode(state.subjectKey) ??
        this.repository.createConversationEpisode({
          episodeId: randomUUID(),
          subjectKey: state.subjectKey,
          startSeq,
          processorVersion: state.processorVersion,
          createdAtMs: Date.now(),
        });
      this.repository.updateTriggerWindowPlan(
        operation.triggerId,
        plan.units.map((unit) => this.refOfUnit(unit)),
        overlapRefs,
        operation.observedDeletionGeneration,
        {
          episodeId: episode.episodeId,
          coveredThroughSeq: plan.coveredThroughSeq,
          partialThroughOrdinal: plan.partialThroughOrdinal,
          boundaryCloseAllowed: plan.boundaryCloseAllowed,
          lastTurnSourceId: plan.lastTurnSourceId,
          startSeq,
          endSeq: plan.units[plan.units.length - 1]?.sequence ?? scan.scanThroughSeq,
          failureScanThroughSeq,
          failureSourceRevisionRefs,
        },
      );
      this.repository.transitionOperation(operation.operationId, claimToken, {
        state: 'target_resolved',
        nextRunAtMs: null,
        waitingDeadlineMs: null,
        lastErrorCode: null,
      });
    });
  }

  private planFileWindow(
    claimToken: string,
    operation: CognitionOperationRecord,
    state: DistillationStateRecord,
    targetTokens: number,
  ): void {
    if (state.sourceRevisionId === null) {
      throw new CognitionStateCorrupt();
    }
    const sourceRevisionId = state.sourceRevisionId;
    const file = this.dependencies.sourceEvidence.readFileDistillationWindow(sourceRevisionId);
    if (file === null) {
      this.admission.terminate(operation, claimToken, {
        state: 'failed',
        finalResult: 'FAILED',
        detailCode: 'DISTILLATION_SUBJECT_MISSING',
      });
      this.dependencies.onTerminalFailure?.({
        operationId: operation.operationId,
        errorCode: 'DISTILLATION_SUBJECT_MISSING',
        attempts: operation.retryCount,
      });
      return;
    }
    const units = this.fileUnitsOf(file);
    const scan = this.repository.coverageScanProgress(state.subjectKey);
    const plan = planFileWindow({
      units: units.slice(scan.scanThroughSeq),
      targetTokens,
      maxSpans: DISTILLATION_WINDOW_MAX_SPANS,
    });
    if (plan.kind === 'NO_WORK') {
      this.admission.terminate(operation, claimToken, {
        state: 'completed',
        finalResult: 'NO_CHANGE',
        detailCode: null,
      });
      return;
    }
    if (plan.kind === 'STRUCTURAL_HOLE') {
      this.repository.transact(() => {
        recordStructuralCoverageHole({
          repository: this.repository, state, unit: plan.unit,
          operationId: operation.operationId,
        });
        this.admission.transitionTerminalLocked(operation, claimToken, null, {
          state: 'completed',
          finalResult: 'NO_CHANGE',
          detailCode: null,
        });
        if (plan.unit.sequence < units.length) {
          this.owner.insertAutomaticOperation(
            state.subjectKey, COGNITION_MANUAL_FILE_PRIORITY, state.sourceRevisionId,
          );
        }
      });
      return;
    }
    this.repository.transact(() => {
      this.repository.updateTriggerWindowPlan(
        operation.triggerId,
        plan.units.map((unit) => this.refOfUnit(unit)),
        [],
        operation.observedDeletionGeneration,
        {
          episodeId: null,
          coveredThroughSeq: scan.scanThroughSeq + plan.coveredCount,
          partialThroughOrdinal: 0,
          boundaryCloseAllowed: false,
          lastTurnSourceId: null,
          startSeq: scan.scanThroughSeq + 1,
          endSeq: scan.scanThroughSeq + plan.coveredCount,
          failureScanThroughSeq: scan.scanThroughSeq + plan.coveredCount,
          failureSourceRevisionRefs: [sourceRevisionId],
        },
      );
      this.repository.transitionOperation(operation.operationId, claimToken, {
        state: 'target_resolved',
        nextRunAtMs: null,
        waitingDeadlineMs: null,
        lastErrorCode: null,
      });
    });
  }

  /** applying → completed | conflict | discarded | failed (window + coverage commit). */
  applyAutomaticPhase(claimToken: string, operation: CognitionOperationRecord): void {
    const state = this.admission.subjectOf(operation);
    const plan = operation.windowPlan;
    if (plan === null) {
      throw new CognitionStateCorrupt();
    }
    const refs = operation.targetSpanRefs;
    const refsById = new Map(
      [...refs, ...operation.contextSpanRefs].map((ref) => [ref.evidenceSpanId, ref] as const),
    );
    const modelCall = this.repository.latestSuccessfulModelCall(operation.operationId);
    if (modelCall === null) {
      throw new CognitionStateCorrupt();
    }
    const windowContentResult = modelCall.windowContentResult;
    const boundaryReview = modelCall.windowBoundaryReview;
    if (
      windowContentResult === null ||
      (state.subjectKind === 'CONVERSATION_STREAM' &&
        (boundaryReview === null || plan.episodeId === null)) ||
      (state.subjectKind === 'FILE_DISTILLATION' && boundaryReview !== null)
    ) {
      throw new CognitionStateCorrupt();
    }
    const rounds = this.dependencies.repository.listInterpretations(operation.operationId);
    const interpretations = rounds.filter((entry) => entry.roundNo === modelCall.roundNo);
    const spanRoles = new Map(
      this.dependencies.sourceEvidence
        .read({
          mode: 'EXACT_SPANS',
          purpose: 'AUTOMATIC_COVERAGE',
          evidenceSpanIds: [...refsById.keys()],
        })
        .spans.map((span) => [span.evidenceSpanId, span.role] as const),
    );
    const { admitted, workshop } = this.admission.admitAutomaticInterpretations(
      interpretations,
      refsById,
      spanRoles,
    );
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
          return 'LOST';
        }
        if (this.provenance.barrierTripped(refs, current.observedDeletionGeneration)) {
          this.admission.transitionTerminalLocked(current, claimToken, null, {
            state: 'discarded_deleted_generation',
            finalResult: 'REFUSED',
            detailCode: 'DISCARDED_DELETED_GENERATION',
          });
          return 'DONE';
        }
        const committedIds: string[] = [];
        const reinforcedIds: string[] = [];
        let noChangeCount = 0;
        // Decide every candidate read first, then write: one window's own
        // lexical receipts never make a later candidate read look stale.
        const batch: ProposalDecisionBatch = { byIdentity: new Map(), byDigest: new Map() };
        const decisions = admitted.map((candidate) =>
          this.relations.decideProposalCommit(
            {
              operation,
              admitted: candidate,
              assertion:
                candidate.interpretation.proposedType === 'WorldClaim'
                  ? 'SOURCE_ASSERTED_UNVERIFIED'
                  : 'AUTO_DERIVED',
              refsById,
            },
            batch,
          ),
        );
        // F1-07: one semantic rebase budget per operation commit; a window
        // batch mate that moved a head is rebased onto, never last-write-wins.
        const rebaseBudget = {
          spent: 0,
          max: this.dependencies.configuration.effective(COGNITION_SEMANTIC_REBASE_MAX_KEY),
        };
        for (const decision of decisions) {
          this.admission.applyProposalDecision(operation, decision, now, rebaseBudget);
          if (decision.outcome === 'NO_CHANGE') {
            noChangeCount += 1;
          } else if (decision.outcome === 'REINFORCED' || decision.outcome === 'MERGED') {
            reinforcedIds.push(decision.cognitionId);
          } else {
            committedIds.push(decision.cognitionId);
          }
        }
        for (const candidate of workshop) {
          this.admission.deferWorkshopProposal(operation, candidate, now);
        }
        const proposedResult = {
          kind: 'PROPOSED' as const,
          proposalCount: interpretations.length,
          committedCognitionIds: committedIds,
          reinforcedCognitionIds: reinforcedIds,
          noChangeCount,
          deferredCount: workshop.length,
        };
        const contentResult = windowContentResult.kind === 'PROPOSED'
          ? proposedResult
          : windowContentResult;
        const waiting = boundaryReview?.decision === 'WAIT_FOR_CONTEXT';
        // Episode, window result and the only durable coverage cursor commit
        // atomically. A WAITING window remains an open tail and never advances
        // contiguous coverage.
        this.repository.insertCoverageSegment({
          segmentId: randomUUID(),
          subjectKey: state.subjectKey,
          episodeId: state.subjectKind === 'CONVERSATION_STREAM' ? plan.episodeId : null,
          contractVersion:
            state.subjectKind === 'CONVERSATION_STREAM' ? 'P2_EPISODE_V1' : 'P2_FILE_V1',
          channel: 'AUTOMATIC',
          kind: waiting ? 'OPEN_TAIL' : 'COVERED',
          startSeq: plan.startSeq,
          endSeq: plan.endSeq,
          scanThroughSeq: plan.coveredThroughSeq,
          partialThroughOrdinal: plan.partialThroughOrdinal,
          sourceRevisionRefs: [...new Set(refs.map((ref) => ref.sourceRevisionId))],
          evidenceSpanRefs: refs.map((ref) => ref.evidenceSpanId),
          overlapRevisionRefs:
            operation.contextSpanRefs.length === 0
              ? null
              : [...new Set(operation.contextSpanRefs.map((ref) => ref.sourceRevisionId))],
          windowStatus: waiting ? 'WAITING_FOR_CONTEXT' : 'COVERED',
          windowResult: contentResult,
          boundaryReview: state.subjectKind === 'CONVERSATION_STREAM' ? boundaryReview : null,
          revisitTrigger: waiting ? (boundaryReview?.revisitTrigger ?? null) : null,
          gapCode: waiting ? 'OPEN_CLAIMS' : null,
          operationId: operation.operationId,
          createdAtMs: now,
        });
        if (plan.episodeId !== null && boundaryReview !== null) {
          this.repository.updateConversationEpisode({
            episodeId: plan.episodeId,
            endSeq: plan.endSeq,
            boundaryReasonCode: boundaryReview.reasonCode,
            openClaimSpanRefs: boundaryReview.openClaimSpanIds,
            close: boundaryReview.decision === 'CLOSE',
            updatedAtMs: now,
          });
          if (boundaryReview.decision === 'CLOSE') {
            this.owner.scheduleConsolidation(plan.episodeId, state.subjectKey, now);
          }
        }
        if (!waiting) {
          const contiguous = state.subjectKind === 'CONVERSATION_STREAM'
            ? this.repository.contiguousCoveredThroughSeq(state.subjectKey, plan.coveredThroughSeq)
            : plan.coveredThroughSeq;
          this.repository.updateDistillationState(
            state.subjectKey,
            {
              contiguousCoveredThroughSeq: contiguous,
              partialCoveredThroughOrdinal: plan.partialThroughOrdinal,
              lastCoveredTurnSourceId: plan.boundaryCloseAllowed
                ? plan.lastTurnSourceId
                : state.lastCoveredTurnSourceId,
              openTailRevisionId: clearedOpenTail(this.dependencies, state, contiguous),
            },
            now,
          );
        }
        if (!waiting && this.moreCoverageRemain(state, plan)) {
          this.owner.insertAutomaticOperation(
            state.subjectKey,
            state.subjectKind === 'FILE_DISTILLATION'
              ? COGNITION_MANUAL_FILE_PRIORITY
              : COGNITION_AUTOMATIC_WINDOW_PRIORITY,
            state.sourceRevisionId,
          );
        }
        this.admission.transitionTerminalLocked(current, claimToken, null, {
          state: 'completed',
          finalResult: 'NO_CHANGE',
          detailCode: null,
        });
        return 'DONE';
      });
    } catch (error) {
      if (error instanceof CognitionLexicalIndexStale) {
        this.deferForStaleLexicalIndex(operation, claimToken);
        return;
      }
      if (error instanceof CognitionHeadConflict) {
        // The semantic rebase budget is exhausted (or the moved head no longer
        // converges): the window did not commit and the cursor did not
        // advance; the explicit conflict state asks for a fresh retry.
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

  // ---- F1-06: shared admission and the dedupe-close commit ----

  /**
   * Automatic-window admission (design §13.1): the explicit command's user
   * confirmation does not exist here, so user-typed cognition requires at
   * least one cited USER span; WorldClaim stays SOURCE_ASSERTED_UNVERIFIED
   * and the automatic path never expands authorization or applicability.
   */
  private canonicalUnitOf(revision: {
    readonly sourceRevisionId: string;
    readonly sourceId: string;
    readonly acceptanceSeq: number;
    readonly revisionKind: string;
    readonly spans: readonly EvidenceSpanView[];
  }): CoverageUnitFacts {
    const canonical = revision.spans
      .filter((span) => span.startUtf8Byte === 0)
      .sort((left, right) => right.endUtf8Byte - left.endUtf8Byte)[0];
    if (canonical === undefined) {
      throw new CognitionStateCorrupt();
    }
    return {
      spanId: canonical.evidenceSpanId,
      sourceRevisionId: revision.sourceRevisionId,
      sourceId: revision.sourceId,
      sequence: revision.acceptanceSeq,
      role: revision.revisionKind === 'USER_PROMPT_SUBMITTED' ? 'USER' : 'AGENT_GENERATED',
      estimatedTokens: estimateSpanTokens(Buffer.byteLength(canonical.quote, 'utf8')),
    };
  }

  /** Paragraph units of one oversized revision (existing span boundaries only). */
  private paragraphUnitsOf(unit: CoverageUnitFacts): readonly CoverageUnitFacts[] {
    return this.dependencies.sourceEvidence
      .ensureParagraphSpans(unit.sourceRevisionId)
      .filter((span) => span.evidenceSpanId !== unit.spanId)
      .map((span) => ({
        spanId: span.evidenceSpanId,
        sourceRevisionId: unit.sourceRevisionId,
        sourceId: unit.sourceId,
        sequence: unit.sequence,
        role: unit.role,
        estimatedTokens: estimateSpanTokens(Buffer.byteLength(span.quote, 'utf8')),
      }));
  }

  /** A file's chunk units: paragraph spans in order, or the whole small file. */
  private fileUnitsOf(file: FileDistillationWindow): readonly CoverageUnitFacts[] {
    const paragraphs = file.spans.filter(
      (span) => !(span.startUtf8Byte === 0 && span.endUtf8Byte === file.canonicalByteLength),
    );
    const units = paragraphs.length > 0 ? paragraphs : file.spans.slice(0, 1);
    return units.map((span, index) => ({
      spanId: span.evidenceSpanId,
      sourceRevisionId: file.sourceRevisionId,
      sourceId: file.sourceId,
      sequence: index + 1,
      role: 'DOCUMENT' as const,
      estimatedTokens: estimateSpanTokens(Buffer.byteLength(span.quote, 'utf8')),
    }));
  }

  /** The context-only overlap: the previous window's last complete turn. */
  private overlapRefsFor(state: DistillationStateRecord): readonly CognitionTargetSpanRef[] {
    if (state.lastCoveredTurnSourceId === null) {
      return [];
    }
    const overlapTokens = this.dependencies.distillation.effectiveOverlapTokens() ?? 0;
    if (overlapTokens === 0) {
      return [];
    }
    const bundle = this.dependencies.sourceEvidence.read({
      mode: 'AFTER_COVERAGE',
      purpose: 'AUTOMATIC_COVERAGE',
      sourceId: state.lastCoveredTurnSourceId,
      afterRevisionSeq: 0,
      limit: DISTILLATION_WINDOW_MAX_SPANS,
    });
    const byRevision = new Map<string, EvidenceSpanView[]>();
    for (const span of bundle.spans) {
      const list = byRevision.get(span.sourceRevisionId) ?? [];
      list.push(span);
      byRevision.set(span.sourceRevisionId, list);
    }
    const units = [...byRevision.entries()]
      .sort((left, right) => (left[1][0]?.revisionSeq ?? 0) - (right[1][0]?.revisionSeq ?? 0))
      .map(([sourceRevisionId, spans]) => {
        const canonical = spans
          .filter((span) => span.startUtf8Byte === 0)
          .sort((left, right) => right.endUtf8Byte - left.endUtf8Byte)[0];
        if (canonical === undefined) {
          throw new CognitionStateCorrupt();
        }
        return {
          spanId: canonical.evidenceSpanId,
          sourceRevisionId,
          sourceId: canonical.sourceId,
          sequence: canonical.revisionSeq,
          role: canonical.role === 'USER' ? ('USER' as const) : ('AGENT_GENERATED' as const),
          estimatedTokens: estimateSpanTokens(Buffer.byteLength(canonical.quote, 'utf8')),
        };
      });
    return packOverlapUnits(units, overlapTokens).map((unit) => this.refOfUnit(unit));
  }

  private refOfUnit(unit: CoverageUnitFacts): CognitionTargetSpanRef {
    return {
      evidenceSpanId: unit.spanId,
      sourceRevisionId: unit.sourceRevisionId,
      sourceId: unit.sourceId,
    };
  }

  /** Records the stream's open tail once (a prompt without its Stop). */
  private recordOpenTailIfPresent(
    state: DistillationStateRecord,
    window: ConversationStreamWindow,
    operationId: string,
  ): void {
    const tail = window.turns
      .find((turn) => turn.integrity === 'OPEN_TAIL')
      ?.revisions.find((revision) => revision.revisionKind === 'USER_PROMPT_SUBMITTED');
    if (
      tail === undefined ||
      state.openTailRevisionId === tail.sourceRevisionId ||
      this.repository.hasCoverageSegment(
        state.subjectKey, 'OPEN_TAIL', 'OPEN_TAIL', tail.acceptanceSeq,
      )
    ) return;
    const canonical = tail.spans
      .filter((span) => span.startUtf8Byte === 0)
      .sort((left, right) => right.endUtf8Byte - left.endUtf8Byte)[0];
    if (canonical === undefined) throw new CognitionStateCorrupt();
    const evidenceSpanRefs = [canonical.evidenceSpanId];
    const now = Date.now();
    const episode = this.repository.getOpenConversationEpisode(state.subjectKey) ??
      this.repository.createConversationEpisode({
        episodeId: randomUUID(), subjectKey: state.subjectKey,
        startSeq: tail.acceptanceSeq, processorVersion: state.processorVersion,
        createdAtMs: now,
      });
    const boundaryReview = {
      decision: 'WAIT_FOR_CONTEXT' as const,
      reasonCode: 'INCOMPLETE_TURN',
      openClaimSpanIds: evidenceSpanRefs,
      revisitTrigger: 'NEXT_COMPLETE_TURN' as const,
    };
    const windowResult = {
      kind: 'DEFERRED' as const,
      reasonCode: 'INCOMPLETE_TURN',
      revisitTrigger: 'NEXT_COMPLETE_TURN' as const,
    };
    this.repository.insertCoverageSegment({
      segmentId: randomUUID(),
      subjectKey: state.subjectKey,
      episodeId: episode.episodeId,
      contractVersion: 'P2_EPISODE_V1',
      channel: 'AUTOMATIC',
      kind: 'OPEN_TAIL',
      startSeq: tail.acceptanceSeq,
      endSeq: tail.acceptanceSeq,
      scanThroughSeq: tail.acceptanceSeq,
      partialThroughOrdinal: 0,
      sourceRevisionRefs: [tail.sourceRevisionId],
      evidenceSpanRefs,
      overlapRevisionRefs: null,
      windowStatus: 'WAITING_FOR_CONTEXT',
      windowResult,
      boundaryReview,
      revisitTrigger: 'NEXT_COMPLETE_TURN',
      gapCode: 'OPEN_TAIL',
      operationId,
      createdAtMs: now,
    });
    this.repository.updateConversationEpisode({
      episodeId: episode.episodeId,
      endSeq: tail.acceptanceSeq,
      boundaryReasonCode: boundaryReview.reasonCode,
      openClaimSpanRefs: evidenceSpanRefs,
      close: false,
      updatedAtMs: now,
    });
    this.repository.updateDistillationState(
      state.subjectKey,
      { openTailRevisionId: tail.sourceRevisionId },
      now,
    );
  }

  private recordStreamIntegrityHole(
    state: DistillationStateRecord,
    turn: ConversationStreamWindow['turns'][number],
    operationId: string,
  ): void {
    if (this.repository.hasCoverageSegment(
      state.subjectKey, 'HOLE', 'TURN_EVENT_ORDER_INVALID', turn.firstAcceptanceSeq,
    )) return;
    const now = Date.now();
    const episode = this.repository.getOpenConversationEpisode(state.subjectKey) ??
      this.repository.createConversationEpisode({
        episodeId: randomUUID(), subjectKey: state.subjectKey,
        startSeq: turn.firstAcceptanceSeq, processorVersion: state.processorVersion,
        createdAtMs: now,
      });
    this.repository.insertCoverageSegment({
      segmentId: randomUUID(), subjectKey: state.subjectKey,
      episodeId: episode.episodeId, contractVersion: 'P2_EPISODE_V1',
      channel: 'AUTOMATIC', kind: 'HOLE',
      startSeq: turn.firstAcceptanceSeq, endSeq: turn.lastAcceptanceSeq,
      scanThroughSeq: turn.lastAcceptanceSeq, partialThroughOrdinal: 0,
      sourceRevisionRefs: turn.revisions.map((revision) => revision.sourceRevisionId),
      evidenceSpanRefs: turn.revisions.flatMap((revision) =>
        revision.spans.map((span) => span.evidenceSpanId)),
      overlapRevisionRefs: null, windowStatus: 'FAILED', windowResult: null,
      boundaryReview: null, revisitTrigger: null, gapCode: 'TURN_EVENT_ORDER_INVALID',
      operationId, createdAtMs: now,
    });
  }

  /** Whether uncovered content remains after this window (the chained wake). */
  private moreCoverageRemain(state: DistillationStateRecord, plan: WindowPlanFacts): boolean {
    if (state.subjectKind === 'FILE_DISTILLATION') {
      if (state.sourceRevisionId === null) {
        throw new CognitionStateCorrupt();
      }
      const file = this.dependencies.sourceEvidence.readFileDistillationWindow(state.sourceRevisionId);
      return file !== null && plan.coveredThroughSeq < this.fileUnitsOf(file).length;
    }
    return streamHasRevisionAfter(this.dependencies, state, plan.coveredThroughSeq);
  }

  /** Stale lexical index: bounded retry in place; never a model re-call. */
  deferForStaleLexicalIndex(
    operation: CognitionOperationRecord,
    claimToken: string,
  ): void {
    const attempts = operation.retryCount + 1;
    if (attempts >= this.dependencies.retryPolicy.maxAttempts) {
      this.admission.terminate(operation, claimToken, {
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
      state: 'applying',
      nextRunAtMs:
        Date.now() + this.dependencies.retryPolicy.delayMs(attempts, operation.operationId),
      retryCount: attempts,
      lastErrorCode: 'COGNITION_LEXICAL_INDEX_STALE',
      releaseClaim: true,
    });
  }

  // ---- shared helpers ----

  /** Current global heads retain exact provenance without a separate visibility scope. */
}
