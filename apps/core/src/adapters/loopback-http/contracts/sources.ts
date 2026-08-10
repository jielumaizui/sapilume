import { z } from 'zod';
import { DataUseOverviewSchema } from './data-lifecycle.js';

export const SourceFileImportResponseSchema = z
  .object({
    outcome: z.enum(['COMMITTED', 'REPLAYED']),
    sourceId: z.string().min(1),
    sourceRevisionId: z.string().min(1),
    evidenceId: z.string().min(1),
    evidenceSpanId: z.string().min(1),
    projectId: z.string().min(1),
    mode: z.enum(['IMPORT_ONLY', 'IMPORT_AND_DISTILL']),
    /** IMPORT_AND_DISTILL: the enqueued MODEL operation; acceptance is async from it. */
    distillationOperationId: z.string().min(1).nullable(),
    originalSha256: z.string().min(1),
    originalByteLength: z.number().int().nonnegative(),
    canonicalSha256: z.string().min(1),
    canonicalByteLength: z.number().int().nonnegative(),
    transformCode: z.enum(['IDENTITY', 'UTF8_BOM_STRIPPED']),
    dataUses: z.array(DataUseOverviewSchema),
  })
  .strict();
export type SourceFileImportResponse = z.infer<typeof SourceFileImportResponseSchema>;

export const ReadModelMetaSchema = z
  .object({
    schemaVersion: z.literal(2),
    watermark: z.number().int().nonnegative(),
    pendingReceipts: z.number().int().nonnegative(),
    failedReceipts: z.number().int().nonnegative(),
  })
  .strict();

/** Server-owned eligibility stamp for an otherwise disposable browser cache. */
export const DisplayCacheVersionResponseSchema = z
  .object({
    projectId: z.string().min(1),
    permissionGeneration: z.number().int().min(1),
    deletionGeneration: z.number().int().min(1),
  })
  .strict();
export type DisplayCacheVersionResponse = z.infer<typeof DisplayCacheVersionResponseSchema>;

export const SourceLibraryRowSchema = z
  .object({
    sourceId: z.string().min(1),
    projectId: z.string().min(1),
    sourceKind: z.enum(['AGENT_CONVERSATION', 'MANUAL_FILE']),
    latestRevisionId: z.string().min(1),
    latestRevisionSeq: z.number().int().min(1),
    latestRevisionKind: z.string().min(1),
    receivedAtMs: z.number().int().nonnegative(),
    evidenceSpanCount: z.number().int().nonnegative(),
    referencedOperationCount: z.number().int().nonnegative(),
    coverageState: z.enum(['WAITING', 'PROCESSED', 'FAILED']),
  })
  .strict();
export type SourceLibraryRow = z.infer<typeof SourceLibraryRowSchema>;

export const SourceLibraryResponseSchema = z
  .object({
    projectId: z.string().min(1),
    rows: z.array(SourceLibraryRowSchema),
    nextCursor: z.string().min(1).nullable(),
    readModel: ReadModelMetaSchema,
  })
  .strict();
export type SourceLibraryResponse = z.infer<typeof SourceLibraryResponseSchema>;

export const SourceLibraryChangesResponseSchema = z
  .object({
    projectId: z.string().min(1),
    watermark: z.number().int().nonnegative(),
    changes: z.array(z.object({
      kind: z.enum(['upsert', 'delete']),
      sourceId: z.string().min(1),
      row: SourceLibraryRowSchema.nullable(),
    }).strict()),
    readModel: ReadModelMetaSchema,
  })
  .strict();
export type SourceLibraryChangesResponse = z.infer<typeof SourceLibraryChangesResponseSchema>;

export const EvidenceCoordinatesSchema = z.object({
  evidenceSpanId: z.string().min(1),
  sourceRevisionId: z.string().min(1),
  startUtf8Byte: z.number().int().nonnegative(),
  endUtf8Byte: z.number().int().nonnegative(),
  quoteSha256: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  lineStart: z.number().int().min(1).nullable(),
  lineEnd: z.number().int().min(1).nullable(),
});

