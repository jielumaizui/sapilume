import { createHash, randomUUID } from 'node:crypto';
import {
  type LocalOwnerWorkPass,
  type OwnerWorkClaim,
  type OwnerWorkFailure,
  type OwnerWorkParticipant,
  type SettleLocalOwnerWork,
} from '../../support/durable-work/owner-work-contract.js';
import { CognitionAdmissionPolicy } from './cognition-admission-policy.js';
import { CognitionAutomaticWorker } from './cognition-automatic-worker.js';
import { COGNITION_INTERPRETATION_MAX_ROUNDS_KEY } from './cognition-configuration.js';
import { CognitionConsolidationWorker, scheduleConsolidationCuts } from './cognition-consolidation-worker.js';
import { CognitionContextReadFacade } from './cognition-context-read-facade.js';
import {
  COGNITION_AUTOMATIC_PROCESSOR_VERSION,
  COGNITION_AUTOMATIC_WINDOW_PRIORITY,
  COGNITION_EXPLICIT_COMMAND_PRIORITY,
  COGNITION_MANUAL_FILE_PRIORITY,
  COGNITION_PROCESSOR_VERSION,
  COGNITION_TERMINAL_STATES,
  CognitionCommandInvalid,
  CognitionCommandReplayConflict,
  type CognitionCommandView,
  type CognitionLexicalProjection,
  type CognitionReadPort,
  CognitionStateCorrupt,
  type CognitionSubmitReceipt,
  CognitionSubmitRequestSchema,
  CognitionTargetBusy,
  type CognitionTargetSpanRef,
  type CognitionTargetHint,
  CognitionWorkInvariantViolation,
  type CurrentCognitionRevision,
  type DistillationSubjectRef,
  distillationSubjectKey,
  normalizeStatementText,
} from './cognition-contract.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import { CognitionDirectCommandCoordinator } from './cognition-direct-command-coordinator.js';
import { CognitionEvaluationPreview, type CognitionEvaluationPreviewInput, type CognitionEvaluationPreviewResult } from './cognition-evaluation-preview.js';
import { CognitionExplicitCoordinator } from './cognition-explicit-coordinator.js';
import { settleLocalQuotePass, type CognitionOrchestrationOwnerPort } from './cognition-orchestration-internals.js';
import { CognitionOrganization } from './cognition-organization.js';
import type {
  CognitionCollection,
  CognitionDeliveryException,
  CognitionOrganizationCatalogKind,
  CognitionOrganizationCatalogPage,
  CognitionOrganizationView,
  CognitionTopic,
} from './cognition-organization-contract.js';
import { freezeCognitionOperationPolicy } from './cognition-policy-port.js';
import { CognitionRelationPolicy } from './cognition-relation-policy.js';
import { type CognitionSourceRetractionInput, exclusiveSourceDeletionSnapshot, recordExclusiveSourceRetractions } from './cognition-source-deletion.js';
import { CognitionSourceProvenancePolicy } from './cognition-source-provenance-policy.js';
import { CognitionWorkshop } from './cognition-workshop.js';
import type { CognitionWorkshopDetail } from './cognition-workshop-contract.js';

export type { CognitionDependencies } from './cognition-dependencies.js';

import type {
  CognitionCommandRecord,
  CognitionExportRevisionPage,
  CognitionHeadIdentity,
  CognitionOperationClaim,
  DistillationStateRecord,
  ExclusiveSourceCognitionSnapshot,
} from './cognition-persistence-contract.js';
import type { CognitionReadinessReference, CognitionReadinessSnapshot } from './cognition-readiness-contract.js';
import { CognitionReadinessRecovery } from './cognition-readiness-recovery.js';

