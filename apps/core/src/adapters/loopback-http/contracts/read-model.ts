import { z } from 'zod';

/** Support-owned readiness of one rebuildable global reading surface. */
export const ReadModelMetaSchema = z.object({
  schemaVersion: z.literal(1),
  ownerWatermark: z.number().int().nonnegative(),
  readiness: z.enum(['CURRENT', 'UPDATING', 'DEGRADED', 'FAILED']),
  backlogCount: z.number().int().nonnegative(),
  lastErrorCode: z.string().min(1).nullable(),
}).strict();
export type ReadModelMeta = z.infer<typeof ReadModelMetaSchema>;
