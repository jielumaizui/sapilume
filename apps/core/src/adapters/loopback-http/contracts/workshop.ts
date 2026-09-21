import { z } from 'zod';
import { COGNITION_CONSOLIDATION_MAX_DENIED_AGENTS } from '../../../modules/cognition/cognition-consolidation-contract.js';
import { COGNITION_ORGANIZATION_CURSOR_MAX_CHARS, COGNITION_ORGANIZATION_PAGE_MAX } from '../../../modules/cognition/cognition-organization-contract.js';
import {
  COGNITION_COMMAND_IDEMPOTENCY_KEY_MAX_CHARS,
  COGNITION_COMMAND_TARGET_REFS_MAX,
  COGNITION_COMMAND_TEXT_MAX_CHARS,
  CognitionCommandKindSchema,
  refineCognitionCommandIntent,
} from '@sapilume/contracts/cognition-command-contract';
export { COGNITION_COMMAND_TARGET_REFS_MAX } from '@sapilume/contracts/cognition-command-contract';
import {
  CognitionOperationStateSchema,
  CognitionOperationKindSchema,
  CognitionModelPurposeSchema,
  COGNITION_INTERPRETATION_MODEL_PURPOSE,
  JUDGMENT_STANDARD_EXTRACTION_MODEL_PURPOSE,
  CognitionTriggerKindSchema,
  ExplicitCommandResultSchema,
} from '../../../modules/cognition/cognition-contract.js';
import {
  AllowedInfluenceSchema,
  CognitionAdmissionReasonCodeSchema,
  CognitionRelationTypeSchema,
  ProposedCognitionTypeSchema,
  TemporalValiditySchema,
} from '../../../modules/cognition/cognition-domain-contract.js';
import {
  COGNITION_WORKSHOP_CURSOR_MAX_CHARS,
  COGNITION_WORKSHOP_ID_MAX_CHARS,
  COGNITION_WORKSHOP_OPERATION_REASON_CODES,
  COGNITION_WORKSHOP_PAGE_MAX,
} from '../../../modules/cognition/cognition-workshop-contract.js';
import { ReadModelMetaSchema } from './read-model.js';
import { COGNITION_QUALITY_FINDING_KINDS, COGNITION_QUALITY_OBJECT_KINDS } from '../../../modules/cognition/cognition-quality-contract.js';
import { JudgmentStandardProjectionV1Schema, JudgmentStandardViewSchema } from './judgment.js';
import { JudgmentStandardPayloadV1Schema } from '../../../modules/cognition/judgment-standard-contract.js';