export {
  COGNITION_CONFIGURATION_KEY_LIST,
  COGNITION_INTERPRETATION_MAX_ROUNDS_KEY,
  COGNITION_MODEL_CONCURRENCY_KEY,
  COGNITION_MODEL_STRUCTURED_REPAIR_KEY,
  COGNITION_MODEL_TOTAL_ATTEMPTS_KEY,
  COGNITION_SEMANTIC_REBASE_MAX_KEY,
  CognitionConfiguration,
  type CognitionConfigurationKey,
  CognitionConfigurationStoreMissing,
  type CognitionConfigurationView,
  cognitionConfigurationKeyBounds,
} from './cognition-configuration.js';
export type {
  CognitionAdmissionDecisionInsert,
  CognitionCommandFinalization,
  CognitionCommandRecord,
  CognitionCommitInsert,
  CognitionEligibilityPort,
  CognitionEvidencePort,
  CognitionExplicitCommandInsert,
  CognitionInterpretationInsert,
  CognitionInterpretationRecord,
  CognitionModelCallInsert,
  CognitionModelResolution,
  CognitionOperationClaim,
  CognitionOperationInsert,
  CognitionOperationRecord,
  CognitionOperationTransition,
  CognitionProposalInsert,
  CognitionProposalRecord,
  CognitionRepository,
  CognitionRevisionEvidenceRef,
  CognitionRevisionHeadRecord,
  CognitionSemanticRelationInsert,
  CognitionSuccessorInsert,
  CognitionTerminalFailure,
  CognitionTriggerInsert,
  CoverageSegmentChannel,
  CoverageSegmentInsert,
  CoverageSegmentKind,
  CoverageWindowStatus,
  DistillationStateRecord,
  WindowContentResult,
  WindowPlanFacts,
} from './cognition-persistence-contract.js';

function explicitCommandInputDigest(input: ReturnType<typeof CognitionSubmitRequestSchema.parse>, targetHint: CognitionTargetHint | null): string {
  return `sha256:${createHash('sha256')
    .update(
      JSON.stringify({
        kind: input.kind,
        commandText: normalizeStatementText(input.commandText),
        targetHint,
        useForEvolution: input.useForEvolution,
        modelPurpose: input.modelPurpose,
      }),
      'utf8',
    )
    .digest('hex')}`;
}

/** Single cg_* owner; commit re-checks evidence, deletion, permission, proposal identity and head. */
export class Cognition implements OwnerWorkParticipant, CognitionReadPort {
  readonly participantId = 'cognition';
  readonly lane = 'MODEL' as const;
  private readonly contextReads: CognitionContextReadFacade;
  private readonly provenance: CognitionSourceProvenancePolicy;
  private readonly relations: CognitionRelationPolicy;
  private readonly admission: CognitionAdmissionPolicy;
  private readonly automatic: CognitionAutomaticWorker;
  private readonly consolidation: CognitionConsolidationWorker;
  private readonly direct: CognitionDirectCommandCoordinator;
  private readonly explicit: CognitionExplicitCoordinator;
  private readonly organization: CognitionOrganization;
  private readonly workshop: CognitionWorkshop;
  private readonly evaluationPreview: CognitionEvaluationPreview;
  private readonly readiness: CognitionReadinessRecovery;
  private problemHistory: { accept(episodeId: string): void; recover(): void } | null = null;

