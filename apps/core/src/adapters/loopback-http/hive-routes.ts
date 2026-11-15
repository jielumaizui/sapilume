import { z } from 'zod';
import { CognitionMocCursorInvalid } from '../../support/read-models/cognition-moc-read-model.js';
import {
  COGNITION_MOC_CURSOR_MAX_CHARS,
  COGNITION_MOC_PAGE_LIMIT_MAX,
  type HiveTile,
  type ReadModelStatus,
} from '../../support/read-models/read-model-contract.js';
import {
  COGNITION_HIVE_TILE_ROUTE,
  COGNITION_LIST_ROUTE,
  CognitionDetailResponseSchema,
  CognitionListResponseSchema,
  CognitionMocNodeDetailResponseSchema,
  CognitionMocNodesResponseSchema,
  type HiveTileResponse,
} from './contracts/hive.js';
import type { VerticalRouteContext } from './route-context.js';

type HiveRouteContext = VerticalRouteContext<
  'cognition' | 'judgmentStandards' | 'cognitionQuality' | 'cognitionHiveReadModel' | 'queryHiveTile' | 'cognitionMocReadModel' | 'context' | 'readModelStatus',
  'requireWebSession'
>;

const HIVE_RESPONSE_BYTE_LIMIT = 2 * 1024 * 1024;

