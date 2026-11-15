import { z } from 'zod';
import { PORTABLE_ARCHIVE_MAX_BYTES, PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS } from '../../../modules/data-lifecycle/portable-archive-limits.js';
import { isPortableArchivePassphrase } from '../../../modules/data-lifecycle/portable-archive-passphrase.js';

const PortableArchiveOwnerSchema = z.enum(['user-control', 'data-lifecycle', 'source-evidence', 'cognition']);

const PortableArchiveStateSchema = z.enum([
  'REQUESTED',
  'PREPARING_CUT',
  'CUT_READY',
  'ENCRYPTING',
  'VERIFYING',
  'PUBLISH_INTENT',
  'PUBLISHING',
  'COMPLETED',
  'CANCELLED',
  'FAILED',
  'EXPIRED',
  'CLEANUP_PENDING',
]);

const PortableArchiveCleanupStateSchema = z.enum(['PENDING', 'RELEASED', 'CLEANUP_PENDING']);

export const PortableArchivePreviewCommandSchema = z.object({}).strict();
export type PortableArchivePreviewCommand = z.infer<typeof PortableArchivePreviewCommandSchema>;

export const PortableArchivePreviewSchema = z
  .object({
    operationId: z.string().uuid(),
    format: z.literal('SAPPA01'),
    formatVersion: z.literal(1),
    cutCreatedAtMs: z.number().int().nonnegative(),
    cutDigest: z.string().regex(/^[a-f0-9]{64}$/),
    expiresAtMs: z.number().int().nonnegative(),
    totalItems: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative(),
    contentFileCount: z.number().int().nonnegative(),
    owners: z
      .array(
        z
          .object({
            ownerId: PortableArchiveOwnerSchema,
            recordCount: z.number().int().nonnegative(),
            contentRefCount: z.number().int().nonnegative(),
            logicalBytes: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .length(4),
    exclusions: z
      .object({
        agentNativeState: z.literal('EXCLUDED'),
        credentials: z.literal('EXCLUDED'),
        derivedState: z.literal('REBUILD'),
        deviceLocalState: z.literal('EXCLUDED'),
        localModelArtifacts: z.literal('ABSENT_BY_DESIGN'),
      })
      .strict(),
    limits: z
      .object({
        logicalItemMax: z.literal(PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS),
        archiveMaxBytes: z.literal(PORTABLE_ARCHIVE_MAX_BYTES),
      })
      .strict(),
  })
  .strict();
export type PortableArchivePreview = z.infer<typeof PortableArchivePreviewSchema>;

export const PortableArchivePreviewResponseSchema = z
  .object({
    preview: PortableArchivePreviewSchema,
  })
  .strict();
export type PortableArchivePreviewResponse = z.infer<typeof PortableArchivePreviewResponseSchema>;

export const PortableArchiveStartCommandSchema = z
  .object({
    passphrase: z.string().refine(isPortableArchivePassphrase),
    destinationPath: z.string().min(1).max(4_096),
  })
  .strict();
export type PortableArchiveStartCommand = z.infer<typeof PortableArchiveStartCommandSchema>;

export const PortableArchiveOperationParamsSchema = z
  .object({
    operationId: z.string().uuid(),
  })
  .strict();
export type PortableArchiveOperationParams = z.infer<typeof PortableArchiveOperationParamsSchema>;

export const PortableArchiveStatusSchema = z
  .object({
    operationId: z.string().uuid(),
    cutDigest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    state: PortableArchiveStateSchema,
    completedItems: z.number().int().nonnegative(),
    totalItems: z.number().int().nonnegative(),
    completedBytes: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative(),
    cleanupState: PortableArchiveCleanupStateSchema,
    failureCode: z.string().min(1).max(128).nullable(),
    createdAtMs: z.number().int().nonnegative(),
    expiresAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
    completedAtMs: z.number().int().nonnegative().nullable(),
    archive: z
      .object({
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        bytes: z.number().int().nonnegative(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type PortableArchiveStatus = z.infer<typeof PortableArchiveStatusSchema>;

export const PortableArchiveStatusResponseSchema = z
  .object({
    status: PortableArchiveStatusSchema,
  })
  .strict();
export type PortableArchiveStatusResponse = z.infer<typeof PortableArchiveStatusResponseSchema>;

export const PortableArchiveCurrentResponseSchema = z.object({ status: PortableArchiveStatusSchema.nullable() }).strict();
export type PortableArchiveCurrentResponse = z.infer<typeof PortableArchiveCurrentResponseSchema>;