  constructor(private readonly dependencies: CognitionDependencies) {
    this.readiness = new CognitionReadinessRecovery(dependencies, (subjectKey, priority, sourceRevisionId, ref) =>
      this.insertAutomaticOperation(subjectKey, priority, sourceRevisionId, ref),
    );
    const owner: CognitionOrchestrationOwnerPort = {
      ensureSubject: (ref) => this.ensureSubject(ref),
      insertAutomaticOperation: (subjectKey, priority, sourceRevisionId) => this.insertAutomaticOperation(subjectKey, priority, sourceRevisionId),
      scheduleConsolidation: (episodeId, subjectKey, nowMs) => scheduleConsolidationCuts(dependencies, episodeId, subjectKey, nowMs),
      conversationEpisodeSettled: (episodeId) => this.problemHistory?.accept(episodeId),
      readLexicalProjection: (revisionId) => this.readLexicalProjection(revisionId),
      renewClaim: (claim, leaseUntilMs) => this.renewClaim(claim, leaseUntilMs),
    };
    this.provenance = new CognitionSourceProvenancePolicy(dependencies);
    this.relations = new CognitionRelationPolicy(dependencies, owner, this.provenance);
    this.admission = new CognitionAdmissionPolicy(dependencies, owner, this.provenance);
    this.evaluationPreview = new CognitionEvaluationPreview(dependencies, this.admission, this.relations, this.provenance);
    this.automatic = new CognitionAutomaticWorker(dependencies, owner, this.admission, this.relations, this.provenance);
    this.consolidation = new CognitionConsolidationWorker(dependencies, this.admission, this.relations, this.provenance);
    this.direct = new CognitionDirectCommandCoordinator(dependencies, this.admission);
    this.organization = new CognitionOrganization(dependencies.organizationRepository, dependencies.userId);
    this.explicit = new CognitionExplicitCoordinator(
      dependencies,
      owner,
      this.admission,
      this.automatic,
      this.consolidation,
      this.direct,
      this.relations,
      this.provenance,
      this.organization,
    );
    this.contextReads = new CognitionContextReadFacade({
      repository: dependencies.repository,
      sourceEvidence: dependencies.sourceEvidence,
    });
    this.workshop = new CognitionWorkshop(dependencies.workshopRepository, dependencies.canonicalDirectSignalCount, dependencies.sourceEvidence);
  }

  organizationCatalog(kind: CognitionOrganizationCatalogKind, cursor: string | null, limit: number): CognitionOrganizationCatalogPage {
    return this.organization.catalog(kind, cursor, limit);
  }

  createTopic(displayName: string, cognitionId: string, idempotencyKey: string): CognitionTopic {
    return this.organization.createTopic(displayName, cognitionId, idempotencyKey);
  }

  removeTopicMembership(topicId: string, cognitionId: string): void {
    this.organization.removeTopicMembership(topicId, cognitionId);
  }

  addTopicMembership(topicId: string, cognitionId: string): void {
    this.organization.addTopicMembership(topicId, cognitionId);
  }

  confirmTopic(topicId: string, displayName: string): CognitionTopic {
    return this.organization.confirmTopic(topicId, displayName);
  }

  createCollection(displayName: string, cognitionId: string | null, idempotencyKey: string): CognitionCollection {
    return this.organization.createCollection(displayName, cognitionId, idempotencyKey);
  }
  removeCollectionItem(collectionId: string, cognitionId: string): void {
    this.organization.removeCollectionItem(collectionId, cognitionId);
  }

  addCollectionItem(collectionId: string, cognitionId: string): void {
    this.organization.addCollectionItem(collectionId, cognitionId);
  }

  renameCollection(collectionId: string, displayName: string): CognitionCollection {
    return this.organization.renameCollection(collectionId, displayName);
  }

  nestCollection(parentCollectionId: string, childCollectionId: string): void {
    this.organization.nestCollection(parentCollectionId, childCollectionId);
  }

  unnestCollection(parentCollectionId: string, childCollectionId: string): void {
    this.organization.unnestCollection(parentCollectionId, childCollectionId);
  }

  deleteCollection(collectionId: string): void {
    this.organization.deleteCollection(collectionId);
  }

  setDeliveryException(cognitionId: string, agentRegistrationId: string, decision: CognitionDeliveryException): void {
    this.organization.setDeliveryException(cognitionId, agentRegistrationId, decision);
  }

  cognitionOrganization(cognitionId: string, input?: { readonly cursor: string | null; readonly limit: number }): CognitionOrganizationView | null {
    return this.organization.inspect(cognitionId, input);
  }

  async exclusiveSourceDeletionSnapshot(sourceId: string): Promise<ExclusiveSourceCognitionSnapshot | null> {
    return exclusiveSourceDeletionSnapshot({
      sourceId,
      sourceEvidence: this.dependencies.sourceEvidence,
      repository: this.dependencies.repository,
    });
  }

