import { createHash, randomUUID } from 'node:crypto';
import type { SqliteCognitionEvidenceGapStore } from '../../adapters/sqlite/cognition-evidence-gap-store.js';
import type { SqliteCognitionJudgmentReviewStore } from '../../adapters/sqlite/cognition-judgment-review-store.js';
import type { SqliteJudgmentStandardStore, StoredJudgmentStandard } from '../../adapters/sqlite/judgment-standard-store.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import { dataUseGrantCovers, exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import type { SourceEvidence } from '../source-evidence/source-evidence.js';
import type { P5Settings } from '../user-control/p5-settings.js';
import { COGNITION_EXPLICIT_COMMAND_PRIORITY, type CognitionLexicalReceiptSink } from './cognition-contract.js';
import type { CognitionRepository } from './cognition-persistence-contract.js';
import {
  type CorrectJudgmentStandardCommand,
  CorrectJudgmentStandardCommandSchema,
  type CreateJudgmentStandardCommand,
  CreateJudgmentStandardCommandSchema,
} from './judgment-standard-contract.js';
import { judgmentStandardPayloadDigest } from './judgment-standard-digest.js';
import { deriveJudgmentStandardProjectionV1 } from './judgment-standard-maturity.js';
import type { JudgmentStandardCommandResult, JudgmentStandardView } from './judgment-standard-view.js';

const JUDGMENT_STANDARD_PROCESSOR_VERSION = 'p5-judgment-standard-direct-v1';

export class JudgmentStandardConflict extends Error {
  readonly code = 'JUDGMENT_STANDARD_COMMAND_CONFLICT';
}

export class JudgmentStandardDisabled extends Error {
  readonly code = 'DISABLED_BY_USER';
}

export class JudgmentStandardStaleBaseRevision extends Error {
  readonly code = 'STALE_BASE_REVISION';
}

export class JudgmentStandardAdmissionStale extends Error {
  readonly code = 'JUDGMENT_STANDARD_ADMISSION_STALE';
}

class JudgmentStandardStateCorrupt extends Error {
  readonly code = 'JUDGMENT_STANDARD_STATE_CORRUPT';
}

/** Cognition-owned direct create/read/correct application service. */
export class JudgmentStandards {
  constructor(
    private readonly dependencies: {
      readonly repository: CognitionRepository;
      readonly store: SqliteJudgmentStandardStore;
      readonly gaps: SqliteCognitionEvidenceGapStore;
      readonly reviews: SqliteCognitionJudgmentReviewStore;
      readonly sourceEvidence: SourceEvidence;
      readonly dataLifecycle: DataLifecycle;
      readonly settings: P5Settings;
      readonly lexicalReceipts: CognitionLexicalReceiptSink;
      readonly userId: () => string;
    },
  ) {}

  create(raw: CreateJudgmentStandardCommand): JudgmentStandardCommandResult {
    const command = CreateJudgmentStandardCommandSchema.parse(raw);
    const fingerprint = this.fingerprint({ kind: 'CREATE', ...command });
    return this.commit(command, fingerprint, (source, operation, nowMs) => {
      const cognitionId = randomUUID();
      const revisionId = randomUUID();
      this.dependencies.repository.insertCognitionWithFirstRevision({
        cognitionId,
        revisionId,
        statement: command.normativeText,
        type: 'UserDecision',
        applicability: command.payload.applicability,
        allowedInfluence: ['RETRIEVAL', 'REASONING', 'PLANNING'],
        temporalValidity: command.temporalValidity,
        uncertainty: 0,
        assertion: 'USER_CONFIRMED',
        createdByOperationId: operation.operationId,
        basisSpanRefs: [{ sourceId: source.sourceId, sourceRevisionId: source.sourceRevisionId, evidenceSpanId: source.evidenceSpanId, ordinal: 0 }],
        createdAtMs: nowMs,
      });
      this.dependencies.store.insertPayload({
        revisionId,
        commandId: command.commandId,
        payload: command.payload,
        sourceRevisionId: source.sourceRevisionId,
        evidenceSpanId: source.evidenceSpanId,
        materialApplicabilityCovered: command.materialApplicabilityCovered,
        createdAtMs: nowMs,
      });
      this.materializeRequirementGaps(revisionId, command.payload, [source.evidenceSpanId], nowMs);
      this.dependencies.repository.insertAdmissionDecision({
        admissionDecisionId: randomUUID(),
        operationId: operation.operationId,
        proposalId: null,
        decision: 'ACCEPT',
        reasonCode: 'DIRECT_USER_NORM',
        explanation: null,
        resultCognitionId: cognitionId,
        resultRevisionId: revisionId,
        createdAtMs: nowMs,
      });
      this.dependencies.lexicalReceipts.recordProjectionWork({
        revisionId,
        cognitionId,
        supersedesRevisionId: null,
        createdAtMs: nowMs,
      });
      this.dependencies.store.completeOperation(operation.operationId, revisionId, nowMs);
    });
  }

