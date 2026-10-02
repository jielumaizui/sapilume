import { CapabilityActivationViewSchema } from '../../../modules/evolution/evolution-capability-contract.js';
import { z } from 'zod';
import { AutonomyModeSchema } from '../../../modules/user-control/autonomy-policy.js';
import { BehaviorPolicyBundleSchema } from '../../../modules/evolution/behavior-policy-contract.js';
import { PairedComparisonJudgmentV1Schema } from '../../../modules/source-evidence/paired-comparison-judgment.js';
import { NudgeFeedbackV1Schema } from '../../../modules/source-evidence/nudge-feedback.js';
import { AcceptabilityJudgmentV1Schema } from '../../../modules/source-evidence/acceptability-judgment.js';

export const EvolutionConfigureCommandSchema = z
  .object({
    commandId: z.string().uuid(),
    expectedRevision: z.number().int().nonnegative(),
    mode: AutonomyModeSchema,
    remoteAttemptBudget: z.number().int().min(0).max(20),
  })
  .strict();
export type EvolutionConfigureCommand = z.infer<typeof EvolutionConfigureCommandSchema>;

export const EvolutionNudgeLimitCommandSchema = z
  .object({
    limit: z.enum(['OFF', 'QUIET', 'NORMAL']),
    expectedRevision: z.number().int().nonnegative(),
  })
  .strict();
export type EvolutionNudgeLimitCommand = z.infer<typeof EvolutionNudgeLimitCommandSchema>;
export const EvolutionNudgeLimitResponseSchema = z.object({ revision: z.number().int().positive() }).strict();

const EvaluationCreateBase = {
  commandId: z.string().uuid(),
  expectedCommandGeneration: z.number().int().nonnegative(),
  expectedBaselineRevision: z.number().int().nonnegative(),
  inputScope: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('DISCOVERED') }).strict(),
    z
      .object({ kind: z.literal('CONTROLLED_NEW'), sourceId: z.string().min(1), sourceRevisionId: z.string().min(1), evidenceSpanId: z.string().min(1) })
      .strict(),
  ]),
};
export const EvolutionEvaluationCreateCommandSchema = z.union([
  z.object({ ...EvaluationCreateBase, intent: z.literal('NEW_CANDIDATE'), component: z.literal('CONTEXT_SELECTION_V1') }).strict(),
  z
    .object({
      commandId: EvaluationCreateBase.commandId,
      expectedCommandGeneration: EvaluationCreateBase.expectedCommandGeneration,
      expectedBaselineRevision: EvaluationCreateBase.expectedBaselineRevision,
      intent: z.literal('NEW_CANDIDATE'),
      component: z.literal('COGNITION_GUIDANCE_V1'),
      inputScope: z.object({ kind: z.literal('DISCOVERED') }).strict(),
    })
    .strict(),
  z
    .object({
      commandId: EvaluationCreateBase.commandId,
      expectedCommandGeneration: EvaluationCreateBase.expectedCommandGeneration,
      expectedBaselineRevision: EvaluationCreateBase.expectedBaselineRevision,
      intent: z.literal('NEW_CANDIDATE'),
      component: z.literal('COGNITION_RETRY_BUDGET_V1'),
      inputScope: z.object({ kind: z.literal('DISCOVERED') }).strict(),
    })
    .strict(),
  z
    .object({
      commandId: EvaluationCreateBase.commandId,
      expectedCommandGeneration: EvaluationCreateBase.expectedCommandGeneration,
      expectedBaselineRevision: EvaluationCreateBase.expectedBaselineRevision,
      intent: z.literal('NEW_CANDIDATE'),
      component: z.literal('IMPROVEMENT_NUDGE_V1'),
      inputScope: z.object({ kind: z.literal('DISCOVERED') }).strict(),
    })
    .strict(),
  z
    .object({
      commandId: EvaluationCreateBase.commandId,
      expectedCommandGeneration: EvaluationCreateBase.expectedCommandGeneration,
      expectedBaselineRevision: EvaluationCreateBase.expectedBaselineRevision,
      intent: z.literal('NEW_CANDIDATE'),
      component: z.literal('DECISION_SUPPORT_DELIVERY_V1'),
      inputScope: z.object({ kind: z.literal('DISCOVERED') }).strict(),
    })
    .strict(),
  z
    .object({
      commandId: EvaluationCreateBase.commandId,
      expectedCommandGeneration: EvaluationCreateBase.expectedCommandGeneration,
      expectedBaselineRevision: EvaluationCreateBase.expectedBaselineRevision,
      intent: z.literal('NEW_CANDIDATE'),
      component: z.literal('SAPILUME_LLM_ROUTE_V1'),
      profileId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      commandId: EvaluationCreateBase.commandId,
      expectedCommandGeneration: EvaluationCreateBase.expectedCommandGeneration,
      expectedBaselineRevision: EvaluationCreateBase.expectedBaselineRevision,
      intent: z.literal('RENEW_ACTIVE'),
      component: z.literal('SAPILUME_LLM_ROUTE_V1'),
      candidateId: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      commandId: EvaluationCreateBase.commandId,
      expectedCommandGeneration: EvaluationCreateBase.expectedCommandGeneration,
      expectedBaselineRevision: EvaluationCreateBase.expectedBaselineRevision,
      intent: z.literal('REQUALIFY_SUSPENDED'),
      component: z.literal('SAPILUME_LLM_ROUTE_V1'),
      candidateId: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      ...EvaluationCreateBase,
      intent: z.literal('RENEW_ACTIVE'),
      candidateId: z.string().uuid(),
      inputScope: z.object({ kind: z.literal('DISCOVERED') }).strict(),
    })
    .strict(),
]);
export type EvolutionEvaluationCreateCommand = z.infer<typeof EvolutionEvaluationCreateCommandSchema>;
export const EvolutionEvaluationCreateResponseSchema = z.object({ evaluationId: z.string().uuid(), state: z.string(), workId: z.string().nullable() }).strict();

