import { z } from 'zod';

const CheckpointOrdinal = z.union([z.literal(3), z.literal(6), z.literal(9)]);

/** Browser-safe projection contract; canonical summary hashing stays in Cognition. */
export const JudgmentEvidenceProgressSchema = z
  .object({
    distinctSituationCount: z.number().int().nonnegative(),
    handoffOnlyCount: z.number().int().nonnegative(),
    renderedCount: z.number().int().nonnegative(),
    nextCheckpointOrdinal: z.union([z.literal(2), CheckpointOrdinal]).nullable(),
    checkpoints: z.array(
      z
        .object({
          ordinal: z.union([z.literal(2), CheckpointOrdinal]),
          result: z.enum([
            'PRECHECK_RECORDED',
            'NO_MATERIAL_EVIDENCE_CHANGE',
            'PUBLIC_QUERY_APPROVAL_REQUIRED',
            'SEARCH_PLANNED',
            'SEARCH_EXHAUSTED_UNRESOLVED',
          ]),
          summary: z
            .object({
              positiveCount: z.number().int().nonnegative(),
              negativeCount: z.number().int().nonnegative(),
              unknownCount: z.number().int().nonnegative(),
              coverageBitmap: z.array(z.enum(['COVERED', 'PARTIAL', 'UNKNOWN'])),
            })
            .strict()
            .nullable(),
          publicQuery: z
            .object({
              state: z.enum(['AWAITING_CONFIRMATION', 'PREPARED']),
              checkpointId: z.string().uuid(),
              gapId: z.string().uuid(),
              gapGeneration: z.number().int().positive(),
              requirementOrdinal: z.number().int().nonnegative(),
            })
            .strict()
            .nullable(),
        })
        .strict(),
    ),
  })
  .strict();
export type JudgmentEvidenceProgress = z.infer<typeof JudgmentEvidenceProgressSchema>;
