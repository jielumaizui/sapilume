import { z } from 'zod';
import { RunFactLinkViewSchema } from '../../../modules/agent-runtime/agent-runtime-contract.js';
import { ContextDeliveryOutcomeSchema } from '../../../modules/agent-runtime/agent-runtime-contract.js';

export const AgentRunSummarySchema = z
  .object({
    runId: z.string().min(1),
    agentRegistrationId: z.string().min(1),
    revision: z.number().int().min(1),
    fidelity: z.literal('TURN_BOUNDED'),
    initialContextEligible: z.boolean(),
    observability: z.enum(['OBSERVABLE', 'UNOBSERVABLE']),
    state: z.enum(['OPEN', 'ENDED']),
    closeReason: z.enum(['NATIVE_TURN_END', 'RESTORE', 'LEGACY_TERMINAL']).nullable(),
    runStopResult: z.literal('UNSUPPORTED_BY_CONNECTOR').nullable(),
    createdAtMs: z.number().int().nonnegative(),
    lastObservedAtMs: z.number().int().nonnegative(),
    closedAtMs: z.number().int().nonnegative().nullable(),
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
    durationMs: z.number().int().nonnegative().nullable(),
    handoff: z.enum(['NOT_ATTEMPTED', 'UNCONFIRMED', 'REPORTED', 'FAILED']),
    createdAtMs: z.number().int().nonnegative(),
    settledAtMs: z.number().int().nonnegative().nullable(),
  })
  .strict();

export const AgentRunFactViewSchema = RunFactLinkViewSchema;

export const AgentRunDetailResponseSchema = z
  .object({
    run: AgentRunSummarySchema,
    exposures: z.array(AgentRunExposureViewSchema).max(3),
    facts: z.array(AgentRunFactViewSchema).max(100),
    nextFactCursor: z.string().min(1).max(1_024).nullable(),
  })
  .strict();
export type AgentRunDetailResponse = z.infer<typeof AgentRunDetailResponseSchema>;

export const AgentRunFeedbackCommandSchema = z
  .object({
    exposureId: z.string().min(1).nullable(),
    commandId: z.string().uuid(),
    text: z.string().min(1).max(8_000),
  })
  .strict()
  .superRefine((command, context) => {
    if ([...command.text].length > 4_000) context.addIssue({ code: 'custom', path: ['text'], message: 'feedback exceeds 4000 Unicode scalars' });
  });

export const AgentRunFeedbackResponseSchema = z
  .object({
    created: z.boolean(),
    state: z.enum(['ACTIVE', 'DELETED']),
    runId: z.string().min(1),
    runRevision: z.number().int().min(1),
    exposureId: z.string().min(1).nullable(),
    commandId: z.string().uuid(),
    sourceId: z.string().min(1),
    sourceRevisionId: z.string().min(1),
    evidenceId: z.string().min(1),
    evidenceSpanId: z.string().min(1),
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
    status: z.literal('COMPLETED'),
  })
  .strict();
export type AgentRunDeleteResponse = z.infer<typeof AgentRunDeleteResponseSchema>;