export const EvolutionDecisionHoldoutCommandSchema = z.object({ commandId: z.string().uuid() }).strict();
export type EvolutionDecisionHoldoutCommand = z.infer<typeof EvolutionDecisionHoldoutCommandSchema>;
export const EvolutionDecisionHoldoutResponseSchema = z
  .object({
    evaluationId: z.string().uuid(),
    state: z.enum(['PASS', 'INSUFFICIENT_HOLDOUT']),
  })
  .strict();

export const EvolutionEvaluationCancelCommandSchema = z.object({ commandId: z.string().uuid(), expectedRevision: z.number().int().positive() }).strict();
export type EvolutionEvaluationCancelCommand = z.infer<typeof EvolutionEvaluationCancelCommandSchema>;
export const EvolutionEvaluationCancelResponseSchema = z.object({ cancelled: z.literal(true) }).strict();

export const EvolutionGrantCommandSchema = z
  .object({
    programmeId: z.string().uuid(),
    agentRegistrationId: z.string().min(1),
    sourceScope: z.discriminatedUnion('mode', [
      z.object({ mode: z.literal('ANY') }).strict(),
      z.object({ mode: z.literal('EXACT'), sourceId: z.string().min(1) }).strict(),
    ]),
  })
  .strict();
export type EvolutionGrantCommand = z.infer<typeof EvolutionGrantCommandSchema>;

export const EvolutionJudgmentCommandSchema = z
  .object({
    commandId: z.string().uuid(),
    expectedEvaluationRevision: z.number().int().positive(),
    expectedJudgmentRevision: z.number().int().nonnegative(),
    judgment: PairedComparisonJudgmentV1Schema,
  })
  .strict();
export type EvolutionJudgmentCommand = z.infer<typeof EvolutionJudgmentCommandSchema>;

export const EvolutionAcceptabilityCommandSchema = z
  .object({
    commandId: z.string().uuid(),
    expectedEvaluationRevision: z.number().int().positive(),
    expectedJudgmentRevision: z.number().int().nonnegative(),
    judgment: AcceptabilityJudgmentV1Schema,
  })
  .strict();
export type EvolutionAcceptabilityCommand = z.infer<typeof EvolutionAcceptabilityCommandSchema>;

export const EvolutionShadowStartCommandSchema = z
  .object({
    commandId: z.string().uuid(),
    candidateId: z.string().uuid(),
    expectedBaselineRevision: z.number().int().nonnegative(),
  })
  .strict();
export type EvolutionShadowStartCommand = z.infer<typeof EvolutionShadowStartCommandSchema>;
export const EvolutionShadowCancelCommandSchema = z
  .object({
    commandId: z.string().uuid(),
    shadowId: z.string().uuid(),
    expectedSessionRevision: z.number().int().positive(),
  })
  .strict();