export function evidenceRangeIsValid(value: {
  readonly startUtf8Byte: number;
  readonly endUtf8Byte: number;
}): boolean {
  return value.endUtf8Byte >= value.startUtf8Byte;
}

export const SourceDetailResponseSchema = z
  .object({
    sourceId: z.string().min(1),
    sourceKind: z.enum(['AGENT_CONVERSATION', 'MANUAL_FILE']),
    projectId: z.string().min(1),
    latestRevision: z.object({
      sourceRevisionId: z.string().min(1),
      revisionSeq: z.number().int().min(1),
      revisionKind: z.string().min(1),
      receivedAtMs: z.number().int().nonnegative(),
    }).strict(),
    spans: z.array(EvidenceCoordinatesSchema.extend({
      role: z.enum(['USER', 'AGENT_GENERATED', 'DOCUMENT', 'VERIFIED_OBSERVATION']),
      quote: z.string(),
    }).strict().refine(evidenceRangeIsValid, { message: 'evidence byte range is invalid' })),
    focusedSpan: EvidenceCoordinatesSchema.extend({
      role: z.enum(['USER', 'AGENT_GENERATED', 'DOCUMENT', 'VERIFIED_OBSERVATION']),
      quote: z.string(),
    }).strict().refine(evidenceRangeIsValid, { message: 'evidence byte range is invalid' }).nullable(),
  })
  .strict();
export type SourceDetailResponse = z.infer<typeof SourceDetailResponseSchema>;

/** Metadata-only delete impact preview; no Source body or Evidence quote crosses this wire. */
export const SourceDeletePreviewResponseSchema = z
  .object({
    sourceId: z.string().min(1),
    projectId: z.string().min(1),
    sourceGeneration: z.number().int().min(1),
    affectedCognitionCount: z.number().int().nonnegative(),
    successorCount: z.number().int().nonnegative(),
    retractionCount: z.number().int().nonnegative(),
    contextStopsImmediately: z.literal(true),
    physicalCleanup: z.literal('BACKGROUND'),
  })
  .strict();
export type SourceDeletePreviewResponse = z.infer<typeof SourceDeletePreviewResponseSchema>;

/** Confirmation binds the destructive action to the previewed Source generation. */
export const SourceDeleteCommandSchema = z
  .object({
    projectId: z.string().min(1),
    expectedSourceGeneration: z.number().int().min(1),
    confirm: z.literal(true),
  })
  .strict();
export type SourceDeleteCommand = z.infer<typeof SourceDeleteCommandSchema>;

/** Honest deletion receipt: the barrier is committed; physical cleanup may still be running. */
export const SourceDeleteResponseSchema = z
  .object({
    sourceId: z.string().min(1),
    operationId: z.string().min(1),
    deletionGeneration: z.number().int().min(1),
    sourceGeneration: z.number().int().min(1),
    status: z.enum(['pending', 'completed', 'failed']),
    completed: z.boolean(),
    /** Support projection failure never changes the committed deletion outcome. */
    warningCode: z.literal('ACTIVITY_LOG_WRITE_FAILED').nullable(),
  })
  .strict();
export type SourceDeleteResponse = z.infer<typeof SourceDeleteResponseSchema>;

/** Content-free status survives physical Source erasure and is Project-scoped. */
export const SourceDeleteOperationResponseSchema = z
  .object({
    sourceId: z.string().min(1),
    operationId: z.string().min(1),
    projectId: z.string().min(1),
    deletionGeneration: z.number().int().min(1),
    sourceGeneration: z.number().int().min(1),
    status: z.enum(['pending', 'completed', 'failed']),
    completed: z.boolean(),
    failure: z.object({
      participantName: z.string().min(1),
      errorCode: z.string().min(1),
      attempts: z.number().int().min(1),
    }).strict().nullable(),
  })
  .strict();
export type SourceDeleteOperationResponse = z.infer<typeof SourceDeleteOperationResponseSchema>;

export const SourceDeleteRetryCommandSchema = z
  .object({
    projectId: z.string().min(1),
    expectedDeletionGeneration: z.number().int().min(1),
  })
  .strict();
export type SourceDeleteRetryCommand = z.infer<typeof SourceDeleteRetryCommandSchema>;