/** The wire owner serializes once so the byte budget is the actual HTTP body. */
export function encodeHiveTileResponse(tile: HiveTile, readModel: ReadModelStatus, byteLimit = HIVE_RESPONSE_BYTE_LIMIT): string | null {
  const responseFor = (edgeCount: number, byteTrimmed: boolean): HiveTileResponse => {
    const edges = tile.edges.slice(0, edgeCount);
    const omissionReasons = byteTrimmed
      ? [...new Set([...tile.edgeWindow.omissionReasons, 'RESPONSE_BYTE_BUDGET' as const])]
      : [...tile.edgeWindow.omissionReasons];
    return {
      layoutVersion: tile.layoutVersion,
      cells: [...tile.cells],
      edges: edges.map(({ path, ...edge }) => ({
        ...edge,
        ...(path === undefined ? {} : { path: path.map((point) => ({ ...point })) }),
      })),
      edgeWindow: {
        ...tile.edgeWindow,
        returnedCount: edges.length,
        hasMore: tile.edgeWindow.hasMore || edges.length < tile.edges.length,
        omissionReasons,
      },
      readModel,
    };
  };
  const encode = (edgeCount: number, byteTrimmed: boolean) => JSON.stringify(responseFor(edgeCount, byteTrimmed));
  const complete = encode(tile.edges.length, false);
  if (Buffer.byteLength(complete) <= byteLimit) return complete;

  let low = 0;
  let high = tile.edges.length - 1;
  let fittedEdgeCount: number | null = null;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = encode(middle, true);
    if (Buffer.byteLength(candidate) <= byteLimit) {
      fittedEdgeCount = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  if (fittedEdgeCount === null) return null;
  const fitted = encode(fittedEdgeCount, true);
  return Buffer.byteLength(fitted) <= byteLimit ? fitted : null;
}

export function registerHiveRoutes(context: HiveRouteContext): void {
  const { app, options, requireWebSession, sendError } = context;

  app.get(COGNITION_LIST_ROUTE, async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z
      .object({
        cursor: z.string().min(1).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(50),
        type: z.string().min(1).optional(),
      })
      .strict()
      .safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'COGNITION_QUERY_INVALID');
    const projectedRows = options.cognitionHiveReadModel.list({
      limit: parsed.data.limit + 1,
      cursor: parsed.data.cursor ?? null,
      cognitionType: parsed.data.type ?? null,
    });
    const rows = projectedRows.slice(0, parsed.data.limit);
    return CognitionListResponseSchema.parse({
      rows,
      nextCursor: projectedRows.length > parsed.data.limit ? (rows.at(-1)?.cognitionId ?? null) : null,
      readModel: options.readModelStatus.status('hive'),
    });
  });

  app.get('/api/v1/cognitions/:cognitionId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ cognitionId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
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
      quality: options.cognitionQuality.inspectCognition(detail.revision.cognitionId),
      judgmentStandard: options.judgmentStandards.read(detail.revision.cognitionId),
    });
  });

  app.get(COGNITION_HIVE_TILE_ROUTE, async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z
      .object({
        minTileQ: z.coerce.number().int().default(-1),
        maxTileQ: z.coerce.number().int().default(1),
        minTileR: z.coerce.number().int().default(-1),
        maxTileR: z.coerce.number().int().default(1),
        limit: z.coerce.number().int().min(1).max(1200).default(600),
        edgeLimit: z.coerce.number().int().min(1).max(2400).default(1200),
      })
      .strict()
      .superRefine((query, refinement) => {
        if (query.minTileQ > query.maxTileQ || query.minTileR > query.maxTileR) {
          refinement.addIssue({ code: 'custom', message: 'tile bounds are inverted' });
        }
      })
      .safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'HIVE_TILE_INVALID');
    const result = options.queryHiveTile(parsed.data);
    const encoded = encodeHiveTileResponse(result.tile, result.readModel);
    if (encoded === null) return sendError(reply, 503, 'HIVE_TILE_RESPONSE_BUDGET_EXHAUSTED');
    return reply.type('application/json; charset=utf-8').send(encoded);
  });

  app.get('/api/v1/cognition-hive/moc', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z
      .object({
        cursor: z.string().min(1).max(COGNITION_MOC_CURSOR_MAX_CHARS).optional(),
        limit: z.coerce.number().int().min(1).max(COGNITION_MOC_PAGE_LIMIT_MAX).default(50),
      })
      .strict()
      .safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'HIVE_MOC_QUERY_INVALID');
    try {
      return CognitionMocNodesResponseSchema.parse({
        ...options.cognitionMocReadModel.nodes({
          cursor: parsed.data.cursor ?? null,
          limit: parsed.data.limit,
        }),
        readModel: options.readModelStatus.status('hive'),
      });
    } catch (error) {
      if (error instanceof CognitionMocCursorInvalid) {
        return sendError(reply, 400, 'HIVE_MOC_CURSOR_INVALID');
      }
      throw error;
    }
  });

  app.get('/api/v1/cognition-hive/moc/:nodeKind/:nodeId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({
        nodeKind: z.enum(['TOPIC', 'COLLECTION']),
        nodeId: z.string().min(1),
      })
      .strict()
      .safeParse(request.params);
    const query = z
      .object({
        membershipCursor: z.string().min(1).max(COGNITION_MOC_CURSOR_MAX_CHARS).optional(),
        collectionRelationCursor: z.string().min(1).max(COGNITION_MOC_CURSOR_MAX_CHARS).optional(),
        limit: z.coerce.number().int().min(1).max(COGNITION_MOC_PAGE_LIMIT_MAX).default(50),
      })
      .strict()
      .safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'HIVE_MOC_QUERY_INVALID');
    try {
      const detail = options.cognitionMocReadModel.detail({
        ...params.data,
        limit: query.data.limit,
        membershipCursor: query.data.membershipCursor ?? null,
        collectionRelationCursor: query.data.collectionRelationCursor ?? null,
      });
      if (detail === null) return sendError(reply, 404, 'HIVE_MOC_NODE_NOT_FOUND');
      return CognitionMocNodeDetailResponseSchema.parse({
        ...detail,
        readModel: options.readModelStatus.status('hive'),
      });
    } catch (error) {
      if (error instanceof CognitionMocCursorInvalid) {
        return sendError(reply, 400, 'HIVE_MOC_CURSOR_INVALID');
      }
      throw error;
    }
  });
}