  correct(raw: CorrectJudgmentStandardCommand): JudgmentStandardCommandResult {
    const command = CorrectJudgmentStandardCommandSchema.parse(raw);
    const fingerprint = this.fingerprint({ kind: 'CORRECT', ...command });
    return this.commit(command, fingerprint, (source, operation, nowMs) => {
      const current = this.dependencies.store.findCurrent(command.cognitionId);
      if (current?.revisionId !== command.expectedRevisionId) throw new JudgmentStandardStaleBaseRevision();
      const revisionId = randomUUID();
      this.dependencies.repository.insertRevisionSuccessor({
        revisionId,
        cognitionId: current.cognitionId,
        revisionNo: current.revisionNo + 1,
        statement: command.normativeText,
        type: 'UserDecision',
        applicability: command.payload.applicability,
        allowedInfluence: ['RETRIEVAL', 'REASONING', 'PLANNING'],
        temporalValidity: command.temporalValidity,
        uncertainty: 0,
        assertion: 'USER_CONFIRMED',
        createdByOperationId: operation.operationId,
        parentRevisionId: current.revisionId,
        parentRelation: 'REVISES',
        revisionLifecycle: 'ACTIVE',
        basisSpanRefs: [{ sourceRevisionId: source.sourceRevisionId, evidenceSpanId: source.evidenceSpanId, ordinal: 0 }],
        createdAtMs: nowMs,
      });
      this.dependencies.store.insertPayload({
        revisionId,
        commandId: command.commandId,
        payload: command.payload,
        sourceRevisionId: source.sourceRevisionId,
        evidenceSpanId: source.evidenceSpanId,
        materialApplicabilityCovered: command.materialApplicabilityCovered,
        createdAtMs: nowMs,
      });
      this.materializeRequirementGaps(revisionId, command.payload, [source.evidenceSpanId], nowMs);
      const admissionDecisionId = randomUUID();
      this.dependencies.repository.insertAdmissionDecision({
        admissionDecisionId,
        operationId: operation.operationId,
        proposalId: null,
        decision: 'ACCEPT',
        reasonCode: 'DIRECT_USER_NORM',
        explanation: null,
        resultCognitionId: current.cognitionId,
        resultRevisionId: revisionId,
        createdAtMs: nowMs,
      });
      if (!this.dependencies.repository.compareAndSwapHead(current.cognitionId, current.revisionId, revisionId)) {
        throw new JudgmentStandardStaleBaseRevision();
      }
      this.dependencies.reviews.invalidateForRevision(current.revisionId, nowMs);
      this.dependencies.repository.insertSemanticRelation({
        relationId: randomUUID(),
        fromRevisionId: revisionId,
        toRevisionId: current.revisionId,
        relation: command.relation,
        explanation: null,
        admissionDecisionId,
        createdByOperationId: operation.operationId,
        createdAtMs: nowMs,
      });
      this.dependencies.lexicalReceipts.recordProjectionWork({
        revisionId,
        cognitionId: current.cognitionId,
        supersedesRevisionId: current.revisionId,
        createdAtMs: nowMs,
      });
      this.dependencies.store.completeOperation(operation.operationId, revisionId, nowMs);
    });
  }

