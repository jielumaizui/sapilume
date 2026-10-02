export { ReviewQuestionResultSchema } from '../../../modules/cognition/review-question-contract.js';
import { ReviewTargetSchema, QuestionIntentSchema, ReviewQuestionSchema } from '../../../modules/cognition/review-question-contract.js';
import { z } from 'zod';
import {
  CorrectJudgmentStandardCommandSchema,
  CreateJudgmentStandardCommandSchema,
  JUDGMENT_STANDARD_SEMANTIC_FORM,
  JudgmentStandardPayloadV1Schema,
} from '../../../modules/cognition/judgment-standard-contract.js';
import { TemporalValiditySchema } from '../../../modules/cognition/cognition-domain-contract.js';
import { EvidenceGapRecordSchema } from '../../../modules/cognition/evidence-gap-contract.js';
import { CreateExternalEvidenceRequestSchema, ConfirmAutomaticExternalEvidenceQuerySchema } from '../../../modules/cognition/external-evidence-request.js';
import { ExternalEvidenceQueryPlanSchema } from '../../../modules/cognition/external-evidence-query-plan.js';
import { ExternalEvidenceAdmissionEstimateSchema } from '../../../modules/cognition/external-evidence-admission.js';
import {
  ExternalEvidenceSearchOperationSchema,
  ExternalEvidenceSearchResultSchema,
  StartExternalEvidenceSearchSchema,
} from '../../../modules/source-evidence/external-evidence-search.js';
import { JudgmentEvidenceProgressSchema } from '../../../modules/cognition/judgment-evidence-progress.js';
import { P5ReviewKindSchema } from '../../../modules/user-control/p5-settings.js';
import {
  ApproveDecisionSupportEnvelopeSchema,
  DecisionSupportAutomationEnvelopeSchema,
  DecisionSupportEnvelopeScopeSchema,
} from '../../../modules/user-control/decision-support-envelope-contract.js';
import { ExternalSearchProfileSchema, SaveExternalSearchProfileSchema } from '../../../modules/user-control/external-search-profile-contract.js';
import {
  ApproveExternalSearchAuthorizationSchema,
  RevokeExternalSearchAuthorizationSchema,
  ExternalSearchAuthorizationSchema,
  ExternalSearchAuthorizationPreconditionsSchema,
} from '../../../modules/data-lifecycle/external-search-authorization.js';

export const CreateJudgmentStandardRequestSchema = CreateJudgmentStandardCommandSchema;
export const CorrectJudgmentStandardRequestSchema = CorrectJudgmentStandardCommandSchema.omit({ cognitionId: true });

export const JudgmentStandardProjectionV1Schema = z
  .object({
    eligibility: z.enum(['ELIGIBLE', 'INELIGIBLE']),
    baseMaturity: z.enum(['TENTATIVE', 'ESTABLISHED']),
    contested: z.boolean(),
    reviewDue: z.boolean(),
    reason: z.enum([
      'DIRECT_USER_NORM',
      'DIRECT_USER_NORM_TRIAL',
      'MATERIAL_APPLICABILITY_UNCOVERED',
      'PROVENANCE_GATE_INSUFFICIENT',
      'DIRECT_SIGNALS_NOT_AVAILABLE',
      'NO_USER_NORM_BASIS',
      'NOT_CURRENT_REVISION',
      'INVALID_PAYLOAD',
    ]),
  })
  .strict();

export const JudgmentStandardViewSchema = z
  .object({
    semanticForm: z.literal(JUDGMENT_STANDARD_SEMANTIC_FORM),
    cognitionId: z.string().min(1),
    revisionId: z.string().min(1),
    revisionNo: z.number().int().min(1),
    normativeText: z.string().min(1).max(4_000),
    payload: JudgmentStandardPayloadV1Schema,
    payloadDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    temporalValidity: TemporalValiditySchema,
    sourceRevisionId: z.string().min(1),
    evidenceSpanId: z.string().min(1),
    materialApplicabilityCovered: z.boolean(),
    projection: JudgmentStandardProjectionV1Schema,
    gaps: z.array(EvidenceGapRecordSchema).max(8),
    createdAtMs: z.number().int().nonnegative(),
  })
  .strict();

export const JudgmentStandardCommandResponseSchema = z
  .object({
    created: z.boolean(),
    standard: JudgmentStandardViewSchema,
  })
  .strict();

export const P5SettingsResponseSchema = z
  .object({
    p5Enabled: z.boolean(),
    p5Revision: z.number().int().nonnegative(),
    judgmentStandardFormationEnabled: z.boolean(),
    judgmentStandardFormationRevision: z.number().int().nonnegative(),
    decisionSupportEnabled: z.boolean(),
    decisionSupportRevision: z.number().int().nonnegative(),
    proactiveReviewEnabled: z.boolean(),
    proactiveReviewRevision: z.number().int().nonnegative(),
    automaticSearchEnabled: z.boolean(),
    automaticSearchRevision: z.number().int().nonnegative(),
    disabledReviewKinds: z.array(P5ReviewKindSchema).max(3),
    disabledReviewKindsRevision: z.number().int().nonnegative(),
    restoreEpoch: z.number().int().nonnegative(),
  })
  .strict();

