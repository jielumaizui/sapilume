import { z } from 'zod';
import { EvidenceCoordinatesSchema } from './sources.js';
import { ReadModelMetaSchema } from './read-model.js';

const CognitionTypeSchema = z.enum([
  'UserPreference',
  'UserDirective',
  'UserDecision',
  'UserBelief',
  'WorldClaim',
  'OperationalLearning',
  'ProcedureHypothesis',
]);
const RelationTypeSchema = z.enum([
  'SUPPORTS',
  'CONTRADICTS',
  'REFINES',
  'NARROWS',
  'SUPERSEDES',
  'APPLIES_TO',
  'RELATED',
]);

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
  relation: RelationTypeSchema,
  relatedAxialQ: z.number().int().optional(),
  relatedAxialR: z.number().int().optional(),
  path: z.array(z.object({ axialQ: z.number().int(), axialR: z.number().int() }).strict()).min(2).max(512).optional(),
}).strict();
export type HiveEdge = z.infer<typeof HiveEdgeSchema>;

export const HiveTileResponseSchema = z.object({
  layoutVersion: z.number().int().min(1),
  cells: z.array(HiveCellSchema).max(1200),
  edges: z.array(HiveEdgeSchema).max(2400),
  readModel: ReadModelMetaSchema,
}).strict();
export type HiveTileResponse = z.infer<typeof HiveTileResponseSchema>;
export const HiveChangesResponseSchema = z.object({
  watermark: z.number().int().nonnegative(),
  changes: z.array(z.object({
    kind: z.enum(['upsert', 'delete']),
    cognitionId: z.string().min(1),
    cell: HiveCellSchema.nullable(),
  }).strict()).max(500),
  readModel: ReadModelMetaSchema,
}).strict();
export type HiveChangesResponse = z.infer<typeof HiveChangesResponseSchema>;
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
