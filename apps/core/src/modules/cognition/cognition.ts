import { createHash, randomUUID } from 'node:crypto';
import type {
  OwnerWorkClaim,
  OwnerWorkFailure,
  OwnerWorkParticipant,
} from '../../support/durable-work/owner-work-contract.js';
import type {
  LifecycleParticipant,
  LifecycleOperation,
  ParticipantResult,
} from '../data-lifecycle/data-lifecycle.js';
import type { EvidenceSpanView } from '../source-evidence/source-evidence-contract.js';
import {
  COGNITION_AUTOMATIC_PROCESSOR_VERSION,
  COGNITION_AUTOMATIC_WINDOW_PRIORITY,
  COGNITION_EXPLICIT_COMMAND_PRIORITY,
  COGNITION_MANUAL_FILE_PRIORITY,
  COGNITION_PROCESSOR_VERSION,
  COGNITION_TERMINAL_STATES,
  CognitionCommandInvalid,
  CognitionStateCorrupt,
  CognitionSubmitRequestSchema,
  CognitionWorkInvariantViolation,
  distillationSubjectKey,
  normalizeStatementText,
  type CognitionCommandView,
  type CognitionLexicalProjection,
  type CognitionReadPort,
  type CognitionSubmitReceipt,
  type CognitionTargetSpanRef,
  type ContextCandidateInspection,
  type CurrentCognitionRevision,
  type DistillationSubjectRef,
} from './cognition-contract.js';
import { CognitionContextReadFacade } from './cognition-context-read-facade.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import { CognitionExplicitCoordinator } from './cognition-explicit-coordinator.js';
import { CognitionDirectCommandCoordinator } from './cognition-direct-command-coordinator.js';
import { CognitionAutomaticWorker } from './cognition-automatic-worker.js';
import { CognitionAdmissionPolicy } from './cognition-admission-policy.js';
import { CognitionRelationPolicy } from './cognition-relation-policy.js';
import { CognitionSourceProvenancePolicy } from './cognition-source-provenance-policy.js';
import {
  CognitionHeadConflict,
  type CognitionOrchestrationOwnerPort,
} from './cognition-orchestration-internals.js';

export type { CognitionScopeAuthorizationPort } from './cognition-authorization-port.js';
export type { CognitionDependencies } from './cognition-dependencies.js';
import type {
  CognitionOperationRecord,
  CognitionInterpretationRecord,
  DistillationStateRecord,
  SourceDeletionCognitionImpact,
} from './cognition-persistence-contract.js';

export type {
  CognitionTriggerInsert,
  CognitionOperationInsert,
  CognitionExplicitCommandInsert,
  CognitionOperationRecord,
  CognitionCommandRecord,
  CognitionOperationClaim,
  CognitionOperationTransition,
  CognitionCommandFinalization,
  CognitionModelCallInsert,
  CognitionInterpretationInsert,
  CognitionInterpretationRecord,
  CognitionProposalInsert,
  CognitionProposalRecord,
  ScopeAuthorizationProvenance,
  CognitionCommitInsert,
  DistillationStateRecord,
  CoverageSegmentChannel,
  CoverageSegmentKind,
  CoverageWindowStatus,
  WindowContentResult,
  CoverageSegmentInsert,
  WindowPlanFacts,
  CognitionSuccessorInsert,
  CognitionRevisionEvidenceRef,
  SourceChangeSuspension,
  CognitionRevisionHeadRecord,
  CognitionSemanticRelationInsert,
  CognitionRepository,
  CognitionEvidencePort,
  CognitionEligibilityPort,
  CognitionModelResolution,
  CognitionTerminalFailure,
  SourceDeletionCognitionImpact,
} from './cognition-persistence-contract.js';


export {
  COGNITION_CONFIGURATION_KEY_LIST,
  COGNITION_INTERPRETATION_MAX_ROUNDS_KEY,
  COGNITION_MODEL_CONCURRENCY_KEY,
  COGNITION_MODEL_STRUCTURED_REPAIR_KEY,
  COGNITION_MODEL_TOTAL_ATTEMPTS_KEY,
  COGNITION_SEMANTIC_REBASE_MAX_KEY,
  CognitionConfiguration,
  CognitionConfigurationStoreMissing,
  cognitionConfigurationKeyBounds,
  type CognitionConfigurationKey,
  type CognitionConfigurationView,
} from './cognition-configuration.js';


// ---------------------------------------------------------------------------
// Cognition: the explicit command pipeline and the MODEL lane owner
// ---------------------------------------------------------------------------

/** The current-safe successor when no independent BASIS remains after deletion. */
const SOURCE_DELETION_RETRACTION_STATEMENT =
  'Cognition retracted because its supporting source was deleted.';

