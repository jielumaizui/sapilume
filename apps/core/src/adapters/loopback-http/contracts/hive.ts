import { z } from 'zod';
import { EvidenceCoordinatesSchema, ReadModelMetaSchema, evidenceRangeIsValid } from './sources.js';

export const HiveCellSchema = z
  .object({
    cognitionId: z.string().min(1),
    cognitiveRevisionId: z.string().min(1),
    projectId: z.string().min(1),
    title: z.string().min(1),
    cognitionType: z.string().min(1),
    effectiveScope: z.string().min(1),
    axialQ: z.number().int(),
    axialR: z.number().int(),
    tileQ: z.number().int(),
    tileR: z.number().int(),
    layoutVersion: z.number().int().min(1),
  })
  .strict();
export type HiveCell = z.infer<typeof HiveCellSchema>;

export const HiveEdgeSchema = z
  .object({
    cognitionId: z.string().min(1),
    relatedCognitionId: z.string().min(1),
    relation: z.enum(['NARROWS', 'CONTRADICTS']),
    relatedAxialQ: z.number().int().optional(),
    relatedAxialR: z.number().int().optional(),
    path: z.array(z.object({
      axialQ: z.number().int(),
      axialR: z.number().int(),
    }).strict()).min(2).optional(),
  })
  .strict();
export type HiveEdge = z.infer<typeof HiveEdgeSchema>;

export const HiveTileResponseSchema = z
  .object({
    projectId: z.string().min(1),
    layoutVersion: z.number().int().min(1),
    cells: z.array(HiveCellSchema).max(1200),
    edges: z.array(HiveEdgeSchema),
    readModel: ReadModelMetaSchema,
  })
  .strict();
export type HiveTileResponse = z.infer<typeof HiveTileResponseSchema>;

export const HiveChangesResponseSchema = z
  .object({
    projectId: z.string().min(1),
    watermark: z.number().int().nonnegative(),
    changes: z.array(z.object({
      kind: z.enum(['upsert', 'delete']),
      cognitionId: z.string().min(1),
      cell: HiveCellSchema.nullable(),
    }).strict()),
    readModel: ReadModelMetaSchema,
  })
  .strict();
export type HiveChangesResponse = z.infer<typeof HiveChangesResponseSchema>;

export const CognitionListResponseSchema = z
  .object({
    projectId: z.string().min(1),
    rows: z.array(HiveCellSchema),
    nextCursor: z.string().min(1).nullable(),
    readModel: ReadModelMetaSchema,
  })
  .strict();
export type CognitionListResponse = z.infer<typeof CognitionListResponseSchema>;

export const CognitionDetailResponseSchema = z
  .object({
    cognitionId: z.string().min(1),
    cognitiveRevisionId: z.string().min(1),
    statement: z.string().min(1),
    type: z.string().min(1),
    effectiveScope: z.string().min(1),
    allowedInfluence: z.array(z.string().min(1)),
    sourceIds: z.array(z.string().min(1)),
    createdByOperationId: z.string().min(1),
    evidenceRefs: z.array(EvidenceCoordinatesSchema.extend({
      sourceId: z.string().min(1),
    }).strict().refine(evidenceRangeIsValid, { message: 'evidence byte range is invalid' })),
    /** Newest Pack containing a persisted decision for this Cognition. */
    contextPackId: z.string().min(1).nullable(),
  })
  .strict();
export type CognitionDetailResponse = z.infer<typeof CognitionDetailResponseSchema>;
