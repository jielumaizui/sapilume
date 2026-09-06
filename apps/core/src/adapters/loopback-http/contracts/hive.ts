import { z } from 'zod';
import { CognitionRelationTypeSchema, CognitionTypeSchema } from '../../../modules/cognition/cognition-domain-contract.js';
import { COGNITION_QUALITY_FINDING_KINDS, COGNITION_QUALITY_OBJECT_KINDS } from '../../../modules/cognition/cognition-quality-contract.js';
import { COGNITION_MOC_CURSOR_MAX_CHARS, COGNITION_MOC_PAGE_LIMIT_MAX, HIVE_EDGE_OMISSION_REASONS } from '../../../support/read-models/read-model-contract.js';
import { ReadModelMetaSchema } from './read-model.js';
import { EvidenceCoordinatesSchema } from './sources.js';

export const COGNITION_LIST_ROUTE = '/api/v1/cognitions' as const;
export const COGNITION_HIVE_TILE_ROUTE = '/api/v1/cognition-hive/tiles' as const;

export const HiveCellSchema = z
  .object({
    cognitionId: z.string().min(1),
    cognitiveRevisionId: z.string().min(1),
    title: z.string().min(1),
    cognitionType: CognitionTypeSchema,
    axialQ: z.number().int(),
    axialR: z.number().int(),
    tileQ: z.number().int(),
    tileR: z.number().int(),
    layoutVersion: z.number().int().min(1),
    freshnessStatus: z.enum(['FRESH', 'REVIEW_SCHEDULED', 'NEEDS_ATTENTION', 'EXPIRED']),
    qualityFindingCount: z.number().int().nonnegative(),
  })
  .strict();
export type HiveCell = z.infer<typeof HiveCellSchema>;
export const HiveEdgeSchema = z
  .object({
    relationId: z.string().min(1),
    cognitionId: z.string().min(1),
    relatedCognitionId: z.string().min(1),
    relation: CognitionRelationTypeSchema,
    axialQ: z.number().int(),
    axialR: z.number().int(),
    relatedAxialQ: z.number().int(),
    relatedAxialR: z.number().int(),
    path: z
      .array(z.object({ axialQ: z.number().int(), axialR: z.number().int() }).strict())
      .min(2)
      .max(256)
      .optional(),
  })
  .strict();
export type HiveEdge = z.infer<typeof HiveEdgeSchema>;

export const HiveTileResponseSchema = z
  .object({
    layoutVersion: z.number().int().min(1),
    cells: z.array(HiveCellSchema).max(1200),
    edges: z.array(HiveEdgeSchema).max(2400),
    edgeWindow: z
      .object({
        requestedLimit: z.number().int().min(1).max(2400),
        returnedCount: z.number().int().min(0).max(2400),
        hasMore: z.boolean(),
        pathsOmitted: z.boolean(),
        omissionReasons: z.array(z.enum(HIVE_EDGE_OMISSION_REASONS)).max(HIVE_EDGE_OMISSION_REASONS.length),
      })
      .strict(),
    readModel: ReadModelMetaSchema,
  })
  .strict()
  .superRefine((response, refinement) => {
    if (response.edgeWindow.returnedCount !== response.edges.length) {
      refinement.addIssue({ code: 'custom', message: 'edge window count does not match response edges' });
    }
    if (response.edgeWindow.hasMore && response.edgeWindow.omissionReasons.length === 0) {
      refinement.addIssue({ code: 'custom', message: 'truncated edge window requires an omission reason' });
    }
  });
