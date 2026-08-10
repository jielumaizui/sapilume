import { z } from 'zod';
import {
  CognitionDetailResponseSchema,
  CognitionListResponseSchema,
  HiveChangesResponseSchema,
  HiveTileResponseSchema,
} from './contracts/hive.js';
import type { VerticalRouteContext } from './route-context.js';

type HiveRouteContext = VerticalRouteContext<
  'cognition' | 'cognitionHiveReadModel' | 'context' | 'readModelMaintenance' | 'readModelStore',
  'requireWebSession' | 'requireProject'
>;

export function registerHiveRoutes(context: HiveRouteContext): void {
  const { app, options, requireWebSession, requireProject, sendError } = context;

  app.get('/api/v1/cognitions', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({
      projectId: z.string().min(1),
      cursor: z.string().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50),
      type: z.string().min(1).optional(),
      scope: z.string().min(1).optional(),
      status: z.literal('active').optional(),
    }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'COGNITION_QUERY_INVALID');
    if (!requireProject(parsed.data.projectId, reply)) return;
    const cognitionQuery = {
      projectId: parsed.data.projectId,
      limit: parsed.data.limit + 1,
      cursor: parsed.data.cursor ?? null,
      cognitionType: parsed.data.type ?? null,
      effectiveScope: parsed.data.scope ?? null,
    };
    let projectedRows = options.cognitionHiveReadModel.list(cognitionQuery);
    const hasCognitionProjection = options.cognitionHiveReadModel.list({
      projectId: parsed.data.projectId,
      limit: 1,
      cursor: null,
      cognitionType: null,
      effectiveScope: null,
    }).length > 0;
    if (projectedRows.length === 0 && !hasCognitionProjection) {
      options.readModelMaintenance.synchronizeForRead(200);
      projectedRows = options.cognitionHiveReadModel.list(cognitionQuery);
    }
    const rows = projectedRows.slice(0, parsed.data.limit);
    return CognitionListResponseSchema.parse({
      projectId: parsed.data.projectId,
      rows,
      nextCursor: projectedRows.length > parsed.data.limit ? rows.at(-1)?.cognitionId ?? null : null,
      readModel: options.readModelStore.status('hive'),
    });
  });

  app.get('/api/v1/cognitions/:cognitionId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ cognitionId: z.string().min(1) }).strict().safeParse(request.params);
    const query = z.object({ projectId: z.string().min(1) }).strict().safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'COGNITION_QUERY_INVALID');
    if (!requireProject(query.data.projectId, reply)) return;
    const detail = options.cognition.inspectCurrentCognition(
      params.data.cognitionId,
      query.data.projectId,
    );
    if (detail === null) return sendError(reply, 404, 'COGNITION_NOT_FOUND');
    return CognitionDetailResponseSchema.parse({
      cognitionId: detail.revision.cognitionId,
      cognitiveRevisionId: detail.revision.revisionId,
      statement: detail.revision.statement,
      type: detail.revision.type,
      effectiveScope: detail.revision.effectiveScope,
      allowedInfluence: [...detail.revision.allowedInfluence],
      sourceIds: [...detail.revision.sourceIds],
      createdByOperationId: detail.createdByOperationId,
      evidenceRefs: detail.basis,
      contextPackId: options.context.latestPackForCognition({
        projectId: query.data.projectId,
        cognitionId: detail.revision.cognitionId,
      }),
    });
  });

  app.get('/api/v1/cognition-hive/tiles', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({
      projectId: z.string().min(1),
      minTileQ: z.coerce.number().int().default(-1),
      maxTileQ: z.coerce.number().int().default(1),
      minTileR: z.coerce.number().int().default(-1),
      maxTileR: z.coerce.number().int().default(1),
      limit: z.coerce.number().int().min(1).max(1200).default(600),
    }).strict().superRefine((query, refinement) => {
      if (query.minTileQ > query.maxTileQ || query.minTileR > query.maxTileR) {
        refinement.addIssue({ code: 'custom', message: 'tile bounds are inverted' });
      }
    }).safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'HIVE_TILE_INVALID');
    if (!requireProject(parsed.data.projectId, reply)) return;
    let tile = options.cognitionHiveReadModel.tile(parsed.data);
    const hasHiveProjection = options.cognitionHiveReadModel.list({
      projectId: parsed.data.projectId,
      limit: 1,
      cursor: null,
      cognitionType: null,
      effectiveScope: null,
    }).length > 0;
    if (tile.cells.length === 0 && !hasHiveProjection) {
      options.readModelMaintenance.synchronizeForRead(200);
      tile = options.cognitionHiveReadModel.tile(parsed.data);
    }
    return HiveTileResponseSchema.parse({
      projectId: parsed.data.projectId,
      ...tile,
      readModel: options.readModelStore.status('hive'),
    });
  });

  app.get('/api/v1/cognition-hive/changes', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({
      projectId: z.string().min(1),
      watermark: z.coerce.number().int().min(0).default(0),
    }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'HIVE_CHANGE_INVALID');
    if (!requireProject(parsed.data.projectId, reply)) return;
    const changes = options.cognitionHiveReadModel.changes(
      parsed.data.projectId,
      parsed.data.watermark,
    );
    return HiveChangesResponseSchema.parse({
      projectId: parsed.data.projectId,
      ...changes,
      readModel: options.readModelStore.status('hive'),
    });
  });

}
