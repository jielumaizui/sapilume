import { z } from 'zod';
import {
  CognitionRelationTypeSchema,
  CognitionTypeSchema,
} from '../../../modules/cognition/cognition-domain-contract.js';
import { HIVE_EDGE_OMISSION_REASONS } from '../../../support/read-models/read-model-contract.js';
import { EvidenceCoordinatesSchema } from './sources.js';
import { ReadModelMetaSchema } from './read-model.js';

export const HiveCellSchema = z.object({
  cognitionId: z.string().min(1),
  cognitiveRevisionId: z.string().min(1),
  title: z.string().min(1),
  cognitionType: CognitionTypeSchema,
  axialQ: z.number().int(),
  axialR: z.number().int(),
  tileQ: z.number().int(),
  tileR: z.number().int(),
  layoutVersion: z.number().int().min(1),
}).strict();
export type HiveCell = z.infer<typeof HiveCellSchema>;
export const HiveEdgeSchema = z.object({
  relationId: z.string().min(1),
  cognitionId: z.string().min(1),
  relatedCognitionId: z.string().min(1),
  relation: CognitionRelationTypeSchema,
  axialQ: z.number().int(),
  axialR: z.number().int(),
  relatedAxialQ: z.number().int(),
  relatedAxialR: z.number().int(),
  path: z.array(z.object({ axialQ: z.number().int(), axialR: z.number().int() }).strict()).min(2).max(256).optional(),
}).strict();
export type HiveEdge = z.infer<typeof HiveEdgeSchema>;

export const HiveTileResponseSchema = z.object({
  layoutVersion: z.number().int().min(1),
  cells: z.array(HiveCellSchema).max(1200),
  edges: z.array(HiveEdgeSchema).max(2400),
  edgeWindow: z.object({
    requestedLimit: z.number().int().min(1).max(2400),
    returnedCount: z.number().int().min(0).max(2400),
    hasMore: z.boolean(),
    pathsOmitted: z.boolean(),
    omissionReasons: z.array(z.enum(HIVE_EDGE_OMISSION_REASONS)).max(HIVE_EDGE_OMISSION_REASONS.length),
  }).strict(),
  readModel: ReadModelMetaSchema,
}).strict().superRefine((response, refinement) => {
  if (response.edgeWindow.returnedCount !== response.edges.length) {
    refinement.addIssue({ code: 'custom', message: 'edge window count does not match response edges' });
  }
  if (response.edgeWindow.hasMore && response.edgeWindow.omissionReasons.length === 0) {
    refinement.addIssue({ code: 'custom', message: 'truncated edge window requires an omission reason' });
  }
});
export type HiveTileResponse = z.infer<typeof HiveTileResponseSchema>;
export const CognitionListResponseSchema = z.object({
  rows: z.array(HiveCellSchema).max(100),
  nextCursor: z.string().min(1).nullable(),
  readModel: ReadModelMetaSchema,
}).strict();
export type CognitionListResponse = z.infer<typeof CognitionListResponseSchema>;
export const CognitionDetailResponseSchema = z.object({
  cognitionId: z.string().min(1),
  cognitiveRevisionId: z.string().min(1),
  statement: z.string().min(1),
  type: CognitionTypeSchema,
  applicability: z.object({
    summary: z.string(),
    activities: z.array(z.string()),
    objects: z.array(z.string()),
    toolsTechnologies: z.array(z.string()),
    environments: z.array(z.string()),
    audiences: z.array(z.string()),
  }).strict(),
  allowedInfluence: z.array(z.string().min(1)),
  temporalValidity: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('STANDING') }).strict(),
    z.object({
      kind: z.literal('EFFECTIVE_WINDOW'),
      effectiveFromMs: z.number().int().nonnegative().nullable(),
      expiresAtMs: z.number().int().nonnegative().nullable(),
    }).strict(),
  ]),
  uncertainty: z.number().min(0).max(1),
  assertion: z.enum(['USER_CONFIRMED', 'AUTO_DERIVED', 'SOURCE_ASSERTED_UNVERIFIED']),
  provenanceHealth: z.enum(['HEALTHY', 'DEGRADED', 'MISSING']),
  sourceIds: z.array(z.string().min(1)),
  createdByOperationId: z.string().min(1),
  evidenceRefs: z.array(EvidenceCoordinatesSchema.extend({ sourceId: z.string().min(1) }).strict()),
  contextPackId: z.string().min(1).nullable(),
}).strict();
export type CognitionDetailResponse = z.infer<typeof CognitionDetailResponseSchema>;
