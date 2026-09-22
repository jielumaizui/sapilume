import { createHash } from 'node:crypto';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { SqliteCognitionEvidenceGapStore } from '../adapters/sqlite/cognition-evidence-gap-store.js';
import type { SqliteCognitionExternalEvidencePlanStore } from '../adapters/sqlite/cognition-external-evidence-plan-store.js';
import type { JudgmentStandards } from '../modules/cognition/judgment-standards.js';
import { evidenceGapSourceCutDigest } from '../modules/cognition/evidence-gap-digest.js';
import {
  CreateExternalEvidenceRequestSchema,
  ConfirmAutomaticExternalEvidenceQuerySchema,
  isExplicitExternalEvidenceRequest,
  type CreateExternalEvidenceRequest,
  type ConfirmAutomaticExternalEvidenceQuery,
} from '../modules/cognition/external-evidence-request.js';
import { validatePublicEvidenceQuestion } from '../modules/cognition/external-evidence-query-plan.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { dataUseGrantCovers, exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { P5Settings } from '../modules/user-control/p5-settings.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import type { ExternalSearchAdmissionPreview } from './external-search-admission-preview.js';

/** Exact USER request → Cognition gap/checkpoint/protected query, in one local transaction. */
export class ExternalEvidenceRequestCommand {
  constructor(
    private readonly dependencies: {
      readonly db: SqliteDatabase;
      readonly gaps: SqliteCognitionEvidenceGapStore;
      readonly plans: SqliteCognitionExternalEvidencePlanStore;
      readonly judgmentStandards: JudgmentStandards;
      readonly sourceEvidence: SourceEvidence;
      readonly dataLifecycle: DataLifecycle;
      readonly settings: P5Settings;
      readonly admission: ExternalSearchAdmissionPreview;
      readonly userId: () => string;
    },
  ) {}

  readProgress(cognitionId: string) {
    const standard = this.dependencies.judgmentStandards.read(cognitionId);
    if (!this.dependencies.settings.read().p5Enabled || standard?.projection.eligibility !== 'ELIGIBLE') return null;
    return this.dependencies.plans.readProgress(standard.revisionId, Date.now());
  }

  readCurrent(cognitionId: string, requirementOrdinal: number) {
    const standard = this.dependencies.judgmentStandards.read(cognitionId);
    if (
      !this.dependencies.settings.read().p5Enabled ||
      standard?.projection.eligibility !== 'ELIGIBLE' ||
      standard.payload.evidenceRequirements[requirementOrdinal] === undefined
    )
      return null;
    const current = this.dependencies.plans.readLatestForRequirement(standard.revisionId, requirementOrdinal);
    if (current === null) return null;
    const nowMs = Date.now();
    return {
      ...current,
      progress: this.dependencies.plans.readProgress(standard.revisionId, nowMs),
      admission: this.dependencies.admission.forPlan(current.gap, current.plan, nowMs),
    };
  }

  readCheckpoint(cognitionId: string, checkpointId: string) {
    const standard = this.dependencies.judgmentStandards.read(cognitionId);
    if (!this.dependencies.settings.read().p5Enabled || standard?.projection.eligibility !== 'ELIGIBLE') return null;
    const current = this.dependencies.plans.readForAutomaticCheckpoint(checkpointId);
    if (current?.gap.target.judgmentRevisionId !== standard.revisionId) return null;
    const nowMs = Date.now();
    return {
      ...current,
      progress: this.dependencies.plans.readProgress(standard.revisionId, nowMs),
      admission: this.dependencies.admission.forPlan(current.gap, current.plan, nowMs),
    };
  }