export const ConfigureP5SettingsRequestSchema = z
  .object({
    p5Enabled: z.boolean(),
    judgmentStandardFormationEnabled: z.boolean(),
    expectedP5Revision: z.number().int().nonnegative(),
    expectedJudgmentStandardFormationRevision: z.number().int().nonnegative(),
    decisionSupportEnabled: z.boolean().optional(),
    expectedDecisionSupportRevision: z.number().int().nonnegative().optional(),
    proactiveReviewEnabled: z.boolean().optional(),
    expectedProactiveReviewRevision: z.number().int().nonnegative().optional(),
    automaticSearchEnabled: z.boolean().optional(),
    expectedAutomaticSearchRevision: z.number().int().nonnegative().optional(),
    disabledReviewKinds: z
      .array(P5ReviewKindSchema)
      .max(3)
      .refine((value) => new Set(value).size === value.length)
      .optional(),
    expectedDisabledReviewKindsRevision: z.number().int().nonnegative().optional(),
  })
  .strict()
  .refine((value) => (value.decisionSupportEnabled === undefined) === (value.expectedDecisionSupportRevision === undefined))
  .refine((value) => (value.proactiveReviewEnabled === undefined) === (value.expectedProactiveReviewRevision === undefined))
  .refine((value) => (value.automaticSearchEnabled === undefined) === (value.expectedAutomaticSearchRevision === undefined))
  .refine((value) => (value.disabledReviewKinds === undefined) === (value.expectedDisabledReviewKindsRevision === undefined));

export const DecisionSupportEnvelopeResponseSchema = DecisionSupportAutomationEnvelopeSchema.nullable();
export const DecisionSupportEnvelopeApprovalTextRequestSchema = z.object({ scope: DecisionSupportEnvelopeScopeSchema, locale: z.enum(['en', 'zh']) }).strict();
export const DecisionSupportEnvelopeApprovalTextResponseSchema = z.object({ approvalText: z.string().min(1).max(4_000) }).strict();
export const ApproveDecisionSupportEnvelopeRequestSchema = ApproveDecisionSupportEnvelopeSchema;
export const RevokeDecisionSupportEnvelopeRequestSchema = z.object({ expectedGeneration: z.number().int().positive() }).strict();

export const ExternalSearchProfileResponseSchema = ExternalSearchProfileSchema.nullable();
export const SaveExternalSearchProfileRequestSchema = SaveExternalSearchProfileSchema;
export const RefreshExternalSearchAllowanceRequestSchema = z.object({ expectedGeneration: z.number().int().positive() }).strict();
export const ExternalSearchAuthorizationResponseSchema = ExternalSearchAuthorizationSchema.nullable();
export const ApproveExternalSearchAuthorizationRequestSchema = ApproveExternalSearchAuthorizationSchema;
export const RevokeExternalSearchAuthorizationRequestSchema = RevokeExternalSearchAuthorizationSchema;
export const ExternalSearchAuthorizationPreconditionsResponseSchema = ExternalSearchAuthorizationPreconditionsSchema;
export const CreateExternalEvidenceRequestRequestSchema = CreateExternalEvidenceRequestSchema;
export const ConfirmAutomaticExternalEvidenceQueryRequestSchema = ConfirmAutomaticExternalEvidenceQuerySchema;
export type ConfirmAutomaticExternalEvidenceQueryRequest = z.infer<typeof ConfirmAutomaticExternalEvidenceQuerySchema>;
export const JudgmentEvidenceProgressResponseSchema = JudgmentEvidenceProgressSchema.nullable();
export type JudgmentEvidenceProgress = z.infer<typeof JudgmentEvidenceProgressSchema>;
export const ExternalEvidenceRequestResponseSchema = z
  .object({
    gap: EvidenceGapRecordSchema,
    plan: ExternalEvidenceQueryPlanSchema,
    progress: JudgmentEvidenceProgressSchema,
    admission: ExternalEvidenceAdmissionEstimateSchema,
  })
  .strict();
export const StartExternalEvidenceSearchRequestSchema = StartExternalEvidenceSearchSchema;
export const ExternalEvidenceSearchOperationResponseSchema = ExternalEvidenceSearchOperationSchema;
export const ExternalEvidenceSearchResultsResponseSchema = z.array(ExternalEvidenceSearchResultSchema).max(10);

