import { z } from 'zod';
import {
  COGNITION_COMMAND_IDEMPOTENCY_KEY_MAX_CHARS,
  COGNITION_COMMAND_TARGET_REFS_MAX,
  COGNITION_COMMAND_TEXT_MAX_CHARS,
  CognitionCommandKindSchema,
  CognitionCommandScopeSchema,
  refineCognitionCommandIntent,
} from '@sapilume/contracts/cognition-command-contract';
import { EvidenceCoordinatesSchema, ReadModelMetaSchema, evidenceRangeIsValid } from './sources.js';

export const WorkshopRowSchema = z
  .object({
    operationId: z.string().min(1),
    projectId: z.string().min(1),
    state: z.string().min(1),
    finalResult: z.string().min(1).nullable(),
    detailCode: z.string().min(1).nullable(),
    resultRevisionId: z.string().min(1).nullable(),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type WorkshopRow = z.infer<typeof WorkshopRowSchema>;

export const WorkshopResponseSchema = z
  .object({
    projectId: z.string().min(1),
    rows: z.array(WorkshopRowSchema),
    nextCursor: z.string().min(1).nullable(),
    readModel: ReadModelMetaSchema,
  })
  .strict();
export type WorkshopResponse = z.infer<typeof WorkshopResponseSchema>;

export const WorkshopChangesResponseSchema = z
  .object({
    projectId: z.string().min(1),
    watermark: z.number().int().nonnegative(),
    changes: z.array(z.object({
      kind: z.enum(['upsert', 'delete']),
      operationId: z.string().min(1),
      row: WorkshopRowSchema.nullable(),
    }).strict()),
    readModel: ReadModelMetaSchema,
  })
  .strict();
export type WorkshopChangesResponse = z.infer<typeof WorkshopChangesResponseSchema>;

export const WorkshopDetailResponseSchema = z
  .object({
    operationId: z.string().min(1),
    state: z.string().min(1),
    finalResult: z.string().min(1).nullable(),
    detailCode: z.string().min(1).nullable(),
    targetSpans: z.array(EvidenceCoordinatesSchema.extend({
      sourceId: z.string().min(1),
    }).strict().refine(evidenceRangeIsValid, { message: 'evidence byte range is invalid' })),
    interpretationCount: z.number().int().nonnegative(),
    interpretations: z.array(z.object({
      proposedType: z.string().min(1),
      proposedScope: z.string().min(1),
      allowedInfluence: z.array(z.string().min(1)),
      uncertainty: z.enum(['LOW', 'MEDIUM', 'HIGH']),
      persistence: z.enum(['DURABLE', 'TASK_LOCAL']),
    }).strict()),
  })
  .strict();
export type WorkshopDetailResponse = z.infer<typeof WorkshopDetailResponseSchema>;
export const BrowserCognitionCommandRequestSchema = z
  .object({
    operation: CognitionCommandKindSchema,
    commandText: z.string().min(1).max(COGNITION_COMMAND_TEXT_MAX_CHARS),
    projectId: z.string().min(1),
    evidenceRefs: z.array(z.string().min(1)).min(1).max(COGNITION_COMMAND_TARGET_REFS_MAX).nullable().default(null),
    exactQuote: z.string().min(1).max(COGNITION_COMMAND_TEXT_MAX_CHARS).nullable().default(null),
    cognitionId: z.string().min(1).nullable().default(null),
    requestedScope: CognitionCommandScopeSchema.nullable().default(null),
    scopeAgentRegistrationId: z.string().min(1).nullable().default(null),
    /** The browser scope dialog's explicit confirmation, never an MCP flag. */
    scopeConfirmation: z.literal(true).nullable().default(null),
    idempotencyKey: z.string().min(1).max(COGNITION_COMMAND_IDEMPOTENCY_KEY_MAX_CHARS),
  })
  .strict()
  .superRefine((command, context) =>
    refineCognitionCommandIntent(
      { ...command, browserUserGlobalConfirmed: command.scopeConfirmation === true },
      context,
      { requireBrowserUserGlobalConfirmation: true },
    ),
  );
export type BrowserCognitionCommandRequest = z.infer<typeof BrowserCognitionCommandRequestSchema>;

export const BrowserCognitionFinalResultSchema = z.enum([
  'SAVED',
  'SAVED_WITH_LIMITS',
  'NO_CHANGE',
  'NEEDS_TARGET',
  'NEEDS_SCOPE',
  'MODEL_SETUP_REQUIRED',
  'MODEL_PERMISSION_REQUIRED',
  'CONFLICT_RETRY_REQUIRED',
  'REFUSED',
  'FAILED',
]);
export type BrowserCognitionFinalResult = z.infer<typeof BrowserCognitionFinalResultSchema>;

/** The honest receipt: either the final result or PROCESSING (never "saved" early). */
export const BrowserCognitionCommandResponseSchema = z
  .object({
    outcome: z.enum(['FINAL', 'PROCESSING']),
    operationId: z.string().min(1),
    commandId: z.string().min(1),
    finalResult: BrowserCognitionFinalResultSchema.nullable(),
    cognitionId: z.string().min(1).nullable(),
    detailCode: z.string().min(1).nullable(),
    userAction: z.object({ zh: z.string().min(1), en: z.string().min(1) }).strict().nullable(),
  })
  .strict();
export type BrowserCognitionCommandResponse = z.infer<typeof BrowserCognitionCommandResponseSchema>;