  read(cognitionId: string): JudgmentStandardView | null {
    const stored = this.dependencies.store.findCurrent(cognitionId);
    return stored === null ? null : this.view(stored);
  }

  isFeedbackTargetReadable(revisionId: string): boolean {
    return this.readableFeedbackTarget(revisionId) !== null;
  }

  feedbackTarget(revisionId: string): JudgmentStandardView | null {
    const stored = this.readableFeedbackTarget(revisionId);
    return stored === null ? null : this.view(stored, true);
  }

  private readableFeedbackTarget(revisionId: string): StoredJudgmentStandard | null {
    const stored = this.dependencies.store.findRevision(revisionId);
    return stored === null || !this.basisReadable(stored) ? null : stored;
  }

  activeReviewTarget(revisionId: string): JudgmentStandardView | null {
    const stored = this.dependencies.store.findRevision(revisionId);
    return stored === null || !stored.isCurrentRevision || !this.basisReadable(stored) ? null : this.view(stored, true);
  }

  quotedFeedbackTargets(text: string): readonly JudgmentStandardView[] {
    return this.dependencies.store
      .findQuotedRevisions(text)
      .filter((stored) => this.basisReadable(stored))
      .map((stored) => this.view(stored, true));
  }

  isStructuredRevision(revisionId: string): boolean {
    return this.dependencies.store.isStructuredRevision(revisionId);
  }

  currentEvidenceRelations(revisionId: string) {
    return this.dependencies.store.currentEvidenceRelations(revisionId);
  }

