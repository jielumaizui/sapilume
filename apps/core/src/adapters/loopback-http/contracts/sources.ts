import { z } from 'zod';
import { DataUseOverviewSchema } from './data-lifecycle.js';
import { ReadModelMetaSchema } from './read-model.js';

export const SourceFileImportResponseSchema = z.object({
  outcome: z.enum(['COMMITTED', 'REPLAYED']),
  sourceId: z.string().min(1),
  sourceRevisionId: z.string().min(1),
  evidenceId: z.string().min(1),
  evidenceSpanId: z.string().min(1),
  mode: z.enum(['IMPORT_ONLY', 'IMPORT_AND_DISTILL']),
  distillationOperationId: z.string().min(1).nullable(),
  originalSha256: z.string().min(1),
  originalByteLength: z.number().int().nonnegative(),
  canonicalSha256: z.string().min(1),
  canonicalByteLength: z.number().int().nonnegative(),
  transformCode: z.enum(['IDENTITY', 'UTF8_BOM_STRIPPED']),
  dataUses: z.array(DataUseOverviewSchema),
}).strict();
export type SourceFileImportResponse = z.infer<typeof SourceFileImportResponseSchema>;

export const SourceLibraryRowSchema = z.object({
  sourceId: z.string().min(1),
  sourceKind: z.enum(['AGENT_CONVERSATION', 'FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND']),
  latestRevisionId: z.string().min(1),
  latestRevisionSeq: z.number().int().min(1),
  latestRevisionKind: z.string().min(1),
  displayName: z.string().min(1).nullable(),
  receivedAtMs: z.number().int().nonnegative(),
  sourceGeneration: z.number().int().min(1),
  lifecycleState: z.enum(['ACTIVE', 'DELETE_PENDING', 'CONTENT_REMOVED']),
  evidenceSpanCount: z.number().int().nonnegative(),
  referencedOperationCount: z.number().int().nonnegative(),
  coverageState: z.enum(['WAITING', 'PROCESSED', 'FAILED']),
}).strict();

export const SourceLibraryResponseSchema = z.object({
  rows: z.array(SourceLibraryRowSchema).max(120),
  nextCursor: z.string().min(1).nullable(),
  readModel: ReadModelMetaSchema,
}).strict();
export type SourceLibraryResponse = z.infer<typeof SourceLibraryResponseSchema>;

export const SourceLibraryChangesResponseSchema = z.object({
  watermark: z.number().int().nonnegative(),
  changes: z.array(z.object({
    kind: z.enum(['upsert', 'delete']),
    sourceId: z.string().min(1),
    row: SourceLibraryRowSchema.nullable(),
  }).strict()).max(500),
  readModel: ReadModelMetaSchema,
}).strict();
export type SourceLibraryChangesResponse = z.infer<typeof SourceLibraryChangesResponseSchema>;

export const EvidenceCoordinatesSchema = z.object({
  evidenceSpanId: z.string().min(1),
  sourceRevisionId: z.string().min(1),
  startUtf8Byte: z.number().int().nonnegative(),
  endUtf8Byte: z.number().int().positive(),
  quoteSha256: z.string().regex(/^(?:sha256:)?[a-f0-9]{64}$/u),
  lineStart: z.number().int().min(1).nullable(),
  lineEnd: z.number().int().min(1).nullable(),
}).strict();

export const SourceDetailResponseSchema = z.object({
  sourceId: z.string().min(1),
  sourceKind: z.enum(['AGENT_CONVERSATION', 'FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND']),
  sourceGeneration: z.number().int().min(1),
  lifecycleState: z.enum(['ACTIVE', 'DELETE_PENDING', 'CONTENT_REMOVED']),
  latestRevision: z.object({
    sourceRevisionId: z.string().min(1),
    revisionSeq: z.number().int().min(1),
    revisionKind: z.string().min(1),
    receivedAtMs: z.number().int().nonnegative(),
  }).strict().nullable(),
  spans: z.array(EvidenceCoordinatesSchema.extend({
    role: z.enum(['USER', 'AGENT_GENERATED', 'DOCUMENT', 'OBSERVATION', 'COMMAND']),
    quote: z.string(),
  }).strict()).max(10_000),
  focusedSpanId: z.string().min(1).nullable(),
}).strict();
export type SourceDetailResponse = z.infer<typeof SourceDetailResponseSchema>;

export const SourceDeletePreviewResponseSchema = z.object({
  sourceId: z.string().min(1),
  operationKind: z.literal('DELETE_SOURCE_KEEP_COGNITION'),
  sourceGeneration: z.number().int().min(1),
  cognitionPolicy: z.literal('KEEP_COGNITION'),
  provenanceAfterDeletion: z.literal('DEGRADED_OR_MISSING'),
  physicalCleanup: z.literal('BACKGROUND'),
}).strict();
export type SourceDeletePreviewResponse = z.infer<typeof SourceDeletePreviewResponseSchema>;
export const SourceDeleteCommandSchema = z.object({
  expectedSourceGeneration: z.number().int().min(1),
  confirm: z.literal(true),
}).strict();
export const SourceDeleteResponseSchema = z.object({
  sourceId: z.string().min(1),
  operationId: z.string().min(1),
  deletionGeneration: z.number().int().min(1),
  sourceGeneration: z.number().int().min(1),
  status: z.enum(['pending', 'completed', 'failed']),
  completed: z.boolean(),
  warningCode: z.literal('ACTIVITY_LOG_WRITE_FAILED').nullable(),
}).strict();
export type SourceDeleteResponse = z.infer<typeof SourceDeleteResponseSchema>;
export const SourceDeleteOperationResponseSchema = z.object({
  sourceId: z.string().min(1),
  operationId: z.string().min(1),
  deletionGeneration: z.number().int().min(1),
  sourceGeneration: z.number().int().min(1),
  status: z.enum(['pending', 'completed', 'failed']),
  completed: z.boolean(),
  failure: z.object({
    participantName: z.string().min(1),
    errorCode: z.string().min(1),
    attempts: z.number().int().min(1),
  }).strict().nullable(),
}).strict();
export type SourceDeleteOperationResponse = z.infer<typeof SourceDeleteOperationResponseSchema>;
export const SourceDeleteRetryCommandSchema = z.object({
  expectedDeletionGeneration: z.number().int().min(1),
}).strict();