export type EvolutionShadowCancelCommand = z.infer<typeof EvolutionShadowCancelCommandSchema>;
export const EvolutionShadowStartResponseSchema = z.object({ shadowId: z.string().uuid() }).strict();
export const EvolutionShadowCancelResponseSchema = z.object({ cancelled: z.literal(true) }).strict();

export const EvolutionRequalifyCommandSchema = z
  .object({
    commandId: z.string().uuid(),
    expectedProgrammeRevision: z.number().int().nonnegative(),
    expectedPolicyRevision: z.number().int().nonnegative(),
  })
  .strict();
export type EvolutionRequalifyCommand = z.infer<typeof EvolutionRequalifyCommandSchema>;
export const EvolutionRequalifyResponseSchema = z.object({ evaluationId: z.string().uuid() }).strict();

export const EvolutionActivateCommandSchema = z
  .object({
    commandId: z.string().uuid(),
    evaluationId: z.string().uuid(),
    expectedProgrammeRevision: z.number().int().nonnegative(),
    expectedEvaluationRevision: z.number().int().positive(),
    expectedPolicyRevision: z.number().int().nonnegative(),
  })
  .strict();
export type EvolutionActivateCommand = z.infer<typeof EvolutionActivateCommandSchema>;
export const EvolutionDecisionAutoActivateCommandSchema = EvolutionActivateCommandSchema.extend({
  expectedEnvelopeGeneration: z.number().int().positive(),
  expectedEnvelopeDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  expectedBudgetRevision: z.number().int().nonnegative(),
}).strict();
export type EvolutionDecisionAutoActivateCommand = z.infer<typeof EvolutionDecisionAutoActivateCommandSchema>;
export const EvolutionDecisionAutoActivateResponseSchema = z
  .object({
    candidateId: z.string().uuid(),
    authorizationId: z.string().uuid(),
    policyRevision: z.number().int().positive(),
  })
  .strict();

export const EvolutionRollbackCommandSchema = z
  .object({
    commandId: z.string().uuid(),
    expectedPolicyRevision: z.number().int().nonnegative(),
  })
  .strict();
export type EvolutionRollbackCommand = z.infer<typeof EvolutionRollbackCommandSchema>;

export const EvolutionNudgeAckCommandSchema = z
  .object({
    commandId: z.string().uuid(),
    candidateId: z.string().uuid(),
    promptRevision: z.number().int().positive(),
  })
  .strict();
export type EvolutionNudgeAckCommand = z.infer<typeof EvolutionNudgeAckCommandSchema>;
export const EvolutionNudgeAckResponseSchema = z.object({ presentationId: z.string().uuid() }).strict();
export const EvolutionNudgeFeedbackCommandSchema = z
  .object({
    commandId: z.string().uuid(),
    expectedFeedbackRevision: z.number().int().nonnegative(),
    feedback: NudgeFeedbackV1Schema,
  })
  .strict();
export type EvolutionNudgeFeedbackCommand = z.infer<typeof EvolutionNudgeFeedbackCommandSchema>;
export const EvolutionNudgeFeedbackResponseSchema = z.object({ sourceRevisionId: z.string().uuid() }).strict();

export const EvolutionGrantResponseSchema = z.object({ permissionId: z.string(), generation: z.number().int().positive() }).strict();
export const EvolutionJudgmentResponseSchema = z.object({ sourceRevisionId: z.string(), evaluationState: z.string() }).strict();
export const EvolutionActivateResponseSchema = z.object({ candidateId: z.string(), approvalId: z.string(), policyRevision: z.number().int() }).strict();
export const EvolutionResumeCommandSchema = z
  .object({
    commandId: z.string().uuid(),
    evaluationId: z.string().uuid(),
    expectedPolicyRevision: z.number().int().nonnegative(),
  })
  .strict();
export type EvolutionResumeCommand = z.infer<typeof EvolutionResumeCommandSchema>;
export const EvolutionResumeResponseSchema = EvolutionActivateResponseSchema;
export const EvolutionQualifySuspendedQaCommandSchema = EvolutionResumeCommandSchema.omit({ commandId: true });
export type EvolutionQualifySuspendedQaCommand = z.infer<typeof EvolutionQualifySuspendedQaCommandSchema>;
export const EvolutionQualifySuspendedQaResponseSchema = z.object({ qualified: z.literal(true) }).strict();
export const EvolutionRollbackResponseSchema = z
  .object({
    state: z.enum(['PREVIOUS', 'BASELINE']),
    policyRevision: z.number().int().nonnegative(),
    reasonCode: z.string(),
  })
  .strict();

