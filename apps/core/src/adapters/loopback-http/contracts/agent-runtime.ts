import { z } from 'zod';
import { RunFactLinkViewSchema, RunSuggestionReasonSchema } from '../../../modules/agent-runtime/agent-runtime-contract.js';
import { ContextDeliveryOutcomeSchema } from '../../../modules/agent-runtime/agent-runtime-contract.js';
import { TaskOutcomeFeedbackV1Schema } from '../../../modules/source-evidence/task-outcome-feedback.js';
import { JudgmentSignalKindSchema } from '../../../modules/cognition/judgment-signal.js';

export const AgentRunSummarySchema = z
  .object({
    runId: z.string().min(1),
    agentRegistrationId: z.string().min(1),
    revision: z.number().int().min(1),
    fidelity: z.literal('TURN_BOUNDED'),
    initialContextEligible: z.boolean(),
    observability: z.enum(['OBSERVABLE', 'UNOBSERVABLE']),
    state: z.enum(['OPEN', 'ENDED']),
    closeReason: z.enum(['NATIVE_TURN_END', 'USER_END_COORDINATION', 'RESTORE', 'LEGACY_TERMINAL']).nullable(),
    runStopResult: z.literal('UNSUPPORTED_BY_CONNECTOR').nullable(),
    dismissedReasons: z.array(RunSuggestionReasonSchema).max(3),
    createdAtMs: z.number().int().nonnegative(),
    lastObservedAtMs: z.number().int().nonnegative(),
    closedAtMs: z.number().int().nonnegative().nullable(),
    feedbackCount: z.number().int().nonnegative(),
    latestContext: z
      .object({
        exposureId: z.string().min(1),
        status: z.enum(['PREPARING', 'SETTLED']),
        outcome: ContextDeliveryOutcomeSchema.nullable(),
        handoff: z.enum(['NOT_ATTEMPTED', 'UNCONFIRMED', 'REPORTED', 'FAILED']),
      })
      .strict()
      .nullable(),
  })
  .strict();

export const AgentRunsResponseSchema = z
  .object({
    items: z.array(AgentRunSummarySchema).max(100),
    nextCursor: z.string().min(1).max(1_024).nullable(),
  })
  .strict();
export type AgentRunsResponse = z.infer<typeof AgentRunsResponseSchema>;

export const AgentRunExposureViewSchema = z
  .object({
    exposureId: z.string().min(1),
    attemptNo: z.number().int().min(1).max(3),
    requestKind: z.enum(['INITIAL', 'EXPLICIT_REFRESH']),
    status: z.enum(['PREPARING', 'SETTLED']),
    outcome: ContextDeliveryOutcomeSchema.nullable(),
    detailCode: z.string().min(1).nullable(),
    contextPackIdentity: z.string().min(1).nullable(),
    contextPackId: z.string().min(1).nullable(),
    durationMs: z.number().int().nonnegative().nullable(),
    handoff: z.enum(['NOT_ATTEMPTED', 'UNCONFIRMED', 'REPORTED', 'FAILED']),
    createdAtMs: z.number().int().nonnegative(),
    settledAtMs: z.number().int().nonnegative().nullable(),
  })
  .strict()
  .superRefine((exposure, context) => {
    if (exposure.contextPackId !== null && exposure.contextPackIdentity === null) {
      context.addIssue({ code: 'custom', path: ['contextPackId'], message: 'Context Pack id requires its frozen identity' });
    }
  });

export const AgentRunFactViewSchema = RunFactLinkViewSchema;

