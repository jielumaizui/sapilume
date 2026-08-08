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
  SOURCE_ROLE_ALLOWED_TYPES,
  type CognitionLexicalProjection,
  type CognitionTargetSpanRef,
  type DistillationSubjectRef,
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
  CognitionInterpretationRecord,
  CognitionOperationRecord,
  CognitionRepository,
  DistillationStateRecord,
  WindowPlanFacts,
} from './cognition-persistence-contract.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import {
  CognitionHeadConflict,
  type AdmittedInterpretation,
  type ProposalDecision,
  type ProposalDecisionBatch,
  type TerminalFinalization,
} from './cognition-orchestration-internals.js';

export abstract class CognitionAutomaticCoverage {
  protected constructor(protected readonly dependencies: CognitionDependencies) {}

  protected get repository(): CognitionRepository {
    return this.dependencies.repository;
  }

  protected abstract ensureSubject(ref: DistillationSubjectRef): DistillationStateRecord;
  protected abstract insertAutomaticOperation(
    subjectKey: string,
    priority: number,
    sourceRevisionId: string | null,
  ): string;
  protected abstract resolveRefSources(
    projectId: string,
    links: readonly { readonly evidenceSpanId: string; readonly sourceRevisionId: string }[],
  ): readonly CognitionTargetSpanRef[];
  abstract readLexicalProjection(revisionId: string): CognitionLexicalProjection | null;
  protected abstract admitAutomaticInterpretations(
    interpretations: readonly CognitionInterpretationRecord[],
    refsById: ReadonlyMap<string, CognitionTargetSpanRef>,
    spanRoles: ReadonlyMap<string, keyof typeof SOURCE_ROLE_ALLOWED_TYPES>,
    state: DistillationStateRecord,
  ): { admitted: AdmittedInterpretation[]; skipped: number };
  protected abstract decideProposalCommit(
    input: {
      readonly operation: CognitionOperationRecord;
      readonly admitted: AdmittedInterpretation;
      readonly scopeProjectId: string;
      readonly assertion: 'USER_CONFIRMED' | 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
      readonly refsById: ReadonlyMap<string, CognitionTargetSpanRef>;
    },
    batch: ProposalDecisionBatch,
  ): ProposalDecision;
  protected abstract applyProposalDecision(
    operation: CognitionOperationRecord,
    decision: ProposalDecision,
    nowMs: number,
    rebaseBudget: { spent: number; max: number },
  ): string | null;
  protected abstract subjectOf(operation: CognitionOperationRecord): DistillationStateRecord;
  protected abstract deletionBarrierTripped(
    refs: readonly CognitionTargetSpanRef[],
    observedDeletionGeneration: number,
  ): boolean;
  protected abstract transitionTerminalLocked(
    operation: CognitionOperationRecord,
    claimToken: string,
    commandId: string | null,
    finalization: TerminalFinalization,
  ): void;
  protected abstract terminate(
    operation: CognitionOperationRecord,
    claimToken: string,
    finalization: TerminalFinalization,
  ): void;