  currentCounterexamples(revisionId: string) {
    return this.dependencies.store.counterexampleSignals(revisionId).flatMap(({ signalId, evidenceSpanId, totalCount }) => {
      const span = this.dependencies.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [evidenceSpanId] }).spans[0];
      return span?.role === 'USER' && span.eligibleForCognition && span.eligibleForContext
        ? [{ signalId, evidenceSpanId, sourceId: span.sourceId, sourceRevisionId: span.sourceRevisionId, totalCount }]
        : [];
    });
  }

  readOperationResult(operationId: string): JudgmentStandardView | null {
    const stored = this.dependencies.store.findByOperationId(operationId);
    return stored === null ? null : this.view(stored);
  }

  restoreEpoch(): number {
    return this.dependencies.store.restoreEpoch();
  }

  private commit(
    command: CreateJudgmentStandardCommand | CorrectJudgmentStandardCommand,
    fingerprint: string,
    write: (
      source: { readonly sourceId: string; readonly sourceRevisionId: string; readonly evidenceSpanId: string },
      operation: { readonly operationId: string },
      nowMs: number,
    ) => void,
  ): JudgmentStandardCommandResult {
    const existing = this.dependencies.store.findByCommandId(command.commandId);
    if (existing !== null) return this.replay(existing, fingerprint);

    const userId = this.dependencies.userId();
    const sourceCommand = this.dependencies.sourceEvidence.runFeedback.findCommand(userId, command.commandId);
    if (sourceCommand !== null && sourceCommand.typedKind !== 'JUDGMENT_STANDARD_COMMAND_V1') throw new JudgmentStandardConflict();
    const sourceId = sourceCommand?.record.sourceId ?? this.dependencies.sourceEvidence.runFeedback.allocateSourceId();
    const scope = exactDataUseScope({ source: sourceId, operation: command.commandId });

    return this.dependencies.repository.transact(() => {
      const raced = this.dependencies.store.findByCommandId(command.commandId);
      if (raced !== null) return this.replay(raced, fingerprint);
      if (sourceCommand !== null) throw new JudgmentStandardStateCorrupt();
      const grant = this.dependencies.dataLifecycle.grantUse({ useKind: 'USER_COMMAND_CAPTURE', userId, scope });
      this.requireAdmission(command, grant.permissionId, grant.generation, userId, scope, sourceId);
      const source = this.dependencies.sourceEvidence.runFeedback.record({
        sourceId,
        userId,
        commandId: command.commandId,
        judgmentStandardCommandId: command.commandId,
        text: command.normativeText,
        permissionGeneration: grant.generation,
        fingerprint,
      });
      const evidence = this.dependencies.sourceEvidence.read({
        mode: 'EXACT_SPANS',
        purpose: 'EXPLICIT_COMMAND',
        evidenceSpanIds: [source.record.evidenceSpanId],
      }).spans[0];
      if (
        evidence?.role !== 'USER' ||
        !evidence.eligibleForCognition ||
        evidence.sourceRevisionId !== source.record.sourceRevisionId ||
        evidence.quote !== command.normativeText
      ) {
        throw new JudgmentStandardAdmissionStale();
      }
      const nowMs = Date.now();
      const triggerId = randomUUID();
      const operationId = randomUUID();
      this.dependencies.repository.insertTrigger({
        triggerId,
        kind: 'EXPLICIT_COMMAND',
        sourceRevisionId: source.record.sourceRevisionId,
        observedDeletionGeneration: 0,
        processorVersion: JUDGMENT_STANDARD_PROCESSOR_VERSION,
        priority: COGNITION_EXPLICIT_COMMAND_PRIORITY,
        createdAtMs: nowMs,
        requestIdFingerprint: fingerprint,
      });
      this.dependencies.repository.insertOperation({
        operationId,
        operationKind: 'INTERPRETATION',
        triggerId,
        state: 'applying',
        inputDigest: `sha256:${fingerprint}`,
        permissionSnapshot: null,
        interpretationRounds: 0,
        retryCount: 0,
        nextRunAtMs: null,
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
      write(source.record, { operationId }, nowMs);
      const committed = this.dependencies.store.findByCommandId(command.commandId);
      if (committed === null) throw new JudgmentStandardStateCorrupt();
      return { created: true, standard: this.view(committed) };
    });
  }

  private requireAdmission(
    command: CreateJudgmentStandardCommand | CorrectJudgmentStandardCommand,
    permissionId: string,
    permissionGeneration: number,
    userId: string,
    scope: ReturnType<typeof exactDataUseScope>,
    sourceId: string,
  ): void {
    const settings = this.dependencies.settings.read();
    if (!settings.p5Enabled || !settings.judgmentStandardFormationEnabled) throw new JudgmentStandardDisabled();
    if (
      settings.p5Revision !== command.expectedP5Revision ||
      settings.judgmentStandardFormationRevision !== command.expectedJudgmentStandardFormationRevision ||
      this.dependencies.store.restoreEpoch() !== command.expectedRestoreEpoch
    ) {
      throw new JudgmentStandardAdmissionStale();
    }
    const currentGrant = this.dependencies.dataLifecycle.dataUseGrant(permissionId);
    const eligibility = this.dependencies.dataLifecycle.checkEligibility({ useKind: 'USER_COMMAND_CAPTURE', userId, scope });
    if (
      currentGrant?.state !== 'granted' ||
      currentGrant.generation !== permissionGeneration ||
      currentGrant.userId !== userId ||
      !dataUseGrantCovers('USER_COMMAND_CAPTURE', currentGrant.scope, scope) ||
      eligibility.generation !== permissionGeneration ||
      !eligibility.matchedGrants.some((candidate) => candidate.permissionId === permissionId) ||
      this.dependencies.dataLifecycle.deletionBarrierFor('source', sourceId) !== null
    ) {
      throw new JudgmentStandardAdmissionStale();
    }
  }

  private replay(stored: StoredJudgmentStandard, fingerprint: string): JudgmentStandardCommandResult {
    if (stored.commandFingerprint !== fingerprint) throw new JudgmentStandardConflict();
    return { created: false, standard: this.view(stored) };
  }

  private view(stored: StoredJudgmentStandard, exactUserNormBasisReadable = this.basisReadable(stored)): JudgmentStandardView {
    return {
      semanticForm: 'JUDGMENT_STANDARD_V1',
      cognitionId: stored.cognitionId,
      revisionId: stored.revisionId,
      revisionNo: stored.revisionNo,
      normativeText: stored.normativeText,
      payload: stored.payload,
      payloadDigest: stored.payloadDigest,
      temporalValidity: stored.temporalValidity,
      sourceRevisionId: stored.sourceRevisionId,
      evidenceSpanId: stored.evidenceSpanId,
      materialApplicabilityCovered: stored.materialApplicabilityCovered,
      projection: deriveJudgmentStandardProjectionV1({
        currentRevision: stored.isCurrentRevision,
        exactUserNormBasisReadable,
        materialApplicabilityCovered: stored.materialApplicabilityCovered,
        normativeText: stored.normativeText,
        payload: stored.payload,
        materialChallengePresent: this.materialChallengePresent(stored.revisionId),
        temporalReviewDue: this.temporalReviewDue(stored.temporalValidity, Date.now()),
      }),
      gaps: this.dependencies.gaps.listForJudgmentRevision(stored.revisionId),
      createdAtMs: stored.createdAtMs,
    };
  }

  private materialChallengePresent(revisionId: string): boolean {
    if (this.dependencies.store.hasActiveChallenge(revisionId)) return true;
    return this.currentCounterexamples(revisionId).length > 0;
  }

  reviewBasisRefs(revisionId: string): readonly string[] {
    const standard = this.activeReviewTarget(revisionId);
    return standard === null
      ? []
      : [...new Set([standard.evidenceSpanId, ...this.dependencies.repository.listRevisionBasisRefs(revisionId).map((ref) => ref.evidenceSpanId)])];
  }

  private basisReadable(stored: StoredJudgmentStandard): boolean {
    const evidence = this.dependencies.sourceEvidence.read({
      mode: 'EXACT_SPANS',
      purpose: 'USER_INSPECTION',
      evidenceSpanIds: [stored.evidenceSpanId],
    }).spans[0];
    return (
      evidence?.role === 'USER' &&
      evidence.eligibleForCognition &&
      evidence.sourceRevisionId === stored.sourceRevisionId &&
      evidence.quote === stored.normativeText
    );
  }

  private materializeRequirementGaps(
    revisionId: string,
    payload: CreateJudgmentStandardCommand['payload'],
    evidenceSpanIds: readonly string[],
    createdAtMs: number,
  ): void {
    const provenance = this.dependencies.sourceEvidence.evidenceProvenance(evidenceSpanIds);
    payload.evidenceRequirements.forEach((requirement, requirementOrdinal) => {
      this.dependencies.gaps.ensureStandardRequirement({
        judgmentRevisionId: revisionId,
        requirementOrdinal,
        requirement,
        applicability: payload.applicability,
        sourceCutDigest: provenance.sourceCutDigest,
        causalRootRef: `judgment:${revisionId}`,
        createdAtMs,
      });
    });
  }

  private temporalReviewDue(temporalValidity: CreateJudgmentStandardCommand['temporalValidity'], nowMs: number): boolean {
    return temporalValidity.kind === 'EXPIRES_AT'
      ? temporalValidity.expiresAtMs <= nowMs
      : temporalValidity.kind === 'EFFECTIVE_DURING'
        ? temporalValidity.expiresAtMs <= nowMs
        : false;
  }

  private fingerprint(input: Record<string, unknown>): string {
    const { payload, ...fields } = input;
    return createHash('sha256')
      .update(canonicalJsonScj1({ ...fields, payloadDigest: judgmentStandardPayloadDigest(payload) }), 'utf8')
      .digest('hex');
  }
}