/**
 * Automatic-admission rule (design §13.1): these user types need an explicit
 * user confirmation; an automatic window is none, so at least one cited USER
 * span is required.
 */
/**
 * Cognition (detailed design §9, implementation plan §11 F1-05): the single
 * owner of cg_* truth. Browser, Codex MCP and (F1-06) the Hook-detected
 * explicit intent all enter through `submit`; the MODEL lane claims
 * cg_operations, and the delete-barrier participant discards in-flight work
 * of a deleted source. The model call never holds a SQLite transaction; the
 * commit transaction re-checks evidence, the deletion barrier, the frozen
 * permission snapshot, the proposal identity and the expected head.
 */
export class Cognition implements OwnerWorkParticipant, CognitionReadPort, LifecycleParticipant {
  readonly participantId = 'cognition';
  readonly lane = 'MODEL' as const;
  private readonly contextReads: CognitionContextReadFacade;
  private readonly provenance: CognitionSourceProvenancePolicy;
  private readonly relations: CognitionRelationPolicy;
  private readonly admission: CognitionAdmissionPolicy;
  private readonly automatic: CognitionAutomaticWorker;
  private readonly direct: CognitionDirectCommandCoordinator;
  private readonly explicit: CognitionExplicitCoordinator;

  constructor(private readonly dependencies: CognitionDependencies) {
    const owner: CognitionOrchestrationOwnerPort = {
      ensureSubject: (ref) => this.ensureSubject(ref),
      insertAutomaticOperation: (subjectKey, priority, sourceRevisionId) =>
        this.insertAutomaticOperation(subjectKey, priority, sourceRevisionId),
      readLexicalProjection: (revisionId) => this.readLexicalProjection(revisionId),
      renewClaim: (claim, leaseUntilMs) => this.renewClaim(claim, leaseUntilMs),
    };
    this.provenance = new CognitionSourceProvenancePolicy(dependencies);
    this.relations = new CognitionRelationPolicy(dependencies, owner, this.provenance);
    this.admission = new CognitionAdmissionPolicy(
      dependencies,
      owner,
      this.provenance,
    );
    this.automatic = new CognitionAutomaticWorker(
      dependencies,
      owner,
      this.admission,
      this.relations,
      this.provenance,
    );
    this.direct = new CognitionDirectCommandCoordinator(
      dependencies,
      this.admission,
      this.provenance,
    );
    this.explicit = new CognitionExplicitCoordinator(
      dependencies,
      owner,
      this.admission,
      this.automatic,
      this.direct,
      this.relations,
      this.provenance,
    );
    this.contextReads = new CognitionContextReadFacade({
      repository: dependencies.repository,
      sourceEvidence: dependencies.sourceEvidence,
      dataLifecycle: dependencies.dataLifecycle,
    });
  }

  private get repository() {
    return this.dependencies.repository;
  }

  // ---- submit / status (the unified entry) ----

