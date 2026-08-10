import { z } from 'zod';
import {
  CognitionDetailResponseSchema,
  CognitionListResponseSchema,
  HiveChangesResponseSchema,
  HiveTileResponseSchema,
} from './contracts/hive.js';
import type { VerticalRouteContext } from './route-context.js';

type HiveRouteContext = VerticalRouteContext<
  'cognition' | 'cognitionHiveReadModel' | 'context' | 'readModelStore',
  'requireWebSession'
>;

export function registerHiveRoutes(context: HiveRouteContext): void {
  const { app, options, requireWebSession, sendError } = context;

  app.get('/api/v1/cognitions', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({
      cursor: z.string().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50),
      type: z.string().min(1).optional(),
    }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'COGNITION_QUERY_INVALID');
    const projectedRows = options.cognitionHiveReadModel.list({
      limit: parsed.data.limit + 1,
      cursor: parsed.data.cursor ?? null,
      cognitionType: parsed.data.type ?? null,
    });
    const rows = projectedRows.slice(0, parsed.data.limit);
    return CognitionListResponseSchema.parse({
      rows,
      nextCursor: projectedRows.length > parsed.data.limit ? rows.at(-1)?.cognitionId ?? null : null,
      readModel: options.readModelStore.status('hive'),
    });
  });

  app.get('/api/v1/cognitions/:cognitionId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ cognitionId: z.string().min(1) }).strict().safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'COGNITION_QUERY_INVALID');
    const detail = options.cognition.inspectCurrentCognition(params.data.cognitionId);
    if (detail === null) return sendError(reply, 404, 'COGNITION_NOT_FOUND');
    return CognitionDetailResponseSchema.parse({
      cognitionId: detail.revision.cognitionId,
      cognitiveRevisionId: detail.revision.revisionId,
      statement: detail.revision.statement,
      type: detail.revision.type,
      applicability: detail.revision.applicability,
      allowedInfluence: [...detail.revision.allowedInfluence],
      temporalValidity: detail.revision.temporalValidity,
      uncertainty: detail.revision.uncertainty,
      assertion: detail.revision.assertion,
      provenanceHealth: detail.revision.provenanceHealth,
      sourceIds: [...detail.revision.sourceIds],
      createdByOperationId: detail.createdByOperationId,
      evidenceRefs: detail.basis,
      contextPackId: options.context.latestPackForCognition(detail.revision.cognitionId),
    });
  });

  app.get('/api/v1/cognition-hive/tiles', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({
      minTileQ: z.coerce.number().int().default(-1),
      maxTileQ: z.coerce.number().int().default(1),
      minTileR: z.coerce.number().int().default(-1),
      maxTileR: z.coerce.number().int().default(1),
      limit: z.coerce.number().int().min(1).max(1200).default(600),
      edgeLimit: z.coerce.number().int().min(1).max(2400).default(1200),
    }).strict().superRefine((query, refinement) => {
      if (query.minTileQ > query.maxTileQ || query.minTileR > query.maxTileR) {
        refinement.addIssue({ code: 'custom', message: 'tile bounds are inverted' });
      }
    }).safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'HIVE_TILE_INVALID');
    return HiveTileResponseSchema.parse({
      ...options.cognitionHiveReadModel.tile(parsed.data),
      readModel: options.readModelStore.status('hive'),
    });
  });

  app.get('/api/v1/cognition-hive/changes', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({
      watermark: z.coerce.number().int().min(0).default(0),
    }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'HIVE_CHANGE_INVALID');
    return HiveChangesResponseSchema.parse({
      ...options.cognitionHiveReadModel.changes(parsed.data.watermark),
      readModel: options.readModelStore.status('hive'),
    });
  });
}
