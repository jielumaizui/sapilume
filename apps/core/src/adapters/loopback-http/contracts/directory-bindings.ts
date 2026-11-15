import { z } from 'zod';
import { DataUseOverviewSchema } from './data-lifecycle.js';

/** Directory binding wire contract (P2-01C): browser-facing typed views and commands. */

export const DirectoryScanCountsSchema = z
  .object({
    new: z.number().int().nonnegative(),
    changed: z.number().int().nonnegative(),
    moved: z.number().int().nonnegative(),
    missing: z.number().int().nonnegative(),
    unsupported: z.number().int().nonnegative(),
    gap: z.number().int().nonnegative(),
  })
  .strict();
export type DirectoryScanCountsView = z.infer<typeof DirectoryScanCountsSchema>;

export const DirectoryScanStateSchema = z.enum(['PENDING', 'RUNNING', 'COMPLETED', 'COMPLETED_WITH_GAPS', 'REVOKED', 'FAILED']);
export type DirectoryScanStateView = z.infer<typeof DirectoryScanStateSchema>;

export const DirectoryScanViewSchema = z
  .object({
    operationId: z.string().min(1),
    scanGeneration: z.number().int().min(1),
    state: DirectoryScanStateSchema,
    counts: DirectoryScanCountsSchema,
    lastErrorCode: z.string().min(1).nullable(),
    startedAtMs: z.number().int().nonnegative().nullable(),
    finishedAtMs: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type DirectoryScanView = z.infer<typeof DirectoryScanViewSchema>;

export const DirectoryBindingStateSchema = z.enum(['ACTIVE', 'SUSPENDED', 'RETIRED']);

export const DirectoryBindingViewSchema = z
  .object({
    bindingId: z.string().min(1),
    rootPath: z.string().min(1),
    state: DirectoryBindingStateSchema,
    scanGeneration: z.number().int().nonnegative(),
    grantPermissionId: z.string().min(1).nullable(),
    activeSourceCount: z.number().int().nonnegative(),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
    latestScan: DirectoryScanViewSchema.nullable(),
  })
  .strict();
export type DirectoryBindingView = z.infer<typeof DirectoryBindingViewSchema>;

export const DirectoryBindingLookupCommandSchema = z.object({ rootPath: DirectoryBindingViewSchema.shape.rootPath }).strict();
export const DirectoryBindingLookupResponseSchema = z.object({ bindingId: DirectoryBindingViewSchema.shape.bindingId.nullable() }).strict();
export type DirectoryBindingLookupResponse = z.infer<typeof DirectoryBindingLookupResponseSchema>;

export const DirectoryBindingPreviewCommandSchema = z
  .object({
    rootPath: z.string().min(1).max(4_096),
  })
  .strict();
export type DirectoryBindingPreviewCommand = z.infer<typeof DirectoryBindingPreviewCommandSchema>;

export const DirectoryBindingPreviewResponseSchema = z
  .object({
    rootPath: z.string().min(1),
    identityAvailable: z.boolean(),
    existingBindingId: z.string().min(1).nullable(),
    totalFiles: z.number().int().nonnegative(),
    totalDirectories: z.number().int().nonnegative(),
    supportedFiles: z.number().int().nonnegative(),
    unsupportedFiles: z.number().int().nonnegative(),
    oversizeFiles: z.number().int().nonnegative(),
    unreadableDirectories: z.number().int().nonnegative(),
    truncated: z.boolean(),
  })
  .strict();
export type DirectoryBindingPreviewResponse = z.infer<typeof DirectoryBindingPreviewResponseSchema>;

export const CreateDirectoryBindingCommandSchema = z
  .object({
    rootPath: z.string().min(1).max(4_096),
    confirm: z.literal(true),
  })
  .strict();
export type CreateDirectoryBindingCommand = z.infer<typeof CreateDirectoryBindingCommandSchema>;

export const DirectoryBindingMutationResponseSchema = z
  .object({
    binding: DirectoryBindingViewSchema,
    scan: DirectoryScanViewSchema,
    dataUses: z.array(DataUseOverviewSchema),
  })
  .strict();
export type DirectoryBindingMutationResponse = z.infer<typeof DirectoryBindingMutationResponseSchema>;

export const DirectoryBindingsResponseSchema = z
  .object({
    bindings: z.array(DirectoryBindingViewSchema).max(100),
    nextCursor: z.string().min(1).max(4_096).nullable(),
  })
  .strict();
export type DirectoryBindingsResponse = z.infer<typeof DirectoryBindingsResponseSchema>;

export const RequestDirectoryScanCommandSchema = z
  .object({
    confirm: z.literal(true),
  })
  .strict();
export type RequestDirectoryScanCommand = z.infer<typeof RequestDirectoryScanCommandSchema>;

export const DirectoryScanResponseSchema = z
  .object({
    binding: DirectoryBindingViewSchema,
    scan: DirectoryScanViewSchema,
  })
  .strict();
export type DirectoryScanResponse = z.infer<typeof DirectoryScanResponseSchema>;

export const DirectoryEntryOutcomeSchema = z.enum([
  'UNCHANGED',
  'NEW_COMMITTED',
  'CHANGED_COMMITTED',
  'MOVED_COMMITTED',
  'MISSING_OBSERVED',
  'TERMINAL_UNSUPPORTED',
  'BLOCKING_GAP',
]);

export const DirectoryEntryViewSchema = z
  .object({
    relativePath: z.string().min(1),
    identityQuality: z.enum(['STABLE', 'PATH_SCOPED', 'UNAVAILABLE']),
    byteLength: z.number().int().nonnegative().nullable(),
    contentSha256: z.string().length(64).nullable(),
    sourceId: z.string().min(1).nullable(),
    lastOutcome: DirectoryEntryOutcomeSchema.nullable(),
    lastScanGeneration: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type DirectoryEntryView = z.infer<typeof DirectoryEntryViewSchema>;

export const DirectoryBindingDetailResponseSchema = z
  .object({
    binding: DirectoryBindingViewSchema,
    cursorState: z.enum(['CURRENT', 'STALE_RESTARTED']),
    entries: z.array(DirectoryEntryViewSchema).max(200),
    totalEntries: z.number().int().nonnegative(),
    nextCursor: z.string().min(1).nullable(),
  })
  .strict();
export type DirectoryBindingDetailResponse = z.infer<typeof DirectoryBindingDetailResponseSchema>;

export const RetireDirectoryBindingCommandSchema = z
  .object({
    confirm: z.boolean(),
    expectedDrainSourceCount: z.number().int().nonnegative().optional(),
  })
  .strict();
export type RetireDirectoryBindingCommand = z.infer<typeof RetireDirectoryBindingCommandSchema>;

export const RetireDirectoryBindingResponseSchema = z
  .object({
    executed: z.boolean(),
    binding: DirectoryBindingViewSchema,
    drainSourceCount: z.number().int().nonnegative(),
  })
  .strict();
export type RetireDirectoryBindingResponse = z.infer<typeof RetireDirectoryBindingResponseSchema>;
