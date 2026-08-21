import { z } from 'zod';

/** The bounded summary schema shared by session bootstrap and the diagnostic registry. */
export const DiagnosticsSummaryFactsSchema = z
  .object({
    coreVersion: z.string().min(1),
    pendingJobs: z.number().int().nonnegative(),
    failedJobs: z.number().int().nonnegative(),
    cognition: z
      .object({
        pendingOperations: z.number().int().nonnegative(),
        processingOperations: z.number().int().nonnegative(),
        failedOperations: z.number().int().nonnegative(),
        openTails: z.number().int().nonnegative(),
        conflictOperations: z.number().int().nonnegative(),
        technical: z
          .object({
            processorVersion: z.string().min(1),
            coveredSegments: z.number().int().nonnegative(),
            holeSegments: z.number().int().nonnegative(),
            lexicalPendingReceipts: z.number().int().nonnegative(),
            lexicalFailedReceipts: z.number().int().nonnegative(),
            lexicalWatermarkSeq: z.number().int().nonnegative(),
            semanticRelations: z.number().int().nonnegative(),
          })
          .strict(),
      })
      .strict(),
    recentActivity: z
      .array(
        z
          .object({
            entryId: z.string().min(1),
            kind: z.string().min(1),
            summary: z.string(),
            createdAtMs: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(5),
  })
  .strict();

export type DiagnosticsSummaryFacts = z.infer<typeof DiagnosticsSummaryFactsSchema>;