export type HiveTileResponse = z.infer<typeof HiveTileResponseSchema>;
export const CognitionListResponseSchema = z
  .object({
    rows: z.array(HiveCellSchema).max(100),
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
    type: CognitionTypeSchema,
    applicability: z
      .object({
        summary: z.string(),
        activities: z.array(z.string()),
        objects: z.array(z.string()),
        toolsTechnologies: z.array(z.string()),
        environments: z.array(z.string()),
        audiences: z.array(z.string()),
      })
      .strict(),
    allowedInfluence: z.array(z.string().min(1)),
    temporalValidity: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('STANDING') }).strict(),
      z
        .object({
          kind: z.literal('EFFECTIVE_WINDOW'),
          effectiveFromMs: z.number().int().nonnegative().nullable(),
          expiresAtMs: z.number().int().nonnegative().nullable(),
        })
        .strict(),
    ]),
    uncertainty: z.number().min(0).max(1),
    assertion: z.enum(['USER_CONFIRMED', 'AUTO_DERIVED', 'SOURCE_ASSERTED_UNVERIFIED']),
    provenanceHealth: z.enum(['HEALTHY', 'DEGRADED', 'MISSING']),
    sourceIds: z.array(z.string().min(1)),
    createdByOperationId: z.string().min(1).nullable(),
    evidenceRefs: z.array(EvidenceCoordinatesSchema.extend({ sourceId: z.string().min(1) }).strict()),
    contextPackId: z.string().min(1).nullable(),
    quality: z
      .object({
        freshness: z.enum(['FRESH', 'REVIEW_SCHEDULED', 'NEEDS_ATTENTION', 'EXPIRED']),
        findings: z
          .array(
            z
              .object({
                findingKey: z.string().length(64),
                version: z.number().int().min(1),
                kind: z.enum(COGNITION_QUALITY_FINDING_KINDS),
                objectKind: z.enum(COGNITION_QUALITY_OBJECT_KINDS),
                objectId: z.string().min(1),
                cognitionIds: z.array(z.string().min(1)).max(8),
                status: z.enum(['OPEN', 'RESOLVED']),
                activeFromMs: z.number().int().nonnegative(),
                conditionDigest: z.string().length(64),
                detail: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
                evaluatedAtMs: z.number().int().nonnegative(),
              })
              .strict(),
          )
          .max(100),
        findingCount: z.number().int().nonnegative(),
        findingsTruncated: z.boolean(),
        evaluatedAtMs: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();
export type CognitionDetailResponse = z.infer<typeof CognitionDetailResponseSchema>;

const CognitionMocNodeSchema = z
  .object({
    nodeKind: z.enum(['TOPIC', 'COLLECTION']),
    nodeId: z.string().min(1),
    displayName: z.string().min(1),
    state: z.string().min(1).nullable(),
    directCognitionCount: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();
const MocCursorSchema = z.string().min(1).max(COGNITION_MOC_CURSOR_MAX_CHARS).nullable();

export const CognitionMocNodesResponseSchema = z
  .object({
    nodes: z.array(CognitionMocNodeSchema).max(COGNITION_MOC_PAGE_LIMIT_MAX),
    nextCursor: MocCursorSchema,
    readModel: ReadModelMetaSchema,
  })
  .strict();
export type CognitionMocNodesResponse = z.infer<typeof CognitionMocNodesResponseSchema>;

export const CognitionMocNodeDetailResponseSchema = z
  .object({
    node: CognitionMocNodeSchema,
    memberships: z
      .object({
        rows: z
          .array(
            z
              .object({
                cognitionId: z.string().min(1),
                title: z.string().min(1),
                cognitionType: CognitionTypeSchema,
                freshnessStatus: z.enum(['FRESH', 'REVIEW_SCHEDULED', 'NEEDS_ATTENTION', 'EXPIRED']),
              })
              .strict(),
          )
          .max(COGNITION_MOC_PAGE_LIMIT_MAX),
        nextCursor: MocCursorSchema,
      })
      .strict(),
    collectionRelations: z
      .object({
        rows: z
          .array(
            z
              .object({
                direction: z.enum(['PARENT', 'CHILD']),
                collectionId: z.string().min(1),
                displayName: z.string().min(1),
              })
              .strict(),
          )
          .max(COGNITION_MOC_PAGE_LIMIT_MAX),
        nextCursor: MocCursorSchema,
      })
      .strict(),
    readModel: ReadModelMetaSchema,
  })
  .strict();
export type CognitionMocNodeDetailResponse = z.infer<typeof CognitionMocNodeDetailResponseSchema>;