  protected planWindowPhase(claimToken: string, operation: CognitionOperationRecord): void {
    const state = this.subjectOf(operation);
    const targetTokens = this.dependencies.distillation.effectiveTargetInputTokens();
    if (targetTokens === null) {
      // No active model: no input budget exists to plan against.
      this.terminate(operation, claimToken, {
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
    const window = this.dependencies.sourceEvidence.readConversationStreamWindow({
      projectId: state.projectId,
      agentRegistrationId: state.agentRegistrationId,
      connectorInstallationId: state.connectorInstallationId,
      nativeSessionId: state.nativeSessionId,
      afterAcceptanceSeq: state.contiguousCoveredThroughSeq,
      limit: STREAM_WINDOW_REVISION_READ_LIMIT,
    });
    const turns: CoverageTurnFacts[] = window.turns
      .filter((turn) => turn.complete)
      .map((turn) => ({
        sourceId: turn.sourceId,
        revisions: turn.revisions.map((revision) => this.canonicalUnitOf(revision)),
      }));
    const plan = planStreamWindow({
      turns,
      currentCursor: state.contiguousCoveredThroughSeq,
      partialThroughOrdinal: state.partialCoveredThroughOrdinal,
      targetTokens,
      maxSpans: DISTILLATION_WINDOW_MAX_SPANS,
      splitRevision: (unit) => this.paragraphUnitsOf(unit),
    });
    if (plan.kind === 'NO_WORK') {
      this.repository.transact(() => {
        this.recordOpenTailIfPresent(state, window, operation.operationId);
        this.transitionTerminalLocked(operation, claimToken, null, {
          state: 'completed',
          finalResult: 'NO_CHANGE',
          detailCode: null,
        });
      });
      return;
    }
    if (plan.kind === 'STRUCTURAL_HOLE') {
      this.repository.transact(() => {
        this.recordStructuralHole(state, plan.unit, operation.operationId);
        this.transitionTerminalLocked(operation, claimToken, null, {
          state: 'completed',
          finalResult: 'NO_CHANGE',
          detailCode: null,
        });
      });
      return;
    }
    const overlapRefs = this.overlapRefsFor(state);
    this.repository.transact(() => {
      this.repository.updateTriggerWindowPlan(
        operation.triggerId,
        plan.units.map((unit) => this.refOfUnit(unit)),
        overlapRefs,
        operation.observedDeletionGeneration,
        {
          coveredThroughSeq: plan.coveredThroughSeq,
          partialThroughOrdinal: plan.partialThroughOrdinal,
          lastTurnSourceId: plan.lastTurnSourceId,
          startSeq: plan.units[0]?.sequence ?? state.contiguousCoveredThroughSeq,
          endSeq: plan.units[plan.units.length - 1]?.sequence ?? state.contiguousCoveredThroughSeq,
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
    const file = this.dependencies.sourceEvidence.readFileDistillationWindow({
      projectId: state.projectId,
      sourceRevisionId: state.sourceRevisionId,
    });
    if (file === null) {
      this.terminate(operation, claimToken, {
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
    const plan = planFileWindow({
      units: units.slice(state.contiguousCoveredThroughSeq),
      targetTokens,
      maxSpans: DISTILLATION_WINDOW_MAX_SPANS,
    });
    if (plan.kind === 'NO_WORK') {
      this.terminate(operation, claimToken, {
        state: 'completed',
        finalResult: 'NO_CHANGE',
        detailCode: null,
      });
      return;
    }
    if (plan.kind === 'STRUCTURAL_HOLE') {
      this.repository.transact(() => {
        this.recordStructuralHole(state, plan.unit, operation.operationId);
        this.transitionTerminalLocked(operation, claimToken, null, {
          state: 'completed',
          finalResult: 'NO_CHANGE',
          detailCode: null,
        });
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
          coveredThroughSeq: state.contiguousCoveredThroughSeq + plan.coveredCount,
          partialThroughOrdinal: 0,
          lastTurnSourceId: null,
          startSeq: state.contiguousCoveredThroughSeq + 1,
          endSeq: state.contiguousCoveredThroughSeq + plan.coveredCount,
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
  protected applyAutomaticPhase(claimToken: string, operation: CognitionOperationRecord): void {
    const state = this.subjectOf(operation);
    const plan = operation.windowPlan;
    if (plan === null) {
      throw new CognitionStateCorrupt();
    }
    const refs = operation.targetSpanRefs;
    const refsById = new Map(
      [...refs, ...operation.contextSpanRefs].map((ref) => [ref.evidenceSpanId, ref] as const),
    );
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
          projectId: state.projectId,
          purpose: 'AUTOMATIC_COVERAGE',
          evidenceSpanIds: [...refsById.keys()],
        })
        .spans.map((span) => [span.evidenceSpanId, span.role] as const),
    );
    const { admitted, skipped } = this.admitAutomaticInterpretations(
      interpretations,
      refsById,
      spanRoles,
      state,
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
        if (this.deletionBarrierTripped(refs, current.observedDeletionGeneration)) {
          this.transitionTerminalLocked(current, claimToken, null, {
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
          this.decideProposalCommit(
            {
              operation,
              admitted: candidate,
              scopeProjectId: state.projectId,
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
          this.applyProposalDecision(operation, decision, now, rebaseBudget);
          if (decision.outcome === 'NO_CHANGE') {
            noChangeCount += 1;
          } else if (decision.outcome === 'REINFORCED') {
            reinforcedIds.push(decision.cognitionId);
          } else {
            committedIds.push(decision.cognitionId);
          }
        }
        // The window result, the WindowContentResult and the coverage cursor
        // commit in this one Cognition transaction.
        this.repository.insertCoverageSegment({
          segmentId: randomUUID(),
          subjectKey: state.subjectKey,
          channel: 'AUTOMATIC',
          kind: 'COVERED',
          startSeq: plan.startSeq,
          endSeq: plan.endSeq,
          sourceRevisionRefs: [...new Set(refs.map((ref) => ref.sourceRevisionId))],
          evidenceSpanRefs: refs.map((ref) => ref.evidenceSpanId),
          overlapRevisionRefs:
            operation.contextSpanRefs.length === 0
              ? null
              : [...new Set(operation.contextSpanRefs.map((ref) => ref.sourceRevisionId))],
          windowStatus:
            committedIds.length + reinforcedIds.length + noChangeCount > 0
              ? 'COVERED'
              : 'COVERED_NO_ADMISSIBLE',
          windowResult: {
            committedCognitionIds: committedIds,
            reinforcedCognitionIds: reinforcedIds,
            noChangeCount,
            deferredCount: skipped,
          },
          operationId: operation.operationId,
          createdAtMs: now,
        });
        this.repository.updateDistillationState(
          state.subjectKey,
          {
            contiguousCoveredThroughSeq: plan.coveredThroughSeq,
            partialCoveredThroughOrdinal: plan.partialThroughOrdinal,
            lastCoveredTurnSourceId: plan.lastTurnSourceId,
            openTailRevisionId: this.clearedOpenTail(state, plan.coveredThroughSeq),
          },
          now,
        );
        if (this.moreCoverageRemain(state, plan)) {
          this.insertAutomaticOperation(
            state.subjectKey,
            state.subjectKind === 'FILE_DISTILLATION'
              ? COGNITION_MANUAL_FILE_PRIORITY
              : COGNITION_AUTOMATIC_WINDOW_PRIORITY,
            state.sourceRevisionId,
          );
        }
        this.transitionTerminalLocked(current, claimToken, null, {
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
        this.terminate(operation, claimToken, {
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
   * and the automatic path never creates USER_GLOBAL.
   */
  private canonicalUnitOf(revision: {
    readonly sourceRevisionId: string;
    readonly sourceId: string;
    readonly acceptanceSeq: number;
    readonly revisionKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED' | 'MANUAL_FILE_IMPORTED';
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
      projectId: state.projectId,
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
    const latest = window.latestRevision;
    if (
      latest === null ||
      latest.kind !== 'USER_PROMPT_SUBMITTED' ||
      state.openTailRevisionId === latest.sourceRevisionId
    ) {
      return;
    }
    const tailTurn = window.turns.find(
      (turn) =>
        !turn.complete &&
        turn.revisions.some((revision) => revision.sourceRevisionId === latest.sourceRevisionId),
    );
    this.repository.insertCoverageSegment({
      segmentId: randomUUID(),
      subjectKey: state.subjectKey,
      channel: 'AUTOMATIC',
      kind: 'OPEN_TAIL',
      startSeq: latest.acceptanceSeq,
      endSeq: latest.acceptanceSeq,
      sourceRevisionRefs: [latest.sourceRevisionId],
      evidenceSpanRefs:
        tailTurn?.revisions
          .find((revision) => revision.sourceRevisionId === latest.sourceRevisionId)
          ?.spans.map((span) => span.evidenceSpanId) ?? [],
      overlapRevisionRefs: null,
      windowStatus: 'OPEN_TAIL',
      windowResult: null,
      operationId,
      createdAtMs: Date.now(),
    });
    this.repository.updateDistillationState(
      state.subjectKey,
      { openTailRevisionId: latest.sourceRevisionId },
      Date.now(),
    );
  }

  /**
   * A bounded-retry-exhausted automatic window becomes a HOLE (design §11:
   * model/structural failure forms a HOLE or WAITING and never advances the
   * contiguous cursor). Unplanned work has no window, so nothing is recorded.
   */
  protected recordModelFailureHole(operation: CognitionOperationRecord): void {
    if (
      operation.triggerKind !== 'AUTOMATIC_WINDOW' ||
      operation.subjectKey === null ||
      operation.windowPlan === null ||
      operation.targetSpanRefs.length === 0
    ) {
      return;
    }
    if (
      this.repository.hasCoverageSegment(
        operation.subjectKey,
        'HOLE',
        'MODEL_FAILED',
        operation.windowPlan.startSeq,
      )
    ) {
      return;
    }
    this.repository.insertCoverageSegment({
      segmentId: randomUUID(),
      subjectKey: operation.subjectKey,
      channel: 'AUTOMATIC',
      kind: 'HOLE',
      startSeq: operation.windowPlan.startSeq,
      endSeq: operation.windowPlan.endSeq,
      sourceRevisionRefs: [...new Set(operation.targetSpanRefs.map((ref) => ref.sourceRevisionId))],
      evidenceSpanRefs: operation.targetSpanRefs.map((ref) => ref.evidenceSpanId),
      overlapRevisionRefs: null,
      windowStatus: 'MODEL_FAILED',
      windowResult: null,
      operationId: operation.operationId,
      createdAtMs: Date.now(),
    });
  }

  /** A permanent structural hole (an unsplittable oversized unit), recorded once. */
  private recordStructuralHole(
    state: DistillationStateRecord,
    unit: CoverageUnitFacts,
    operationId: string,
  ): void {
    if (
      this.repository.hasCoverageSegment(
        state.subjectKey,
        'HOLE',
        'CHUNK_EXCEEDS_BUDGET',
        unit.sequence,
      )
    ) {
      return;
    }
    this.repository.insertCoverageSegment({
      segmentId: randomUUID(),
      subjectKey: state.subjectKey,
      channel: 'AUTOMATIC',
      kind: 'HOLE',
      startSeq: unit.sequence,
      endSeq: unit.sequence,
      sourceRevisionRefs: [unit.sourceRevisionId],
      evidenceSpanRefs: [unit.spanId],
      overlapRevisionRefs: null,
      windowStatus: 'CHUNK_EXCEEDS_BUDGET',
      windowResult: null,
      operationId,
      createdAtMs: Date.now(),
    });
  }

  /** The tail is cleared once the contiguous cursor covers its prompt revision. */
  private clearedOpenTail(
    state: DistillationStateRecord,
    coveredThroughSeq: number,
  ): string | null | undefined {
    if (state.openTailRevisionId === null) {
      return undefined;
    }
    const context = this.dependencies.sourceEvidence.distillationSubjectForRevision(
      state.openTailRevisionId,
    );
    if (context !== null && context.acceptanceSeq <= coveredThroughSeq) {
      return null;
    }
    return undefined;
  }

  /** Whether uncovered content remains after this window (the chained wake). */
  private moreCoverageRemain(state: DistillationStateRecord, plan: WindowPlanFacts): boolean {
    if (state.subjectKind === 'FILE_DISTILLATION') {
      if (state.sourceRevisionId === null) {
        throw new CognitionStateCorrupt();
      }
      const file = this.dependencies.sourceEvidence.readFileDistillationWindow({
        projectId: state.projectId,
        sourceRevisionId: state.sourceRevisionId,
      });
      return file !== null && plan.coveredThroughSeq < this.fileUnitsOf(file).length;
    }
    if (
      state.agentRegistrationId === null ||
      state.connectorInstallationId === null ||
      state.nativeSessionId === null
    ) {
      throw new CognitionStateCorrupt();
    }
    const window = this.dependencies.sourceEvidence.readConversationStreamWindow({
      projectId: state.projectId,
      agentRegistrationId: state.agentRegistrationId,
      connectorInstallationId: state.connectorInstallationId,
      nativeSessionId: state.nativeSessionId,
      afterAcceptanceSeq: plan.coveredThroughSeq,
      limit: 1,
    });
    return (
      window.latestRevision !== null &&
      window.latestRevision.acceptanceSeq > plan.coveredThroughSeq
    );
  }

  /** Stale lexical index: bounded retry in place; never a model re-call. */
  protected deferForStaleLexicalIndex(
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
      state: 'applying',
      nextRunAtMs:
        Date.now() + this.dependencies.retryPolicy.delayMs(attempts, operation.operationId),
      retryCount: attempts,
      lastErrorCode: 'COGNITION_LEXICAL_INDEX_STALE',
      releaseClaim: true,
    });
  }

  // ---- shared helpers ----

  /** A USER_GLOBAL head keeps its provenance Project but is visible to every Project. */
}