export const JudgmentReviewOpportunitySchema = z
  .object({
    opportunityId: z.string().min(1),
    target: ReviewTargetSchema,
    triggerRef: z.string().min(1),
    reviewKind: z.enum(['MATERIAL_CHALLENGE', 'TASK_OUTCOME', 'TEMPORAL']),
    state: z.enum([
      'QUESTION_PENDING',
      'PENDING',
      'ELIGIBLE',
      'DEFERRED',
      'DELIVERY_UNCONFIRMED',
      'OFFERED',
      'ANSWERED',
      'ANALYSIS_PENDING',
      'COMPLETED',
      'DISMISSED',
      'EXPIRED',
      'INVALIDATED',
    ]),
    reason: z.string().nullable(),
    generation: z.number().int().min(1),
    notBeforeMs: z.number().int().nonnegative(),
    expiresAtMs: z.number().int().nonnegative(),
    nextEligibleAtMs: z.number().int().nonnegative().nullable(),
    presentationRef: z.string().nullable(),
    answerEvidenceSpanId: z.string().nullable(),
    restoreEpoch: z.number().int().nonnegative(),
    questionIntent: QuestionIntentSchema.nullable(),
    question: ReviewQuestionSchema.nullable(),
    modelAttemptState: z.enum(['SEND_INTENT_DURABLE', 'SENT', 'SENT_UNKNOWN']).nullable(),
  })
  .strict();
export const JudgmentReviewCardSchema = JudgmentReviewOpportunitySchema.extend({ normativeText: z.string().min(1).max(4_000).nullable() });
export const JudgmentReviewListSchema = z.array(JudgmentReviewCardSchema).max(3);
export const JudgmentReviewFindingListSchema = z
  .array(
    z
      .object({
        findingId: z.string().min(1),
        opportunityId: z.string().min(1),
        items: z
          .array(
            z
              .object({
                kind: z.enum(['SUPPORT', 'CHALLENGE', 'MISSING', 'OUTCOME_ONLY', 'NO_CHANGE', 'INSUFFICIENT']),
                requirementDescription: z.string().min(1).nullable(),
              })
              .strict(),
          )
          .min(1)
          .max(8),
        reason: z.string().nullable(),
      })
      .strict(),
  )
  .max(3);
export const PrepareJudgmentReviewRequestSchema = z.object({ expectedGeneration: z.number().int().min(1), safeToInterrupt: z.boolean() }).strict();
export const ConfirmJudgmentReviewRenderRequestSchema = z.object({ expectedGeneration: z.number().int().min(1), presentationRef: z.string().min(1) }).strict();
export const CaptureJudgmentReviewAnswerRequestSchema = z
  .object({ expectedGeneration: z.number().int().min(1), commandId: z.string().min(1).max(256), text: z.string().min(1).max(4_000) })
  .strict();

export type CreateJudgmentStandardRequest = z.infer<typeof CreateJudgmentStandardRequestSchema>;
export type CorrectJudgmentStandardRequest = z.infer<typeof CorrectJudgmentStandardRequestSchema>;
export type JudgmentStandardCommandResponse = z.infer<typeof JudgmentStandardCommandResponseSchema>;
export type JudgmentStandardViewResponse = z.infer<typeof JudgmentStandardViewSchema>;
export type P5SettingsResponse = z.infer<typeof P5SettingsResponseSchema>;
export type DecisionSupportEnvelopeResponse = z.infer<typeof DecisionSupportEnvelopeResponseSchema>;
export type DecisionSupportEnvelopeScopeRequest = z.infer<typeof DecisionSupportEnvelopeScopeSchema>;
export type ApproveDecisionSupportEnvelopeRequest = z.infer<typeof ApproveDecisionSupportEnvelopeRequestSchema>;
export type ExternalSearchProfileResponse = z.infer<typeof ExternalSearchProfileResponseSchema>;
export type SaveExternalSearchProfileRequest = z.infer<typeof SaveExternalSearchProfileRequestSchema>;
export type ExternalSearchAuthorizationResponse = z.infer<typeof ExternalSearchAuthorizationResponseSchema>;
export type ExternalSearchAuthorizationPreconditionsResponse = z.infer<typeof ExternalSearchAuthorizationPreconditionsResponseSchema>;
export type CreateExternalEvidenceRequestRequest = z.infer<typeof CreateExternalEvidenceRequestRequestSchema>;
export type ExternalEvidenceRequestResponse = z.infer<typeof ExternalEvidenceRequestResponseSchema>;
export type StartExternalEvidenceSearchRequest = z.infer<typeof StartExternalEvidenceSearchRequestSchema>;
export type ExternalEvidenceSearchOperationResponse = z.infer<typeof ExternalEvidenceSearchOperationResponseSchema>;
export type ExternalEvidenceSearchResultsResponse = z.infer<typeof ExternalEvidenceSearchResultsResponseSchema>;
export type ApproveExternalSearchAuthorizationRequest = z.infer<typeof ApproveExternalSearchAuthorizationRequestSchema>;
export type ConfigureP5SettingsRequest = z.infer<typeof ConfigureP5SettingsRequestSchema>;
export type JudgmentReviewCard = z.infer<typeof JudgmentReviewCardSchema>;
export type JudgmentReviewFindingView = z.infer<typeof JudgmentReviewFindingListSchema>[number];
export type JudgmentReviewOpportunityResponse = z.infer<typeof JudgmentReviewOpportunitySchema>;