export const AgentRunDetailResponseSchema = z
  .object({
    run: AgentRunSummarySchema,
    exposures: z.array(AgentRunExposureViewSchema).max(3),
    facts: z.array(AgentRunFactViewSchema).max(100),
    nextFactCursor: z.string().min(1).max(1_024).nullable(),
    suggestion: z
      .object({
        reason: RunSuggestionReasonSchema,
        detailCode: z.string().min(1),
        targetPackId: z.string().min(1).nullable(),
        canRequestExplicitContext: z.boolean(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type AgentRunDetailResponse = z.infer<typeof AgentRunDetailResponseSchema>;

const PlainRunFeedbackCommandSchema = z
  .object({
    exposureId: z.string().min(1).nullable(),
    commandId: z.string().uuid(),
    text: z.string().min(1).max(8_000),
  })
  .strict()
  .superRefine((command, context) => {
    if ([...command.text].length > 4_000) context.addIssue({ code: 'custom', path: ['text'], message: 'feedback exceeds 4000 Unicode scalars' });
  });

export const AgentRunFeedbackCommandSchema = z.union([
  PlainRunFeedbackCommandSchema,
  z
    .object({
      commandId: z.string().uuid(),
      expectedFeedbackRevision: z.number().int().nonnegative(),
      feedback: TaskOutcomeFeedbackV1Schema,
    })
    .strict()
    .superRefine((command, context) => {
      if (new TextEncoder().encode(JSON.stringify(command.feedback)).byteLength > 8_192) {
        context.addIssue({ code: 'custom', path: ['feedback'], message: 'typed feedback exceeds 8 KiB' });
      }
    }),
]);
export type AgentRunFeedbackCommand = z.infer<typeof AgentRunFeedbackCommandSchema>;
export type { TaskOutcomeFeedbackV1 } from '../../../modules/source-evidence/task-outcome-feedback.js';

export const AgentRunFeedbackResponseSchema = z
  .object({
    created: z.boolean(),
    state: z.enum(['ACTIVE', 'DELETED']),
    runId: z.string().min(1),
    runIds: z.array(z.string().min(1)).min(1).max(20),
    runRevision: z.number().int().min(1),
    feedbackRevision: z.number().int().min(1),
    exposureId: z.string().min(1).nullable(),
    commandId: z.string().uuid(),
    sourceId: z.string().min(1),
    sourceRevisionId: z.string().min(1),
    evidenceId: z.string().min(1),
    evidenceSpanId: z.string().min(1),
    judgmentAttribution: z
      .object({
        signalId: z.string().min(1),
        referenceId: z.string().min(1),
        targetRevisionId: z.string().min(1),
        presentationPackId: z.string().min(1).nullable(),
        explicitness: z.enum(['DIRECT', 'REFERENTIAL']),
        kind: JudgmentSignalKindSchema,
      })
      .strict()
      .optional(),
    judgmentReference: z
      .object({
        referenceId: z.string().min(1),
        targetRevisionId: z.string().min(1),
        targetCognitionId: z.string().min(1),
        targetNormativeText: z.string().min(1).max(4_000),
        presentationPackId: z.string().min(1).nullable(),
        explicitness: z.enum(['DIRECT', 'REFERENTIAL']),
      })
      .strict()
      .optional(),
  })
  .strict();
export type AgentRunFeedbackResponse = z.infer<typeof AgentRunFeedbackResponseSchema>;

export const AgentRunFactsResponseSchema = z
  .object({
    facts: z.array(AgentRunFactViewSchema).max(100),
    nextCursor: z.string().min(1).max(1_024).nullable(),
  })
  .strict();
export type AgentRunFactsResponse = z.infer<typeof AgentRunFactsResponseSchema>;

export const AgentRunStopCommandSchema = z.object({ confirm: z.literal(true) }).strict();
export const AgentRunStopResponseSchema = z
  .object({
    runId: z.string().min(1),
    outcome: z.literal('UNSUPPORTED_BY_CONNECTOR'),
    detail: z.string().min(1),
  })
  .strict();
export type AgentRunStopResponse = z.infer<typeof AgentRunStopResponseSchema>;

export const AgentRunEndCoordinationCommandSchema = z
  .object({
    commandId: z.string().uuid(),
    expectedRevision: z.number().int().min(1),
  })
  .strict();
export const AgentRunEndCoordinationResponseSchema = z
  .object({
    runId: z.string().min(1),
    runRevision: z.number().int().min(1),
    outcome: z.enum(['ENDED', 'ALREADY_ENDED']),
    changed: z.boolean(),
    closeReason: z.enum(['NATIVE_TURN_END', 'USER_END_COORDINATION', 'RESTORE', 'LEGACY_TERMINAL']),
  })
  .strict();
export type AgentRunEndCoordinationResponse = z.infer<typeof AgentRunEndCoordinationResponseSchema>;

export const AgentRunSuggestionDismissalParamsSchema = z.object({ runId: z.string().min(1), reason: RunSuggestionReasonSchema }).strict();
export const AgentRunSuggestionDismissalResponseSchema = z
  .object({
    runId: z.string().min(1),
    runRevision: z.number().int().min(1),
    changed: z.boolean(),
    dismissedReasons: z.array(RunSuggestionReasonSchema).max(3),
  })
  .strict();
export type AgentRunSuggestionDismissalResponse = z.infer<typeof AgentRunSuggestionDismissalResponseSchema>;

export const AgentRunDeletionPreviewCommandSchema = z.object({ expectedRunRevision: z.number().int().min(1) }).strict();
export const AgentRunDeletionPreviewResponseSchema = z
  .object({
    runId: z.string().min(1),
    runRevision: z.number().int().min(1),
    deletionGeneration: z.number().int().nonnegative(),
    deleteExposureCount: z.number().int().nonnegative(),
    deletePackCount: z.number().int().nonnegative(),
    deleteFactLinkCount: z.number().int().nonnegative(),
    retainedSourceCount: z.number().int().nonnegative(),
  })
  .strict();
export type AgentRunDeletionPreviewResponse = z.infer<typeof AgentRunDeletionPreviewResponseSchema>;

export const AgentRunDeleteCommandSchema = z
  .object({
    commandId: z.string().uuid(),
    expectedRunRevision: z.number().int().min(1),
    expectedDeletionGeneration: z.number().int().nonnegative(),
  })
  .strict();
export const AgentRunDeleteResponseSchema = z
  .object({
    operationId: z.string().min(1),
    runId: z.string().min(1),
    deletionGeneration: z.number().int().min(1),
    status: z.enum(['PENDING', 'FAILED', 'COMPLETED']),
  })
  .strict();
export type AgentRunDeleteResponse = z.infer<typeof AgentRunDeleteResponseSchema>;