  cognitionHeadIdentity(): CognitionHeadIdentity {
    return this.dependencies.repository.cognitionHeadIdentity();
  }

  retractExclusiveSourceCognitions(input: CognitionSourceRetractionInput): void {
    recordExclusiveSourceRetractions(this.dependencies, input);
  }

  private get repository() {
    return this.dependencies.repository;
  }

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
      throw new CognitionCommandInvalid(parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
    }
    const input = parsed.data;
    return this.dependencies.repository.transact(() => {
      const existing = this.dependencies.repository.findCommandByIdempotency(input.channel, input.callerIdempotencyKey);
      if (existing !== null) {
        // Only an omitted expected head reuses the first accepted target.
        // An explicit head remains part of the original input digest.
        const targetHint =
          input.targetHint?.kind === 'COGNITION_ID' && input.targetHint.expectedRevisionId === undefined && existing.targetHint?.kind === 'COGNITION_ID'
            ? { ...input.targetHint, expectedRevisionId: existing.targetHint.expectedRevisionId }
            : input.targetHint;
        const inputDigest = this.dependencies.repository.getOperationInputDigest(existing.operationId);
        if (existing.agentRegistrationId !== input.agentRegistrationId || inputDigest !== explicitCommandInputDigest(input, targetHint)) {
          throw new CognitionCommandReplayConflict();
        }
        return {
          commandId: existing.commandId,
          operationId: existing.operationId,
          replayed: true,
        };
      }
      if (input.modelPurpose === 'JUDGMENT_STANDARD_EXTRACTION') {
        const formation = this.dependencies.judgmentStandardFormation();
        if (!formation.p5Enabled || !formation.judgmentStandardFormationEnabled) {
          throw new CognitionCommandInvalid('judgment-standard formation is disabled');
        }
      }
      if (input.useForEvolution && this.dependencies.evolutionProgrammeId?.() == null) {
        throw new CognitionCommandInvalid('Enable improvements before using a correction for this improvement');
      }
      const { targetHint, targetCognitionId } = this.direct.captureDirectTargetHead(input);
      if (targetCognitionId !== null && this.dependencies.repository.findActiveCommandByTarget(targetCognitionId) !== null) {
        throw new CognitionTargetBusy(targetCognitionId);
      }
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
        requestIdFingerprint: createHash('sha256').update(`${input.channel}\0${input.callerIdempotencyKey}`, 'utf8').digest('hex'),
      });
      this.dependencies.repository.insertOperation({
        operationId,
        operationKind: 'INTERPRETATION',
        modelPurpose: input.modelPurpose,
        triggerId,
        state: 'received',
        inputDigest: explicitCommandInputDigest(input, targetHint),
        permissionSnapshot: null,
        ...freezeCognitionOperationPolicy(this.dependencies.configuration, this.dependencies.policy, now, 'INTERPRETATION'),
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
        useForEvolution: input.useForEvolution,
        callerIdempotencyKey: input.callerIdempotencyKey,
        agentRegistrationId: input.agentRegistrationId,
        targetHint,
        targetCognitionId,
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

  /** Content-free view of the accepted command and its durable operation. */
  commandView(operationId: string): CognitionCommandView | null {
    const command = this.dependencies.repository.findCommandByOperationId(operationId);
    return command === null ? null : this.toCommandView(command);
  }

  commandViewByIdempotency(channel: 'BROWSER' | 'MCP' | 'HOOK', callerIdempotencyKey: string): CognitionCommandView | null {
    const command = this.dependencies.repository.findCommandByIdempotency(channel, callerIdempotencyKey);
    return command === null ? null : this.toCommandView(command);
  }

  private toCommandView(command: CognitionCommandRecord): CognitionCommandView {
    const state = this.dependencies.repository.getOperationState(command.operationId);
    if (state === null) {
      throw new CognitionStateCorrupt();
    }
    return {
      commandId: command.commandId,
      operationId: command.operationId,
      channel: command.channel,
      kind: command.kind,
      state,
      finalResult: command.finalResult,
      finalCognitionId: command.finalCognitionId,
      finalDetailCode: command.finalDetailCode,
      notificationDelivered: command.notificationDeliveredAtMs !== null,
      createdAtMs: command.createdAtMs,
      finalizedAtMs: command.finalizedAtMs,
    };
  }

  /** Opaque, content-free terminal state consumed by the owning file-import receipt. */
  distillationTerminalResult(operationId: string): string | null {
    const operation = this.dependencies.repository.getOperation(operationId);
    if (operation === null || !COGNITION_TERMINAL_STATES.includes(operation.state as never)) {
      return null;
    }
    return operation.state;
  }

  /** The one-time notification projection: true only for the first delivery. */
  markNotificationDelivered(commandId: string): boolean {
    return this.dependencies.repository.markCommandNotificationDelivered(commandId, Date.now());
  }

  /** Narrow status-scoping read: which Agent registration owns this command. */
  commandAgentRegistrationId(commandId: string): string | null {
    return this.dependencies.repository.findCommandById(commandId)?.agentRegistrationId ?? null;
  }

  /** Content-free proof that one opted-in correction committed a real successor. */
  readEvolutionCorrectionIdentity(commandId: string): {
    readonly cognitionId: string;
    readonly previousRevisionId: string;
    readonly successorRevisionId: string;
    readonly originalOperationId: string;
    readonly policyCandidateId: string | null;
    readonly policyEvaluationId: string | null;
    readonly previewEligible: boolean;
    readonly originalSourceIds: readonly string[];
  } | null {
    const command = this.dependencies.repository.findCommandById(commandId);
    if (command?.kind !== 'CORRECT' || !command.useForEvolution || command.finalResult !== 'SAVED' || command.finalDetailCode !== 'COGNITION_CORRECTED')
      return null;
    const operation = this.dependencies.repository.getOperation(command.operationId);
    const hint = command.targetHint;
    if (
      operation?.state !== 'completed' ||
      operation.resultRevisionId === null ||
      hint?.kind !== 'COGNITION_ID' ||
      hint.expectedRevisionId === undefined ||
      command.finalCognitionId !== hint.cognitionId
    )
      return null;
    const originalOperationId = this.repository.creationOperationForRevision(hint.expectedRevisionId);
    if (originalOperationId === null) return null;
    const original = this.dependencies.repository.getOperation(originalOperationId);
    return {
      cognitionId: hint.cognitionId,
      previousRevisionId: hint.expectedRevisionId,
      successorRevisionId: operation.resultRevisionId,
      originalOperationId,
      policyCandidateId: original?.policyCandidateId ?? null,
      policyEvaluationId: original?.policyEvaluationId ?? null,
      previewEligible: original?.operationKind === 'INTERPRETATION' && original.modelPreparation !== null && original.state === 'completed',
      originalSourceIds: [...new Set([...(original?.targetSpanRefs ?? []), ...(original?.contextSpanRefs ?? [])].map((ref) => ref.sourceId))],
    };
  }

  readEvolutionFailureTraces(limit: number) {
    return this.dependencies.repository.listEvolutionFailureTraces(limit);
  }

  readModelRouteTraces(operationKind: 'INTERPRETATION' | 'CONSOLIDATION', limit: number) {
    return this.dependencies.repository.listModelRouteTraces(operationKind, limit);
  }

  readEvolutionFailureTracesAfter(afterSeq: number, limit: number) {
    return this.dependencies.repository.listEvolutionFailureTracesAfter(afterSeq, limit);
  }

  configuredInterpretationMaxRounds() {
    return this.dependencies.configuration.effective(COGNITION_INTERPRETATION_MAX_ROUNDS_KEY);
  }

  previewInterpretation(input: CognitionEvaluationPreviewInput): Promise<CognitionEvaluationPreviewResult> {
    return this.evaluationPreview.run(input);
  }

  /**
   * Owner-checked Workshop detail. It exposes only structured candidates,
   * boundary facts and final state; neither prompts nor private model traces
   * are part of this read surface.
   */
  inspectOperation(operationId: string, input: { readonly cursor?: string | null; readonly limit?: number } = {}): CognitionWorkshopDetail | null {
    return this.workshop.inspect(operationId, input);
  }

  /** Current Hive detail rechecks the authoritative head and its provenance. */
  inspectCurrentCognition(cognitionId: string): {
    readonly revision: CurrentCognitionRevision;
    readonly createdByOperationId: string | null;
    readonly basis: readonly (CognitionTargetSpanRef & {
      readonly startUtf8Byte: number;
      readonly endUtf8Byte: number;
      readonly lineStart: number | null;
      readonly lineEnd: number | null;
      readonly quoteSha256: string;
    })[];
  } | null {
    const head = this.dependencies.repository.getCurrentHead(cognitionId);
    if (head === null || !this.admission.headVisible(head)) return null;
    const revisions = this.readCurrent([head.revisionId]);
    const revision = revisions[0];
    if (revision === undefined) return null;
    const basisLinks = this.dependencies.repository.listRevisionBasisRefs(head.revisionId);
    // Raw Evidence remains SourceEvidence-owned. Missing provenance is shown
    // through ProvenanceHealth and never reconstructed from historical text.
    const spans = this.dependencies.sourceEvidence.read({
      mode: 'EXACT_SPANS',
      purpose: 'USER_INSPECTION',
      evidenceSpanIds: basisLinks.map((reference) => reference.evidenceSpanId),
    }).spans;
    const bySpanId = new Map(spans.map((span) => [span.evidenceSpanId, span]));
    const basis = basisLinks.flatMap((reference) => {
      const span = bySpanId.get(reference.evidenceSpanId);
      return span === undefined
        ? []
        : [
            {
              evidenceSpanId: reference.evidenceSpanId,
              sourceRevisionId: reference.sourceRevisionId,
              sourceId: span.sourceId,
              startUtf8Byte: span.startUtf8Byte,
              endUtf8Byte: span.endUtf8Byte,
              lineStart: span.lineStart,
              lineEnd: span.lineEnd,
              quoteSha256: span.quoteSha256,
            },
          ];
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
  noteStreamEventCommitted(input: { readonly agentRegistrationId: string; readonly connectorInstallationId: string; readonly nativeSessionId: string }): void {
    const ref: DistillationSubjectRef = {
      kind: 'CONVERSATION_STREAM',
      agentRegistrationId: input.agentRegistrationId,
      connectorInstallationId: input.connectorInstallationId,
      nativeSessionId: input.nativeSessionId,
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
  enqueueFileDistillation(input: { readonly sourceRevisionId: string }): string {
    const ref: DistillationSubjectRef = {
      kind: 'FILE_DISTILLATION',
      sourceRevisionId: input.sourceRevisionId,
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
      sourceRevisionId: ref.kind === 'FILE_DISTILLATION' ? ref.sourceRevisionId : null,
      processorVersion: COGNITION_AUTOMATIC_PROCESSOR_VERSION,
      nowMs: now,
    });
  }

  /** Trigger + operation for the next automatic window, in the caller's transaction. */
  attachReadinessProvider(provider: () => CognitionReadinessSnapshot | null): void {
    this.readiness.attachProvider(provider);
  }
  attachProblemHistoryConsumer(consumer: { accept(episodeId: string): void; recover(): void }): void {
    if (this.problemHistory !== null) throw new Error('COGNITION_PROBLEM_HISTORY_ALREADY_BOUND');
    this.problemHistory = consumer;
  }
  attachModelInputSourcePolicy(policy: (sourceId: string) => boolean): void {
    if (this.dependencies.modelInputSourceAllowed !== undefined) throw new Error('COGNITION_INPUT_SOURCE_POLICY_ALREADY_BOUND');
    this.dependencies.modelInputSourceAllowed = policy;
  }
  noteReadinessChanged(): void {
    this.readiness.notify();
  }

  protected insertAutomaticOperation(
    subjectKey: string,
    priority: number,
    sourceRevisionId: string | null,
    readinessRef?: CognitionReadinessReference,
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
      requestIdFingerprint: readinessRef?.generation ?? createHash('sha256').update(subjectKey, 'utf8').digest('hex'),
      ...(readinessRef === undefined ? {} : { readinessRef }),
    });
    this.repository.insertOperation({
      operationId,
      operationKind: 'INTERPRETATION',
      triggerId,
      state: 'received',
      inputDigest: `sha256:${createHash('sha256').update(subjectKey, 'utf8').digest('hex')}`,
      permissionSnapshot: null,
      ...freezeCognitionOperationPolicy(this.dependencies.configuration, this.dependencies.policy, now, 'INTERPRETATION'),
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
    return this.repository.readLexicalProjection(revisionId);
  }

  /** The rebuild source: every current head of an ACTIVE, non-deleted cognition. */
  listCurrentRevisionRefs(): readonly { readonly revisionId: string; readonly cognitionId: string }[] {
    return this.repository.listCurrentRevisionRefs();
  }

  /**
   * The human-readable export enumeration (P2-01E): bounded keyset pages of
   * current heads with full revision fields and raw provenance refs.
   */
  enumerateExportableRevisions(input: { readonly afterRevisionId: string | null; readonly limit: number }): CognitionExportRevisionPage {
    return this.dependencies.repository.enumerateExportableRevisions(input);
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

  readCurrentWithEvidence(revisionIds: readonly string[]) {
    return this.contextReads.readCurrentWithEvidence(revisionIds);
  }

  // ---- OwnerWorkParticipant (MODEL lane) ----

  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    this.prepareDueClaims();
    return this.dependencies.repository.claimDue(nowMs, limit, this.dependencies.claimLeaseMs).map((claimed) => this.ownerClaim(claimed));
  }

  prepareLocalPass(): SettleLocalOwnerWork | undefined {
    const canSettle = () => this.dependencies.hasActiveLlmProfile?.() === false && this.dependencies.sourceEvidence.resolveExactQuoteInOwnerTurn !== undefined;
    if (!canSettle()) return undefined;
    // The profile can change while the runner waits for its mutation lease.
    return (nowMs) => (canSettle() ? this.claimAndSettleLocal(nowMs) : null);
  }

  private claimAndSettleLocal(nowMs: number): LocalOwnerWorkPass {
    this.prepareDueClaims();
    return settleLocalQuotePass(
      this.repository,
      () => {
        const [claimed] = this.repository.claimDue(nowMs, 1, this.dependencies.claimLeaseMs);
        return claimed === undefined ? null : this.ownerClaim(claimed);
      },
      (claim) => this.explicit.settleLocalQuote(claim),
      (claim, failure) => this.failClaim(claim, failure),
    );
  }

  private prepareDueClaims(): void {
    this.readiness.drain();
    this.problemHistory?.recover();
  }

  private ownerClaim(claimed: CognitionOperationClaim): OwnerWorkClaim {
    return {
      ownerId: this.participantId,
      workId: claimed.operationId,
      claimToken: claimed.claimToken,
      leaseUntilMs: claimed.leaseUntilMs,
      deadlineMs: claimed.leaseUntilMs,
    };
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return this.dependencies.repository.renewClaim(claim.workId, claim.claimToken, leaseUntilMs);
  }

  async executeClaim(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    const held = this.dependencies.repository.getOperation(claim.workId);
    if (held === null || held.claimToken !== claim.claimToken || COGNITION_TERMINAL_STATES.includes(held.state as never)) {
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
      const terminated = this.admission.terminate(row, claim.claimToken, {
        state: 'failed',
        finalResult: 'FAILED',
        detailCode: failure.errorCode,
      });
      if (!terminated) return;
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

  /** Startup and periodic recovery: expired leases become claimable again. */
  recoverExpiredClaims(nowMs: number): number {
    return this.dependencies.repository.recoverExpiredClaims(nowMs, 'COGNITION_OPERATION_LEASE_EXPIRED');
  }
}