export const WorkshopRowSchema = z
  .object({
    operationId: z.string().min(1),
    state: CognitionOperationStateSchema,
    finalResult: ExplicitCommandResultSchema.nullable(),
    detailCode: z.enum(COGNITION_WORKSHOP_OPERATION_REASON_CODES).nullable(),
    resultRevisionId: z.string().min(1).nullable(),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export const WorkshopResponseSchema = z
  .object({
    rows: z.array(WorkshopRowSchema).max(100),
    totalCount: z.number().int().nonnegative(),
    nextCursor: z.string().min(1).max(COGNITION_WORKSHOP_CURSOR_MAX_CHARS).nullable(),
    readModel: ReadModelMetaSchema,
  })
  .strict();
export type WorkshopResponse = z.infer<typeof WorkshopResponseSchema>;
export const WorkshopQualityFindingResponseSchema = z
  .object({
    rows: z
      .array(
        z
          .object({
            findingKey: z.string().length(64),
            findingVersion: z.number().int().min(1),
            findingKind: z.enum(COGNITION_QUALITY_FINDING_KINDS),
            objectKind: z.enum(COGNITION_QUALITY_OBJECT_KINDS),
            objectId: z.string().min(1),
            cognitionIds: z.array(z.string().min(1)).max(8),
            detail: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
            status: z.enum(['OPEN', 'RESOLVED']),
            activeFromMs: z.number().int().nonnegative(),
            evaluatedAtMs: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(100),
    nextCursor: z.string().min(1).nullable(),
    readModel: ReadModelMetaSchema,
  })
  .strict();
export type WorkshopQualityFindingResponse = z.infer<typeof WorkshopQualityFindingResponseSchema>;
const WorkshopIdSchema = z.string().min(1).max(COGNITION_WORKSHOP_ID_MAX_CHARS);
const UTF8_ENCODER = new TextEncoder();
const utf8Bytes = (value: string): number => UTF8_ENCODER.encode(value).byteLength;
const boundedWorkshopTextSchema = (maxBytes: number) =>
  z
    .object({
      value: z
        .string()
        .refine((value) => utf8Bytes(value) <= maxBytes)
        .nullable(),
      truncated: z.boolean(),
    })
    .strict()
    .superRefine((text, context) => {
      if (text.value === null && text.truncated) {
        context.addIssue({
          code: 'custom',
          path: ['truncated'],
          message: 'null Workshop text cannot be truncated',
        });
      }
    });
const WorkshopText512Schema = boundedWorkshopTextSchema(512);
const WorkshopText1024Schema = boundedWorkshopTextSchema(1_024);
const WorkshopText4096Schema = boundedWorkshopTextSchema(4_096);
const WorkshopArtifactSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('EPISODE'),
      episodeId: WorkshopIdSchema,
      episodeSeq: z.number().int().min(1),
      status: z.enum(['OPEN', 'CLOSED']),
      startSeq: z.number().int().nonnegative(),
      endSeq: z.number().int().nonnegative(),
      boundaryReasonCode: z.string().min(1).max(256),
      openClaimSpanIds: z.array(WorkshopIdSchema).max(16),
      processorVersion: WorkshopIdSchema,
      createdAtMs: z.number().int().nonnegative(),
      updatedAtMs: z.number().int().nonnegative(),
      closedAtMs: z.number().int().nonnegative().nullable(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('COVERAGE_WINDOW'),
      segmentId: WorkshopIdSchema,
      episodeId: WorkshopIdSchema.nullable(),
      contractVersion: z.enum(['F1_LEGACY', 'P2_EXPLICIT_V1', 'P2_FILE_V1', 'P2_EPISODE_V1']),
      channel: z.enum(['EXPLICIT', 'AUTOMATIC']),
      windowKind: z.enum(['COVERED', 'HOLE', 'OPEN_TAIL']),
      startSeq: z.number().int().nonnegative(),
      endSeq: z.number().int().nonnegative(),
      scanThroughSeq: z.number().int().nonnegative(),
      partialThroughOrdinal: z.number().int().nonnegative(),
      status: z.enum(['COVERED', 'WAITING_FOR_CONTEXT', 'FAILED']),
      resultKind: z.string().min(1).max(128).nullable(),
      resultReasonCode: z.string().min(1).max(256).nullable(),
      boundaryDecision: z.enum(['CLOSE', 'KEEP_OPEN', 'WAIT_FOR_CONTEXT']).nullable(),
      boundaryReasonCode: z.string().min(1).max(256).nullable(),
      openClaimSpanIds: z.array(WorkshopIdSchema).max(16),
      revisitTrigger: z.string().min(1).max(128).nullable(),
      gapCode: z.string().min(1).max(256).nullable(),
      createdAtMs: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('MODEL_CALL'),
      modelCallId: WorkshopIdSchema,
      callKind: z.enum(['INTERPRETATION', 'CONSOLIDATION']),
      modelPurpose: CognitionModelPurposeSchema,
      consolidationJudgment: z
        .object({
          decision: z.enum(['NO_CHANGE', 'PROPOSE']),
          reasonCode: z.string().min(1).max(256),
        })
        .strict()
        .nullable(),
      modelProfileFingerprint: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .nullable(),
      attempt: z.number().int().nonnegative(),
      roundNo: z.number().int().min(1),
      usageCompleteness: z.enum(['COMPLETE', 'PARTIAL', 'UNAVAILABLE']),
      durationMs: z.number().int().nonnegative(),
      outcome: z.enum(['SUCCEEDED', 'TRANSIENT_FAILURE', 'PERMANENT_FAILURE', 'ABORTED']),
      inputTokenCount: z.number().int().nonnegative().nullable(),
      outputTokenCount: z.number().int().nonnegative().nullable(),
      costMicrounits: z.number().int().nonnegative().nullable(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('CONSOLIDATION_CUT'),
      cutId: WorkshopIdSchema,
      episodeId: WorkshopIdSchema,
      cutSeq: z.number().int().min(1),
      inputRevisionIds: z.array(WorkshopIdSchema).min(2).max(8),
      evidenceSpanIds: z.array(WorkshopIdSchema).min(1).max(16),
      allowedInfluence: z.array(AllowedInfluenceSchema).min(1).max(5),
      deniedAgentIds: z.array(WorkshopIdSchema).max(COGNITION_CONSOLIDATION_MAX_DENIED_AGENTS),
      createdAtMs: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('INTERPRETATION'),
      interpretationId: WorkshopIdSchema,
      proposedType: ProposedCognitionTypeSchema,
      applicabilitySummary: WorkshopText512Schema,
      allowedInfluence: z.array(AllowedInfluenceSchema).min(1).max(5),
      temporalValidity: TemporalValiditySchema,
      assertionStatus: z.enum(['AUTO_DERIVED', 'SOURCE_ASSERTED_UNVERIFIED']),
      confidence: z.number().min(0).max(1),
      rationaleSummary: WorkshopText512Schema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('PROPOSAL'),
      proposalId: WorkshopIdSchema,
      statement: WorkshopText4096Schema,
      type: ProposedCognitionTypeSchema,
      applicabilitySummary: WorkshopText512Schema,
      allowedInfluence: z.array(AllowedInfluenceSchema).min(1).max(5),
      temporalValidity: TemporalValiditySchema,
      uncertainty: z.number().min(0).max(1),
      evidenceSpans: z
        .array(
          z
            .object({
              evidenceSpanId: WorkshopIdSchema,
              sourceId: WorkshopIdSchema.nullable(),
            })
            .strict(),
        )
        .max(16),
      disposition: z.enum(['COMMITTED', 'NO_CHANGE_IDEMPOTENT', 'DEFERRED']),
      judgmentStandard: z
        .object({
          payload: JudgmentStandardPayloadV1Schema,
          authorEvidenceSpanId: WorkshopIdSchema.nullable(),
          applicabilityEvidenceSpanIds: z.array(WorkshopIdSchema).max(16),
          decisionEpisodeCount: z.number().int().nonnegative(),
          provenanceGroupCount: z.number().int().nonnegative(),
          groupProjectionGeneration: z.number().int().min(1),
          sourceCutDigest: z
            .string()
            .regex(/^[0-9a-f]{64}$/)
            .nullable(),
          admissionReasonCode: CognitionAdmissionReasonCodeSchema,
          evidenceEligible: z.boolean(),
        })
        .strict()
        .nullable(),
      projection: JudgmentStandardProjectionV1Schema.nullable(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('RELATION_CANDIDATE'),
      candidateId: WorkshopIdSchema,
      fromCognitionId: WorkshopIdSchema.nullable(),
      fromRevisionId: WorkshopIdSchema.nullable(),
      toCognitionId: WorkshopIdSchema,
      toRevisionId: WorkshopIdSchema,
      relationType: CognitionRelationTypeSchema,
      confidence: z.number().min(0).max(1),
      explanation: WorkshopText1024Schema,
      state: z.enum(['PROPOSED', 'ACCEPTED', 'REJECTED', 'HISTORICAL']),
    })
    .strict(),
  z
    .object({
      kind: z.literal('ADMISSION'),
      admissionId: WorkshopIdSchema,
      decision: z.enum(['ACCEPT', 'REJECT', 'DUPLICATE', 'MERGE', 'DEFERRED']),
      reasonCode: CognitionAdmissionReasonCodeSchema,
      explanation: WorkshopText1024Schema,
      resultCognitionId: WorkshopIdSchema.nullable(),
      resultRevisionId: WorkshopIdSchema.nullable(),
      createdAtMs: z.number().int().nonnegative(),
    })
    .strict(),
]);

export const WorkshopDetailResponseSchema = z
  .object({
    operationId: WorkshopIdSchema,
    trigger: z
      .object({
        triggerId: WorkshopIdSchema,
        triggerKind: CognitionTriggerKindSchema,
        sourceId: WorkshopIdSchema.nullable(),
        sourceRevisionId: WorkshopIdSchema.nullable(),
        createdAtMs: z.number().int().nonnegative(),
        requestIdFingerprint: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .nullable(),
      })
      .strict(),
    operation: z
      .object({
        kind: CognitionOperationKindSchema,
        state: CognitionOperationStateSchema,
        attempt: z.number().int().min(1),
        interpretationRounds: z.number().int().nonnegative(),
        effectiveMaxRounds: z.number().int().min(1).max(3).nullable(),
        unknownAttemptCount: z.number().int().nonnegative(),
        guidanceAssetId: z.string().nullable(),
        policyEvaluationId: z.string().nullable(),
        createdAtMs: z.number().int().nonnegative(),
        startedAtMs: z.number().int().nonnegative().nullable(),
        finishedAtMs: z.number().int().nonnegative().nullable(),
        deadlineMs: z.number().int().nonnegative().nullable(),
        terminalReasonCode: z.enum(COGNITION_WORKSHOP_OPERATION_REASON_CODES).nullable(),
      })
      .strict(),
    failure: z
      .object({
        stage: z.literal('OPERATION'),
        errorCode: z.enum(COGNITION_WORKSHOP_OPERATION_REASON_CODES),
        retryable: z.boolean(),
        attempt: z.number().int().min(1),
        safeMessage: WorkshopText1024Schema,
        userAction: WorkshopText1024Schema,
      })
      .strict()
      .nullable(),
    artifacts: z.array(WorkshopArtifactSchema).max(COGNITION_WORKSHOP_PAGE_MAX),
    nextCursor: z.string().min(1).max(COGNITION_WORKSHOP_CURSOR_MAX_CHARS).nullable(),
    judgmentStandard: JudgmentStandardViewSchema.nullable(),
  })
  .strict();
export type WorkshopDetailResponse = z.infer<typeof WorkshopDetailResponseSchema>;

const CognitionOrganizationNameSchema = z.string().min(1).max(512);
export const CognitionTopicSchema = z
  .object({
    topicId: WorkshopIdSchema,
    displayName: CognitionOrganizationNameSchema,
    state: z.enum(['SUGGESTED', 'CONFIRMED', 'CORRECTED']),
    suggestedByOperationId: WorkshopIdSchema.nullable(),
    authorizedByUserId: WorkshopIdSchema.nullable(),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export const CognitionCollectionSchema = z
  .object({
    collectionId: WorkshopIdSchema,
    displayName: CognitionOrganizationNameSchema,
    authorizedByUserId: WorkshopIdSchema,
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export const CognitionOrganizationResponseSchema = z
  .object({
    cognitionId: WorkshopIdSchema,
    topics: z.array(CognitionTopicSchema).max(COGNITION_ORGANIZATION_PAGE_MAX),
    collections: z.array(CognitionCollectionSchema).max(COGNITION_ORGANIZATION_PAGE_MAX),
    deliveryExceptions: z
      .array(
        z
          .object({
            agentRegistrationId: WorkshopIdSchema,
            decision: z.enum(['ALLOW', 'DENY']),
          })
          .strict(),
      )
      .max(COGNITION_ORGANIZATION_PAGE_MAX),
    nextCursor: z.string().min(1).max(COGNITION_ORGANIZATION_CURSOR_MAX_CHARS).nullable(),
  })
  .strict();
export type CognitionOrganizationResponse = z.infer<typeof CognitionOrganizationResponseSchema>;
export const CognitionOrganizationCatalogResponseSchema = z
  .object({
    topics: z.array(CognitionTopicSchema).max(COGNITION_ORGANIZATION_PAGE_MAX),
    collections: z.array(CognitionCollectionSchema).max(COGNITION_ORGANIZATION_PAGE_MAX),
    nextCursor: z.string().min(1).max(COGNITION_ORGANIZATION_CURSOR_MAX_CHARS).nullable(),
  })
  .strict();
export const CognitionOrganizationNameRequestSchema = z
  .object({
    displayName: CognitionOrganizationNameSchema,
  })
  .strict();
export const CognitionOrganizationCreateRequestSchema = CognitionOrganizationNameRequestSchema.extend({
  idempotencyKey: z.string().min(1).max(512),
}).strict();
export const CognitionOrganizationMutationResponseSchema = z.object({ applied: z.literal(true) }).strict();
export const CognitionDeliveryExceptionRequestSchema = z
  .object({
    decision: z.enum(['INHERIT', 'ALLOW', 'DENY']),
  })
  .strict();

export const BrowserCognitionCommandRequestSchema = z
  .object({
    operation: CognitionCommandKindSchema,
    commandText: z.string().min(1).max(COGNITION_COMMAND_TEXT_MAX_CHARS),
    evidenceRefs: z.array(z.string().min(1)).min(1).max(COGNITION_COMMAND_TARGET_REFS_MAX).nullable().default(null),
    exactQuote: z.string().min(1).max(COGNITION_COMMAND_TEXT_MAX_CHARS).nullable().default(null),
    cognitionId: z.string().min(1).nullable().default(null),
    expectedRevisionId: z.string().min(1).nullable().default(null),
    useForEvolution: z.boolean().default(false),
    modelPurpose: CognitionModelPurposeSchema.default(COGNITION_INTERPRETATION_MODEL_PURPOSE),
    idempotencyKey: z.string().min(1).max(COGNITION_COMMAND_IDEMPOTENCY_KEY_MAX_CHARS),
  })
  .strict()
  .superRefine((command, context) => {
    refineCognitionCommandIntent(command, context);
    if (command.useForEvolution && command.operation !== 'CORRECT') {
      context.addIssue({ code: 'custom', path: ['useForEvolution'], message: 'only a correction can be used for this improvement' });
    }
    if (command.cognitionId === null && command.expectedRevisionId !== null) {
      context.addIssue({
        code: 'custom',
        path: ['expectedRevisionId'],
        message: 'an expected revision requires a cognition id',
      });
    }
    if (command.modelPurpose === JUDGMENT_STANDARD_EXTRACTION_MODEL_PURPOSE && (command.operation !== 'DISTILL' || command.evidenceRefs === null)) {
      context.addIssue({
        code: 'custom',
        path: ['modelPurpose'],
        message: 'judgment-standard extraction requires DISTILL with exact evidence refs',
      });
    }
    if (command.modelPurpose === 'COGNITION_CONSOLIDATION') {
      context.addIssue({ code: 'custom', path: ['modelPurpose'], message: 'browser commands cannot request consolidation' });
    }
  });

export const BrowserCognitionCommandResponseSchema = z
  .object({
    outcome: z.enum(['FINAL', 'PROCESSING']),
    operationId: z.string().min(1),
    commandId: z.string().min(1),
    finalResult: ExplicitCommandResultSchema.nullable(),
    cognitionId: z.string().min(1).nullable(),
    detailCode: z.string().min(1).nullable(),
    userAction: z
      .object({ zh: z.string().min(1), en: z.string().min(1) })
      .strict()
      .nullable(),
  })
  .strict();
export type BrowserCognitionCommandResponse = z.infer<typeof BrowserCognitionCommandResponseSchema>;
