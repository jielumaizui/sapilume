import { z } from 'zod';

/**
 * Human-readable export wire contract (P2-01E Part 2). The browser only ever
 * sees counts, byte estimates, the cut digest and ids — never exported
 * content; the published files themselves are the content surface.
 */
export const ExportPreviewCommandSchema = z
  .object({
    requestId: z.string().min(1).max(200),
    includeEvidence: z.boolean(),
  })
  .strict();
export type ExportPreviewCommand = z.infer<typeof ExportPreviewCommandSchema>;

export const ExportPreviewViewSchema = z
  .object({
    previewId: z.string().min(1),
    requestId: z.string().min(1),
    includeEvidence: z.boolean(),
    cognitionCount: z.number().int().nonnegative(),
    evidenceSpanCount: z.number().int().nonnegative(),
    estimatedBytes: z.number().int().nonnegative(),
    cutDigest: z.string().regex(/^[a-f0-9]{64}$/),
    status: z.enum(['ACTIVE', 'CONFIRMED', 'EXPIRED']),
    createdAtMs: z.number().int().nonnegative(),
    expiresAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type ExportPreviewView = z.infer<typeof ExportPreviewViewSchema>;

export const ExportPreviewResponseSchema = z
  .object({ preview: ExportPreviewViewSchema })
  .strict();
export type ExportPreviewResponse = z.infer<typeof ExportPreviewResponseSchema>;

export const ExportStartCommandSchema = z
  .object({
    previewRequestId: z.string().min(1).max(200),
    destinationPath: z.string().min(1).max(4_096).optional(),
  })
  .strict();
export type ExportStartCommand = z.infer<typeof ExportStartCommandSchema>;

export const ExportOperationStatusSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('IDLE') }).strict(),
  z
    .object({
      state: z.literal('RUNNING'),
      phase: z.enum(['ENUMERATE', 'WRITE', 'VERIFY', 'PUBLISH']),
      processedFiles: z.number().int().nonnegative(),
      totalFiles: z.number().int().nonnegative().nullable(),
      exportOperationId: z.string().min(1),
      startedAtMs: z.number().int().nonnegative(),
      updatedAtMs: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      state: z.literal('COMPLETED'),
      exportOperationId: z.string().min(1),
      path: z.string().min(1),
      cognitionCount: z.number().int().nonnegative(),
      evidenceSpanCount: z.number().int().nonnegative(),
      sizeBytes: z.number().int().nonnegative(),
      finishedAtMs: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      state: z.literal('FAILED'),
      exportOperationId: z.string().min(1),
      code: z.string().min(1),
      finishedAtMs: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      state: z.literal('CANCELLED'),
      exportOperationId: z.string().min(1),
      finishedAtMs: z.number().int().nonnegative(),
    })
    .strict(),
]);
export type ExportOperationStatusView = z.infer<typeof ExportOperationStatusSchema>;

export const ExportStatusResponseSchema = z
  .object({ status: ExportOperationStatusSchema })
  .strict();
export type ExportStatusResponse = z.infer<typeof ExportStatusResponseSchema>;