  confirmAutomatic(raw: ConfirmAutomaticExternalEvidenceQuery) {
    const input = ConfirmAutomaticExternalEvidenceQuerySchema.parse(raw);
    const publicQuestion = validatePublicEvidenceQuestion(input.publicQuestion);
    return this.dependencies.db.transaction(() => {
      const { db, dataLifecycle, judgmentStandards, settings, plans } = this.dependencies;
      const generations = dataLifecycle.ownerGenerations();
      const restoreEpoch = db.get<{ restore_epoch: number }>('SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1')?.restore_epoch;
      const currentSettings = settings.read();
      const standard = judgmentStandards.read(input.cognitionId);
      if (
        !currentSettings.p5Enabled ||
        currentSettings.p5Revision !== input.expectedP5Revision ||
        generations.permissionGeneration !== input.expectedDataPermissionGeneration ||
        generations.deletionGeneration !== input.expectedDeletionGeneration ||
        restoreEpoch !== input.expectedRestoreEpoch ||
        standard?.revisionId !== input.expectedRevisionId ||
        standard.projection.eligibility !== 'ELIGIBLE'
      )
        throw new Error('EXTERNAL_EVIDENCE_REQUEST_STALE');
      const target = plans.readAutomaticApprovalTarget(input.checkpointId);
      if (
        target === null ||
        target.gap.gapId !== input.gapId ||
        target.gap.generation !== input.gapGeneration ||
        target.gap.state !== 'OPEN' ||
        target.gap.target.judgmentRevisionId !== standard.revisionId ||
        target.gap.autoSearchDepth !== 0
      )
        throw new Error('EXTERNAL_EVIDENCE_REQUEST_STALE');
      const nowMs = Date.now();
      const plan = plans.ensureInitialPlan({
        gap: target.gap,
        checkpointId: input.checkpointId,
        checkpointOrdinal: target.ordinal,
        rollingSummaryDigest: target.summaryDigest,
        publicQueryApprovalCommandId: input.commandId,
        publicQuestion,
        deleteGeneration: generations.deletionGeneration,
        nowMs,
      });
      return {
        gap: target.gap,
        plan,
        progress: plans.readProgress(standard.revisionId, nowMs),
        admission: this.dependencies.admission.forPlan(target.gap, plan, nowMs),
      };
    });
  }

