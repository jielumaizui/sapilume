import { z } from 'zod';
import {
  COGNITION_COMMAND_IDEMPOTENCY_KEY_MAX_CHARS,
  COGNITION_COMMAND_TARGET_REFS_MAX,
  COGNITION_COMMAND_TEXT_MAX_CHARS,
  CognitionCommandKindSchema,
  refineCognitionCommandIntent,
} from '@sapilume/contracts/cognition-command-contract';
import { EvidenceCoordinatesSchema } from './sources.js';
import { ReadModelMetaSchema } from './read-model.js';

export const WorkshopRowSchema = z.object({
  operationId: z.string().min(1),
  state: z.string().min(1),
  finalResult: z.string().min(1).nullable(),
  detailCode: z.string().min(1).nullable(),
  resultRevisionId: z.string().min(1).nullable(),
  createdAtMs: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative(),
}).strict();
export const WorkshopResponseSchema = z.object({
  rows: z.array(WorkshopRowSchema).max(100),
  nextCursor: z.string().min(1).nullable(),
  readModel: ReadModelMetaSchema,
}).strict();
export type WorkshopResponse = z.infer<typeof WorkshopResponseSchema>;
export const WorkshopChangesResponseSchema = z.object({
  watermark: z.number().int().nonnegative(),
  changes: z.array(z.object({
    kind: z.enum(['upsert', 'delete']),
    operationId: z.string().min(1),
    row: WorkshopRowSchema.nullable(),
  }).strict()).max(500),
  readModel: ReadModelMetaSchema,
}).strict();
export type WorkshopChangesResponse = z.infer<typeof WorkshopChangesResponseSchema>;

export const WorkshopDetailResponseSchema = z.object({
  operationId: z.string().min(1),
  state: z.string().min(1),
  finalResult: z.string().min(1).nullable(),
  detailCode: z.string().min(1).nullable(),
  targetSpans: z.array(EvidenceCoordinatesSchema.extend({ sourceId: z.string().min(1) }).strict()).max(16),
  interpretationCount: z.number().int().nonnegative(),
  interpretations: z.array(z.object({
    proposedType: z.string().min(1),
    applicabilitySummary: z.string(),
    allowedInfluence: z.array(z.string().min(1)),
    temporalKind: z.enum(['STANDING', 'EFFECTIVE_WINDOW']),
    uncertainty: z.number().min(0).max(1),
    assertionStatus: z.enum(['AUTO_DERIVED', 'SOURCE_ASSERTED_UNVERIFIED']),
    relationKind: z.enum(['SAME', 'NARROWS', 'CONTRADICTS']).nullable(),
  }).strict()).max(16),
}).strict();
export type WorkshopDetailResponse = z.infer<typeof WorkshopDetailResponseSchema>;

export const BrowserCognitionCommandRequestSchema = z.object({
  operation: CognitionCommandKindSchema,
  commandText: z.string().min(1).max(COGNITION_COMMAND_TEXT_MAX_CHARS),
  evidenceRefs: z.array(z.string().min(1)).min(1).max(COGNITION_COMMAND_TARGET_REFS_MAX).nullable().default(null),
  exactQuote: z.string().min(1).max(COGNITION_COMMAND_TEXT_MAX_CHARS).nullable().default(null),
  cognitionId: z.string().min(1).nullable().default(null),
  expectedRevisionId: z.string().min(1).nullable().default(null),
  idempotencyKey: z.string().min(1).max(COGNITION_COMMAND_IDEMPOTENCY_KEY_MAX_CHARS),
}).strict().superRefine((command, context) => {
  refineCognitionCommandIntent(command, context);
  if (command.cognitionId === null && command.expectedRevisionId !== null) {
    context.addIssue({
      code: 'custom',
      path: ['expectedRevisionId'],
      message: 'an expected revision requires a cognition id',
    });
  }
});

export const BrowserCognitionFinalResultSchema = z.enum([
  'SAVED',
  'SAVED_WITH_LIMITS',
  'NO_CHANGE',
  'NEEDS_TARGET',
  'MODEL_SETUP_REQUIRED',
  'MODEL_PERMISSION_REQUIRED',
  'CONFLICT_RETRY_REQUIRED',
  'REFUSED',
  'FAILED',
]);
export const BrowserCognitionCommandResponseSchema = z.object({
  outcome: z.enum(['FINAL', 'PROCESSING']),
  operationId: z.string().min(1),
  commandId: z.string().min(1),
  finalResult: BrowserCognitionFinalResultSchema.nullable(),
  cognitionId: z.string().min(1).nullable(),
  detailCode: z.string().min(1).nullable(),
  userAction: z.object({ zh: z.string().min(1), en: z.string().min(1) }).strict().nullable(),
}).strict();
export type BrowserCognitionCommandResponse = z.infer<typeof BrowserCognitionCommandResponseSchema>;