export const EvolutionOverviewResponseSchema = z
  .object({
    nudgeLimit: z.enum(['OFF', 'QUIET', 'NORMAL']),
    nudgeLimitRevision: z.number().int().nonnegative(),
    programmeId: z.string().nullable(),
    mode: AutonomyModeSchema,
    canLearn: z.boolean(),
    canUseValidated: z.boolean(),
    revision: z.number().int().nonnegative(),
    commandGeneration: z.number().int().nonnegative(),
    remoteAttemptBudget: z.number().int().nonnegative(),
    signalCount: z.number().int().nonnegative(),
    scanFailures: z.number().int().nonnegative(),
    scanErrorCode: z.string().nullable(),
    evaluationCounts: z
      .object({
        total: z.number().int().nonnegative(),
        inProgress: z.number().int().nonnegative(),
        awaitingJudgment: z.number().int().nonnegative(),
        passed: z.number().int().nonnegative(),
      })
      .strict(),
    activeTarget: z
      .enum([
        'CONTEXT_SELECTION_V1',
        'COGNITION_GUIDANCE_V1',
        'COGNITION_RETRY_BUDGET_V1',
        'SAPILUME_LLM_ROUTE_V1',
        'IMPROVEMENT_NUDGE_V1',
        'DECISION_SUPPORT_DELIVERY_V1',
        'TASK_CAPABILITY_V1',
        'LEARNING_METHOD_V1',
      ])
      .nullable(),
    routeRequalification: z
      .object({ profileId: z.string().min(1), generation: z.number().int().positive(), modelId: z.string().min(1), needsReverify: z.boolean() })
      .strict()
      .nullable(),
    cognitionRetry: z
      .object({
        userMaxRounds: z.number().int().min(1).max(3),
        effectiveMaxRounds: z.number().int().min(1).max(3),
        source: z.enum(['USER', 'APPROVED_POLICY']),
      })
      .strict()
      .nullable(),
    policy: z
      .object({
        revision: z.number().int().nonnegative(),
        state: z.enum(['BASELINE', 'ACTIVE', 'SUSPENDED']),
        activeCandidateId: z.string().nullable(),
        activeEvaluationId: z.string().nullable(),
        activeApprovalId: z.string().nullable(),
        activeAuthorizationId: z.string().nullable(),
        previousCandidateId: z.string().nullable(),
        previousEvaluationId: z.string().nullable(),
        previousApprovalId: z.string().nullable(),
        previousAuthorizationId: z.string().nullable(),
        observationState: z.string().nullable(),
        reasonCode: z.string().nullable(),
        updatedAtMs: z.number().int().nonnegative(),
      })
      .strict()
      .nullable(),
    shadow: z
      .object({
        shadowId: z.string().uuid(),
        evaluationId: z.string().uuid(),
        candidateId: z.string().uuid(),
        baselineCandidateId: z.string().nullable(),
        baselineEvaluationId: z.string().nullable(),
        baselinePolicyRevision: z.number().int().nonnegative(),
        observedUnitCount: z.number().int().min(0).max(50),
        startedAtMs: z.number().int(),
        endsAtMs: z.number().int(),
        state: z.string(),
        revision: z.number().int().positive(),
      })
      .strict()
      .nullable(),
    nudge: z
      .object({
        candidateId: z.string().uuid(),
        evaluationId: z.string().uuid(),
        promptRevision: z.number().int().positive(),
        mode: z.enum(['NORMAL', 'QUIET']),
        eligibleAtMs: z.number().int().nonnegative(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type EvolutionOverviewResponse = z.infer<typeof EvolutionOverviewResponseSchema>;

export const EvolutionEvaluationListResponseSchema = z
  .object({
    items: z
      .array(
        z
          .object({
            evaluationId: z.string(),
            state: z.string(),
            target: z.string(),
            mode: z.string(),
            intent: z.string(),
            candidateId: z.string().nullable(),
            revision: z.number().int(),
            createdAtMs: z.number().int(),
            validUntilMs: z.number().int(),
          })
          .strict(),
      )
      .max(50),
    nextCursor: z.object({ createdAtMs: z.number().int(), evaluationId: z.string() }).strict().nullable(),
  })
  .strict();
export type EvolutionEvaluationListResponse = z.infer<typeof EvolutionEvaluationListResponseSchema>;

export const EvolutionEvaluationDetailResponseSchema = z
  .object({
    capability: CapabilityActivationViewSchema.nullable(),
    evaluation: z
      .object({
        evaluationId: z.string(),
        target: z.enum([
          'CONTEXT_SELECTION_V1',
          'COGNITION_GUIDANCE_V1',
          'COGNITION_RETRY_BUDGET_V1',
          'SAPILUME_LLM_ROUTE_V1',
          'IMPROVEMENT_NUDGE_V1',
          'DECISION_SUPPORT_DELIVERY_V1',
          'TASK_CAPABILITY_V1',
          'LEARNING_METHOD_V1',
        ]),
        state: z.string(),
        mode: z.enum(['OFFLINE', 'SHADOW']),
        intent: z.string(),
        candidateId: z.string().nullable(),
        baselineCandidateId: z.string().nullable(),
        revision: z.number().int(),
        validityGeneration: z.number().int(),
        validUntilMs: z.number().int(),
        createdAtMs: z.number().int(),
        result: z.unknown().nullable(),
        bundle: BehaviorPolicyBundleSchema.nullable(),
        baselineBundle: BehaviorPolicyBundleSchema.nullable(),
        usage: z
          .object({
            attempts: z.number().int().nonnegative(),
            knownInputTokens: z.number().int().nonnegative(),
            knownOutputTokens: z.number().int().nonnegative(),
            unknownUsage: z.number().int().nonnegative(),
          })
          .strict(),
        unitCounts: z
          .object({ training: z.number().int().nonnegative(), verification: z.number().int().nonnegative(), unavailableOutput: z.number().int().nonnegative() })
          .strict(),
        baselineBudgetPercent: z.number().int().min(50).max(100).nullable(),
      })
      .strict(),
    units: z
      .array(
        z
          .object({
            ordinal: z.number().int(),
            unitId: z.string(),
            split: z.enum(['TRAINING', 'VERIFICATION']),
            consumer: z.enum(['CONTEXT', 'CG_GUIDANCE', 'CG_RETRY', 'MODEL_ROUTE_INTERPRETATION', 'MODEL_ROUTE_CONSOLIDATION', 'MODEL_ROUTE_QA', 'NUDGE']),
            retryComparison: z
              .object({
                kind: z.enum(['INPUT_UNAVAILABLE', 'CENSORED', 'SAME_SUCCESS', 'RECOVERY_GAIN', 'RECOVERY_LOSS', 'REMAINED_FAILED']),
                baselineAttempts: z.number().int().nonnegative().nullable(),
                candidateAttempts: z.number().int().nonnegative().nullable(),
                baselineLatencyMs: z.number().int().nonnegative().nullable(),
                candidateLatencyMs: z.number().int().nonnegative().nullable(),
              })
              .strict()
              .nullable(),
            leftContent: z.string().nullable(),
            rightContent: z.string().nullable(),
            judgmentId: z.string().nullable(),
            judgmentRevision: z.number().int().nonnegative(),
            choice: z.enum(['A', 'B', 'TIE', 'BOTH_BAD', 'UNKNOWN']).nullable(),
            acceptabilityChoice: z.enum(['ACCEPTABLE', 'UNACCEPTABLE', 'HARMFUL', 'UNKNOWN']).nullable(),
            nudgeRating: NudgeFeedbackV1Schema.shape.rating.nullable(),
            nudgePresentedAtMs: z.number().int().nonnegative().nullable(),
            candidateSide: z.enum(['LEFT', 'RIGHT']).nullable(),
          })
          .strict(),
      )
      .max(5),
    nextOrdinal: z.number().int().nullable(),
    reliability: z
      .object({
        state: z.enum(['INSUFFICIENT', 'READY']),
        sampleCount: z.number().int().nonnegative(),
        bins: z
          .array(
            z
              .object({
                lower: z.number().min(0).max(1),
                upper: z.number().min(0).max(1),
                count: z.number().int().nonnegative(),
                predicted: z.number().min(0).max(1).nullable(),
                observed: z.number().min(0).max(1).nullable(),
              })
              .strict(),
          )
          .length(5)
          .nullable(),
      })
      .strict(),
  })
  .strict();
export type EvolutionEvaluationDetailResponse = z.infer<typeof EvolutionEvaluationDetailResponseSchema>;