  /**
   * The one explicit-command entry. Idempotent per (channel, caller key);
   * the command, trigger and MODEL operation commit in one transaction —
   * that commit is the owner-work handoff, there is no outbox second table.
   * Direct commands capture one immutable expected head at submission, so
   * concurrent edits resolve as a visible CAS conflict rather than a silent
   * last-write-wins replacement.
   */
  submit(rawRequest: unknown): CognitionSubmitReceipt {
    const parsed = CognitionSubmitRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      throw new CognitionCommandInvalid(
        parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
      );
    }
    const input = parsed.data;
    return this.dependencies.repository.transact(() => {
      const existing = this.dependencies.repository.findCommandByIdempotency(
        input.channel,
        input.callerIdempotencyKey,
      );
      if (existing !== null) {
        return {
          commandId: existing.commandId,
          operationId: existing.operationId,
          replayed: true,
        };
      }
      const targetHint = this.direct.captureDirectTargetHead(input);
      const now = Date.now();
      const triggerId = randomUUID();
      const operationId = randomUUID();
      const commandId = randomUUID();
      this.dependencies.repository.insertTrigger({
        triggerId,
        kind: 'EXPLICIT_COMMAND',
        sourceRevisionId: null,
        observedDeletionGeneration: 0,
        processorVersion: COGNITION_PROCESSOR_VERSION,
        priority: COGNITION_EXPLICIT_COMMAND_PRIORITY,
        createdAtMs: now,
      });
      this.dependencies.repository.insertOperation({
        operationId,
        triggerId,
        state: 'received',
        inputDigest: `sha256:${createHash('sha256')
          .update(
            JSON.stringify({
              kind: input.kind,
              commandText: normalizeStatementText(input.commandText),
              projectId: input.projectId,
              targetHint,
            }),
            'utf8',
          )
          .digest('hex')}`,
        permissionSnapshot: null,
        interpretationRounds: 0,
        retryCount: 0,
        nextRunAtMs: now,
        waitingDeadlineMs: null,
        lastErrorCode: null,
        claimToken: null,
        claimedAtMs: null,
        leaseUntilMs: null,
        resultRevisionId: null,
        failureCode: null,
        createdAtMs: now,
        updatedAtMs: now,
        terminalAtMs: null,
      });
      this.dependencies.repository.insertExplicitCommand({
        commandId,
        operationId,
        channel: input.channel,
        kind: input.kind,
        commandText: input.commandText,
        projectId: input.projectId,
        callerIdempotencyKey: input.callerIdempotencyKey,
        agentRegistrationId: input.agentRegistrationId,
        targetHint,
        finalResult: null,
        finalCognitionId: null,
        finalDetailCode: null,
        notificationDeliveredAtMs: null,
        createdAtMs: now,
        finalizedAtMs: null,
      });
      return { commandId, operationId, replayed: false };
    });
  }

  /**
   * A direct command owns the head it was shown at submission. Persisting the
   * expected revision turns a later head move into a visible CAS conflict;
   * callers cannot inject or retain an arbitrary expected revision.
   */
  commandView(operationId: string): CognitionCommandView | null {
    const command = this.dependencies.repository.findCommandByOperationId(operationId);
    if (command === null) {
      return null;
    }
    const operation = this.dependencies.repository.getOperation(operationId);
    if (operation === null) {
      throw new CognitionStateCorrupt();
    }
    return {
      commandId: command.commandId,
      operationId: command.operationId,
      channel: command.channel,
      kind: command.kind,
      state: operation.state,
      projectId: command.projectId,
      finalResult: command.finalResult,
      finalCognitionId: command.finalCognitionId,
      finalDetailCode: command.finalDetailCode,
      notificationDelivered: command.notificationDeliveredAtMs !== null,
      createdAtMs: command.createdAtMs,
      finalizedAtMs: command.finalizedAtMs,
    };
  }

  /** The one-time notification projection: true only for the first delivery. */
  markNotificationDelivered(commandId: string): boolean {
    return this.dependencies.repository.markCommandNotificationDelivered(commandId, Date.now());
  }

  /** Narrow status-scoping read: which Agent registration owns this command. */
  commandAgentRegistrationId(commandId: string): string | null {
    return (
      this.dependencies.repository.findCommandById(commandId)?.agentRegistrationId ?? null
    );
  }

  /**
   * Owner-checked Workshop detail. It exposes only structured candidates,
   * boundary facts and final state; neither prompts nor private model traces
   * are part of this read surface.
   */
  inspectOperation(operationId: string, projectId: string): {
    readonly operation: CognitionOperationRecord;
    readonly command: CognitionCommandView | null;
    readonly interpretations: readonly CognitionInterpretationRecord[];
    readonly targetSpans: readonly EvidenceSpanView[];
  } | null {
    const operation = this.dependencies.repository.getOperation(operationId);
    if (operation === null) return null;
    const command = this.dependencies.repository.findCommandByOperationId(operationId);
    if (command !== null && command.projectId !== projectId) return null;
    if (command === null && operation.targetSpanRefs.length === 0) return null;
    const targetSpans =
      operation.targetSpanRefs.length === 0
        ? []
        : this.dependencies.sourceEvidence.read({
            mode: 'EXACT_SPANS',
            projectId,
            purpose: 'USER_INSPECTION',
            evidenceSpanIds: operation.targetSpanRefs.map((reference) => reference.evidenceSpanId),
          }).spans;
    if (targetSpans.length !== operation.targetSpanRefs.length) return null;
    return {
      operation,
      command: command === null ? null : this.commandView(operationId),
      interpretations: this.dependencies.repository.listInterpretations(operationId),
      targetSpans,
    };
  }

  /** Current Hive detail rechecks the authoritative head and its provenance. */
  inspectCurrentCognition(cognitionId: string, projectId: string): {
    readonly revision: CurrentCognitionRevision;
    readonly createdByOperationId: string;
    readonly basis: readonly (CognitionTargetSpanRef & {
      readonly startUtf8Byte: number;
      readonly endUtf8Byte: number;
      readonly lineStart: number | null;
      readonly lineEnd: number | null;
      readonly quoteSha256: string;
    })[];
  } | null {
    const head = this.dependencies.repository.getCurrentHead(cognitionId);
    if (head === null || !this.admission.headVisibleInProject(head, projectId)) return null;
    const revisions = this.readCurrent([head.revisionId]);
    const revision = revisions[0];
    if (revision === undefined) return null;
    const basisLinks = this.dependencies.repository.listRevisionBasisRefs(head.revisionId);
    // USER_GLOBAL widens the Cognition's usable scope after an explicit
    // authorization; it does not re-home its Project-safe Source. Recheck
    // provenance at the origin Project and return only opaque basis refs, so
    // a cross-Project inspector cannot surface raw Source content by accident.
    const provenanceProjectId =
      head.effectiveScope === 'USER_GLOBAL' ? head.scopeProjectId : projectId;
    const spans = this.dependencies.sourceEvidence.read({
      mode: 'EXACT_SPANS',
      projectId: provenanceProjectId,
      purpose: 'USER_INSPECTION',
      evidenceSpanIds: basisLinks.map((reference) => reference.evidenceSpanId),
    }).spans;
    if (spans.length !== basisLinks.length) return null;
    const bySpanId = new Map(spans.map((span) => [span.evidenceSpanId, span]));
    const basis = basisLinks.map((reference) => {
      const span = bySpanId.get(reference.evidenceSpanId);
      if (span === undefined) throw new CognitionStateCorrupt();
      return {
        evidenceSpanId: reference.evidenceSpanId,
        sourceRevisionId: reference.sourceRevisionId,
        sourceId: span.sourceId,
        startUtf8Byte: span.startUtf8Byte,
        endUtf8Byte: span.endUtf8Byte,
        lineStart: span.lineStart,
        lineEnd: span.lineEnd,
        quoteSha256: span.quoteSha256,
      };
    });
    return { revision, createdByOperationId: head.createdByOperationId, basis };
  }

  // ---- F1-06: automatic coverage wake and file distillation entries ----

  /**
   * The capture-completion wake (design §11): a committed conversation event
   * upserts the durable stream subject and ensures one live automatic
   * operation for it. Called inside the capture transaction — the wake is the
   * owner-work handoff, there is no outbox. Only user prompts without a Stop
   * become an OPEN_TAIL; a committed Stop wakes the next window.
   */
  noteStreamEventCommitted(input: {
    readonly agentRegistrationId: string;
    readonly connectorInstallationId: string;
    readonly nativeSessionId: string;
    readonly projectId: string;
  }): void {
    const ref: DistillationSubjectRef = {
      kind: 'CONVERSATION_STREAM',
      agentRegistrationId: input.agentRegistrationId,
      connectorInstallationId: input.connectorInstallationId,
      nativeSessionId: input.nativeSessionId,
      projectId: input.projectId,
    };
    this.repository.transact(() => {
      this.ensureSubject(ref);
      const subjectKey = distillationSubjectKey(ref);
      if (this.repository.findNonTerminalSubjectOperationId(subjectKey) !== null) {
        return;
      }
      this.insertAutomaticOperation(subjectKey, COGNITION_AUTOMATIC_WINDOW_PRIORITY, null);
    });
  }

  /**
   * IMPORT_AND_DISTILL (F1-06): the file's Source/Evidence is already
   * committed; this binds the FileDistillationRef subject and enqueues the
   * first chunk operation at the manual-file priority. Large files reuse the
   * same DISTILL operation path — never a whole-file model request.
   */
  enqueueFileDistillation(input: {
    readonly sourceRevisionId: string;
    readonly projectId: string;
  }): string {
    const ref: DistillationSubjectRef = {
      kind: 'FILE_DISTILLATION',
      sourceRevisionId: input.sourceRevisionId,
      projectId: input.projectId,
    };
    return this.repository.transact(() => {
      this.ensureSubject(ref);
      const subjectKey = distillationSubjectKey(ref);
      const existing = this.repository.findNonTerminalSubjectOperationId(subjectKey);
      if (existing !== null) {
        return existing;
      }
      return this.insertAutomaticOperation(subjectKey, COGNITION_MANUAL_FILE_PRIORITY, input.sourceRevisionId);
    });
  }

  /** Insert or read the durable subject row (idempotent per subject key). */
  protected ensureSubject(ref: DistillationSubjectRef): DistillationStateRecord {
    const now = Date.now();
    return this.repository.ensureDistillationState({
      subjectKey: distillationSubjectKey(ref),
      subjectKind: ref.kind,
      agentRegistrationId: ref.kind === 'CONVERSATION_STREAM' ? ref.agentRegistrationId : null,
      connectorInstallationId: ref.kind === 'CONVERSATION_STREAM' ? ref.connectorInstallationId : null,
      nativeSessionId: ref.kind === 'CONVERSATION_STREAM' ? ref.nativeSessionId : null,
      projectId: ref.projectId,
      sourceRevisionId: ref.kind === 'FILE_DISTILLATION' ? ref.sourceRevisionId : null,
      processorVersion: COGNITION_AUTOMATIC_PROCESSOR_VERSION,
      nowMs: now,
    });
  }

  /** Trigger + operation for the next automatic window, in the caller's transaction. */
  protected insertAutomaticOperation(
    subjectKey: string,
    priority: number,
    sourceRevisionId: string | null,
  ): string {
    const now = Date.now();
    const triggerId = randomUUID();
    const operationId = randomUUID();
    this.repository.insertTrigger({
      triggerId,
      kind: 'AUTOMATIC_WINDOW',
      sourceRevisionId,
      observedDeletionGeneration: 0,
      processorVersion: COGNITION_AUTOMATIC_PROCESSOR_VERSION,
      priority,
      createdAtMs: now,
      subjectKey,
    });
    this.repository.insertOperation({
      operationId,
      triggerId,
      state: 'received',
      inputDigest: `sha256:${createHash('sha256').update(subjectKey, 'utf8').digest('hex')}`,
      permissionSnapshot: null,
      interpretationRounds: 0,
      retryCount: 0,
      nextRunAtMs: now,
      waitingDeadlineMs: null,
      lastErrorCode: null,
      claimToken: null,
      claimedAtMs: null,
      leaseUntilMs: null,
      resultRevisionId: null,
      failureCode: null,
      createdAtMs: now,
      updatedAtMs: now,
      terminalAtMs: null,
    });
    return operationId;
  }

  // ---- F1-06: the lexical projection port (owner truth for the Support FTS) ----

  /**
   * What the Support lexical worker may index for one revision. Null when the
   * revision is not the current head of an ACTIVE cognition, is deleted, or
   * any provenance is behind a deletion barrier — a rebuild never resurrects it.
   */
  readLexicalProjection(revisionId: string): CognitionLexicalProjection | null {
    const head = this.repository.getRevisionHead(revisionId);
    if (
      head === null ||
      !head.isCurrentHead ||
      head.lifecycle !== 'ACTIVE' ||
      head.deleted ||
      this.dependencies.repository.isSourceChangeSuspended(head.cognitionId)
    ) {
      return null;
    }
    const evidence = this.repository.listRevisionEvidenceRefs(revisionId);
    const refs = this.provenance.resolve(head.scopeProjectId, evidence);
    if (refs.length !== evidence.length || this.provenance.barrierTripped(refs, 0)) {
      return null;
    }
    return {
      revisionId: head.revisionId,
      cognitionId: head.cognitionId,
      statement: head.statement,
      type: head.type,
      effectiveScope: head.effectiveScope,
      scopeProjectId: head.scopeProjectId,
      scopeAgentRegistrationId: head.scopeAgentRegistrationId,
      temporalValidity: head.temporalValidity,
    };
  }

  /** The rebuild source: every current head of an ACTIVE, non-deleted cognition. */
  listCurrentRevisionRefs(): readonly { readonly revisionId: string; readonly cognitionId: string }[] {
    return this.repository.listCurrentRevisionRefs();
  }

  /** Delete sweep facts: revisions whose BASIS or SUPPORT cites the Source. */
  revisionIdsWithEvidenceInSource(sourceId: string): readonly string[] {
    return this.repository.revisionIdsWithEvidenceIn(
      this.dependencies.sourceEvidence.listSourceRevisionIds(sourceId),
    );
  }

  /**
   * The delete-confirmation preview uses exactly the same BASIS/SUPPORT rule
   * as propagation below. It examines only ids and link roles, never a Source
   * body or Evidence quote, and it counts current ACTIVE heads once.
   */
  sourceDeletionImpact(sourceId: string): SourceDeletionCognitionImpact {
    const deletedSourceRevisionIds = this.dependencies.sourceEvidence.listSourceRevisionIds(sourceId);
    if (deletedSourceRevisionIds.length === 0) {
      return { affectedCognitionCount: 0, successorCount: 0, retractionCount: 0 };
    }
    const cognitionIds = new Set(
      this.repository
        .revisionIdsWithEvidenceIn(deletedSourceRevisionIds)
        .map((revisionId) => this.repository.getRevisionHead(revisionId)?.cognitionId)
        .filter((cognitionId): cognitionId is string => cognitionId !== undefined),
    );
    let successorCount = 0;
    let retractionCount = 0;
    const deleted = new Set(deletedSourceRevisionIds);
    for (const cognitionId of cognitionIds) {
      const head = this.repository.getCurrentHead(cognitionId);
      if (head === null || !head.isCurrentHead || head.deleted || head.lifecycle !== 'ACTIVE') {
        continue;
      }
      const evidence = this.repository.listRevisionEvidenceRefs(head.revisionId);
      if (!evidence.some((ref) => deleted.has(ref.sourceRevisionId))) {
        continue;
      }
      if (evidence.some((ref) => ref.linkRole === 'BASIS' && !deleted.has(ref.sourceRevisionId))) {
        successorCount += 1;
      } else {
        retractionCount += 1;
      }
    }
    return {
      affectedCognitionCount: successorCount + retractionCount,
      successorCount,
      retractionCount,
    };
  }

  // ---- CognitionReadPort (F1-07; the F1-08 Context seam) ----

  /**
   * Confirms current heads for the lexical candidates a caller collected.
   * `cg_cognitions.current_revision_id` is the only head truth; a revision
   * that is not the current head of an ACTIVE cognition, is deleted, or
   * whose provenance sits behind a deletion barrier does not come back.
   */
  readCurrent(revisionIds: readonly string[]): readonly CurrentCognitionRevision[] {
    return this.contextReads.readCurrent(revisionIds);
  }

  inspectContextCandidate(revisionId: string): ContextCandidateInspection | null {
    return this.contextReads.inspectCandidate(revisionId);
  }

  /** The owner commit watermark (receipt sequence the commits have written). */
  currentWatermark(): string {
    return String(this.dependencies.lexicalReceipts.writtenWatermark());
  }

  // ---- OwnerWorkParticipant (MODEL lane) ----

  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    return this.dependencies.repository
      .claimDue(nowMs, limit, this.dependencies.claimLeaseMs)
      .map((claimed) => ({
        ownerId: this.participantId,
        workId: claimed.operationId,
        claimToken: claimed.claimToken,
        leaseUntilMs: claimed.leaseUntilMs,
        deadlineMs: claimed.leaseUntilMs,
      }));
  }

  /** The interactive-drive claim seam (same CAS as the lane claim). */
  claimSpecific(operationId: string): OwnerWorkClaim | null {
    const claimed = this.dependencies.repository.claimSpecific(
      operationId,
      this.dependencies.claimLeaseMs,
    );
    if (claimed === null) {
      return null;
    }
    return {
      ownerId: this.participantId,
      workId: claimed.operationId,
      claimToken: claimed.claimToken,
      leaseUntilMs: claimed.leaseUntilMs,
      deadlineMs: claimed.leaseUntilMs,
    };
  }

  /**
   * The bounded interactive wait behind every submit entry point (detailed
   * design §10.2): drive the operation through the same claim/execute path
   * the MODEL lane uses until it reaches its final result or the budget is
   * spent — never a transport shortcut that answers "saved" early. Whatever
   * remains is picked up later by the lane.
   */
  async driveInteractive(operationId: string, deadlineMs: number): Promise<void> {
    for (;;) {
      const view = this.commandView(operationId);
      if (view === null || view.finalResult !== null || Date.now() >= deadlineMs) {
        return;
      }
      const claim = this.claimSpecific(operationId);
      if (claim === null) {
        return;
      }
      const signal = AbortSignal.timeout(Math.max(1, deadlineMs - Date.now()));
      await this.executeClaim(claim, signal);
    }
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return this.dependencies.repository.renewClaim(claim.workId, claim.claimToken, leaseUntilMs);
  }

  async executeClaim(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    const held = this.dependencies.repository.getOperation(claim.workId);
    if (
      held === null ||
      held.claimToken !== claim.claimToken ||
      COGNITION_TERMINAL_STATES.includes(held.state as never)
    ) {
      throw new CognitionWorkInvariantViolation(claim.workId);
    }
    await this.explicit.driveClaimed(claim, signal);
    const after = this.dependencies.repository.getOperation(claim.workId);
    if (after !== null && after.claimToken === claim.claimToken) {
      // A successful pass must have released the claim (terminal or re-queued).
      throw new CognitionWorkInvariantViolation(claim.workId);
    }
  }

  failClaim(claim: OwnerWorkClaim, failure: OwnerWorkFailure): void {
    const row = this.dependencies.repository.getOperation(claim.workId);
    if (row === null) {
      throw new CognitionWorkInvariantViolation(claim.workId);
    }
    if (row.claimToken !== claim.claimToken) {
      // The owner itself already transitioned the row (a terminal state or a
      // fresh claim): this stale failure must never touch another claim.
      if (COGNITION_TERMINAL_STATES.includes(row.state as never) || row.claimToken !== null) {
        return;
      }
      throw new CognitionWorkInvariantViolation(claim.workId);
    }
    const attempts = row.retryCount + 1;
    if (attempts >= this.dependencies.retryPolicy.maxAttempts) {
      this.admission.terminate(row, claim.claimToken, {
        state: 'failed',
        finalResult: 'FAILED',
        detailCode: failure.errorCode,
      });
      this.dependencies.onTerminalFailure?.({
        operationId: row.operationId,
        errorCode: failure.errorCode,
        attempts,
      });
      return;
    }
    this.dependencies.repository.transitionOperation(row.operationId, claim.claimToken, {
      state: 'retry_pending',
      retryCount: attempts,
      nextRunAtMs: Date.now() + this.dependencies.retryPolicy.delayMs(attempts, row.operationId),
      lastErrorCode: failure.errorCode,
      releaseClaim: true,
    });
  }

  /** Restart-only recovery: expired leases become claimable again. */
  recoverExpiredClaims(nowMs: number): number {
    return this.dependencies.repository.recoverExpiredClaims(
      nowMs,
      'COGNITION_OPERATION_LEASE_EXPIRED',
    );
  }

  // ---- LifecycleParticipant (delete barrier sweep) ----

  /** Re-evaluates already-suspended heads after the preparation receipt commits. */
  supports(operation: LifecycleOperation): boolean {
    return (
      operation.operationKind === 'DELETE_SOURCE' && operation.targetIdentityKind === 'SOURCE_ID'
    );
  }

  apply(operation: LifecycleOperation): ParticipantResult {
    if (!this.supports(operation) || operation.targetIdentityKind !== 'SOURCE_ID') {
      throw new CognitionStateCorrupt();
    }
    this.reevaluateSuspendedCognitions(operation);
    return { outcome: 'APPLIED' };
  }

  /**
   * The preparation half of deleted-source propagation. It persists a
   * Cognition-owned causal fact before a later re-evaluation can fail, so
   * current heads become effectively SUSPENDED_SOURCE_CHANGE immediately and
   * remain so throughout bounded retry.
   */
  suspendSourceChange(operation: LifecycleOperation): ParticipantResult {
    if (!this.supports(operation) || operation.targetIdentityKind !== 'SOURCE_ID') {
      throw new CognitionStateCorrupt();
    }
    const sourceId = operation.sourceId;
    const now = Date.now();
    const affected = this.dependencies.repository
      .listNonTerminalOperationTargets()
      .filter((entry) => this.operationTargetsSource(entry, sourceId))
      .map((entry) => entry.operationId);
    for (const operationId of affected) {
      this.dependencies.repository.discardOperationForDeletedSource(operationId, now);
      this.dependencies.repository.finalizeCommandForOperation(operationId, {
        finalResult: 'REFUSED',
        finalCognitionId: null,
        finalDetailCode: 'DISCARDED_DELETED_GENERATION',
        finalizedAtMs: now,
      });
    }
    const deletedSourceRevisionIds = new Set(
      this.dependencies.sourceEvidence.listSourceRevisionIds(sourceId),
    );
    const cognitionIds = new Set(
      this.dependencies.repository
        .revisionIdsWithEvidenceIn([...deletedSourceRevisionIds])
        .map((revisionId) => this.dependencies.repository.getRevisionHead(revisionId)?.cognitionId)
        .filter((cognitionId): cognitionId is string => cognitionId !== undefined),
    );
    for (const cognitionId of cognitionIds) {
      const head = this.dependencies.repository.getCurrentHead(cognitionId);
      if (head === null || !head.isCurrentHead || head.deleted || head.lifecycle !== 'ACTIVE') {
        continue;
      }
      for (const evidence of this.dependencies.repository.listRevisionEvidenceRefs(head.revisionId)) {
        if (!deletedSourceRevisionIds.has(evidence.sourceRevisionId)) {
          continue;
        }
        this.dependencies.repository.upsertSourceChangeSuspension({
          operationId: operation.operationId,
          cognitionId: head.cognitionId,
          suspendedRevisionId: head.revisionId,
          sourceId,
          sourceRevisionId: evidence.sourceRevisionId,
          deletionGeneration: operation.deletionGeneration,
          createdAtMs: now,
        });
      }
    }
    return { outcome: 'APPLIED' };
  }

  /**
   * A received explicit command has not necessarily reached target resolution
   * yet. Its immutable exact EvidenceRef hint is still enough to resolve a
   * source id while DELETE_SOURCE is being propagated (before SourceEvidence
   * is physically erased). This keeps the deletion barrier authoritative for
   * both a pre-model race and an already-interpreting claim, without treating
   * an absent future capture as if it had been deleted.
   */
  private operationTargetsSource(
    entry: { readonly operationId: string; readonly targetSpanRefs: readonly CognitionTargetSpanRef[] },
    sourceId: string,
  ): boolean {
    if (entry.targetSpanRefs.some((ref) => ref.sourceId === sourceId)) {
      return true;
    }
    const command = this.dependencies.repository.findCommandByOperationId(entry.operationId);
    if (
      command?.projectId === null ||
      command?.projectId === undefined ||
      command.targetHint?.kind !== 'EVIDENCE_REFS'
    ) {
      return false;
    }
    return this.dependencies.sourceEvidence
      .findEvidenceTargetRefs({
        projectId: command.projectId,
        evidenceSpanIds: command.targetHint.evidenceSpanIds,
      })
      .some((ref) => ref.sourceId === sourceId);
  }

  private reevaluateSuspendedCognitions(
    operation: Extract<LifecycleOperation, { readonly targetIdentityKind: 'SOURCE_ID' }>,
  ): void {
    for (const cognitionId of this.dependencies.repository.cognitionIdsSuspendedBySourceChangeOperation(
      operation.operationId,
    )) {
      const head = this.repository.getCurrentHead(cognitionId);
      if (head === null || !head.isCurrentHead || head.deleted || head.lifecycle !== 'ACTIVE') {
        this.dependencies.repository.clearSourceChangeSuspensions(cognitionId);
        continue;
      }
      // Overlapping deletes are re-evaluated together. Otherwise re-evaluating
      // A would attempt to verify B through SourceEvidence after B's barrier
      // already made it unreadable, leaving two correct barriers in a retry
      // loop. The causal facts, not a mutable enum, make this composable.
      const suspendedSourceRevisionIds = new Set(
        this.dependencies.repository
          .listSourceChangeSuspensions(cognitionId)
          .map((suspension) => suspension.sourceRevisionId),
      );
      const evidence = this.repository.listRevisionEvidenceRefs(head.revisionId);
      const removed = evidence.filter((ref) => suspendedSourceRevisionIds.has(ref.sourceRevisionId));
      if (removed.length === 0) {
        // A concurrent re-evaluation already wrote a clean successor.
        this.dependencies.repository.clearSourceChangeSuspensions(cognitionId);
        continue;
      }
      const retained = evidence.filter(
        (ref) => !suspendedSourceRevisionIds.has(ref.sourceRevisionId),
      );
      const retainedRefs = this.provenance.resolve(head.scopeProjectId, retained);
      if (
        retainedRefs.length !== retained.length ||
        this.provenance.barrierTripped(retainedRefs, 0)
      ) {
        // A different barrier has overtaken this re-evaluation. Failing the
        // participant preserves the original barrier and retries visibly;
        // it never writes a successor with unverified provenance.
        throw new CognitionStateCorrupt();
      }
      const retainedBySpan = new Map(
        retainedRefs.map((ref) => [ref.evidenceSpanId, ref] as const),
      );
      const basisSpanRefs: Array<CognitionTargetSpanRef & { ordinal: number }> = [];
      const supportSpanRefs: Array<CognitionTargetSpanRef & { ordinal: number }> = [];
      for (const evidenceRef of retained) {
        const resolved = retainedBySpan.get(evidenceRef.evidenceSpanId);
        if (resolved === undefined) {
          throw new CognitionStateCorrupt();
        }
        (evidenceRef.linkRole === 'BASIS' ? basisSpanRefs : supportSpanRefs).push({
          ...resolved,
          ordinal: evidenceRef.ordinal,
        });
      }
      const isRetraction = basisSpanRefs.length === 0;
      const successorRevisionId = randomUUID();
      const now = Date.now();
      this.repository.insertRevisionSuccessor({
        revisionId: successorRevisionId,
        cognitionId: head.cognitionId,
        revisionNo: head.revisionNo + 1,
        statement: isRetraction ? SOURCE_DELETION_RETRACTION_STATEMENT : head.statement,
        type: head.type,
        effectiveScope: head.effectiveScope,
        scopeProjectId: head.scopeProjectId,
        scopeAgentRegistrationId: head.scopeAgentRegistrationId,
        scopeAuthorization: head.scopeAuthorization,
        allowedInfluence: head.allowedInfluence,
        temporalValidity: head.temporalValidity,
        uncertainty: head.uncertainty,
        assertion: head.assertion,
        createdByOperationId: operation.operationId,
        parentRevisionId: head.revisionId,
        parentRelation: 'SUPERSEDES',
        basisSpanRefs,
        supportSpanRefs,
        createdAtMs: now,
      });
      if (
        !this.repository.compareAndSwapHead(
          head.cognitionId,
          head.revisionId,
          successorRevisionId,
          isRetraction ? 'WITHDRAWN' : 'ACTIVE',
        )
      ) {
        throw new CognitionHeadConflict();
      }
      this.dependencies.lexicalReceipts.recordProjectionWork({
        revisionId: successorRevisionId,
        cognitionId: head.cognitionId,
        supersedesRevisionId: head.revisionId,
        createdAtMs: now,
      });
      this.dependencies.repository.clearSourceChangeSuspensions(cognitionId);
    }
  }

}