  create(raw: CreateExternalEvidenceRequest) {
    const input = CreateExternalEvidenceRequestSchema.parse(raw);
    if (!isExplicitExternalEvidenceRequest(input.requestText)) throw new Error('EXTERNAL_EVIDENCE_EXPLICIT_REQUEST_REQUIRED');
    const publicQuestion = validatePublicEvidenceQuestion(input.publicQuestion);
    const fingerprint = createHash('sha256').update(canonicalJsonScj1(input), 'utf8').digest('hex');
    return this.dependencies.db.transaction(() => {
      const { db, sourceEvidence, dataLifecycle, judgmentStandards, settings, gaps, plans } = this.dependencies;
      const userId = this.dependencies.userId();
      const previous = sourceEvidence.runFeedback.findCommand(userId, input.commandId);
      if (previous !== null) {
        const gap = gaps.findUserRequestBySpan(previous.record.evidenceSpanId);
        const plan = gap === null ? null : plans.readInitialForGap(gap.gapId, gap.generation);
        if (previous.typedKind !== 'EXTERNAL_SEARCH_REQUEST_V1' || previous.fingerprint !== fingerprint || gap?.target.kind !== 'USER_REQUEST' || plan === null)
          throw new Error('EXTERNAL_EVIDENCE_REQUEST_CONFLICT');
        const currentStandard = judgmentStandards.read(input.cognitionId);
        if (
          previous.record.lifecycleState !== 'ACTIVE' ||
          gap.state !== 'OPEN' ||
          currentStandard?.revisionId !== gap.target.judgmentRevisionId ||
          currentStandard.projection.eligibility !== 'ELIGIBLE' ||
          dataLifecycle.ownerGenerations().deletionGeneration !== plan.deleteGeneration
        )
          throw new Error('EXTERNAL_EVIDENCE_REQUEST_STALE');
        const nowMs = Date.now();
        return {
          gap,
          plan,
          progress: plans.readProgress(gap.target.judgmentRevisionId, nowMs),
          admission: this.dependencies.admission.forPlan(gap, plan, nowMs),
        };
      }
      const ownerGenerations = dataLifecycle.ownerGenerations();
      const restoreEpoch = db.get<{ restore_epoch: number }>('SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1')?.restore_epoch;
      const currentSettings = settings.read();
      const standard = judgmentStandards.read(input.cognitionId);
      if (
        !currentSettings.p5Enabled ||
        currentSettings.p5Revision !== input.expectedP5Revision ||
        ownerGenerations.permissionGeneration !== input.expectedDataPermissionGeneration ||
        ownerGenerations.deletionGeneration !== input.expectedDeletionGeneration ||
        restoreEpoch !== input.expectedRestoreEpoch ||
        standard?.revisionId !== input.expectedRevisionId ||
        standard.projection.eligibility !== 'ELIGIBLE'
      )
        throw new Error('EXTERNAL_EVIDENCE_REQUEST_STALE');
      const standardRequirement = standard.payload.evidenceRequirements[input.requirementOrdinal];
      if (standardRequirement === undefined) throw new Error('EXTERNAL_EVIDENCE_REQUIREMENT_UNKNOWN');
      const sourceId = sourceEvidence.runFeedback.allocateSourceId();
      const captureScope = exactDataUseScope({ source: sourceId, operation: input.commandId });
      const captureGrant = dataLifecycle.grantUse({ useKind: 'USER_COMMAND_CAPTURE', userId, scope: captureScope });
      const eligibility = dataLifecycle.checkEligibility({ useKind: 'USER_COMMAND_CAPTURE', userId, scope: captureScope });
      const grant = dataLifecycle.dataUseGrant(captureGrant.permissionId);
      if (
        grant?.state !== 'granted' ||
        grant.generation !== captureGrant.generation ||
        !dataUseGrantCovers('USER_COMMAND_CAPTURE', grant.scope, captureScope) ||
        eligibility.generation !== captureGrant.generation ||
        !eligibility.matchedGrants.some((item) => item.permissionId === captureGrant.permissionId) ||
        dataLifecycle.deletionBarrierFor('source', sourceId) !== null
      )
        throw new Error('EXTERNAL_EVIDENCE_REQUEST_CAPTURE_DENIED');
      const source = sourceEvidence.runFeedback.record({
        sourceId,
        userId,
        commandId: input.commandId,
        externalSearchRequestId: input.commandId,
        text: input.requestText,
        permissionGeneration: captureGrant.generation,
        fingerprint,
      });
      const span = sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'EXPLICIT_COMMAND', evidenceSpanIds: [source.record.evidenceSpanId] }).spans[0];
      if (span?.role !== 'USER' || !span.eligibleForCognition || span.quote !== input.requestText) throw new Error('EXTERNAL_EVIDENCE_REQUEST_SPAN_STALE');
      const nowMs = Date.now();
      const gap = gaps.ensureUserRequest({
        judgmentRevisionId: standard.revisionId,
        requirementOrdinal: input.requirementOrdinal,
        userEvidenceSpanId: source.record.evidenceSpanId,
        situationDigest: null,
        requirement: { ...standardRequirement, acceptableSourceKindIds: ['WEB'] },
        applicability: standard.payload.applicability,
        sourceCutDigest: evidenceGapSourceCutDigest([
          { sourceRevisionId: source.record.sourceRevisionId, evidenceSpanId: source.record.evidenceSpanId, sourceGeneration: 1 },
        ]),
        createdAtMs: nowMs,
      });
      const checkpointId = plans.ensureUserRequestCheckpoint(standard.revisionId, source.record.evidenceSpanId, nowMs);
      const plan = plans.ensureInitialPlan({
        gap,
        checkpointId,
        publicQuestion,
        deleteGeneration: ownerGenerations.deletionGeneration,
        nowMs,
      });
      return {
        gap,
        plan,
        progress: plans.readProgress(standard.revisionId, nowMs),
        admission: this.dependencies.admission.forPlan(gap, plan, nowMs),
      };
    });
  }
}
