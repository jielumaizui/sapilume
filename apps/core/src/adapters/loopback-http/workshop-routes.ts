import { z } from 'zod';
import {
  BrowserCognitionCommandRequestSchema,
  BrowserCognitionCommandResponseSchema,
  CognitionDeliveryExceptionRequestSchema,
  CognitionOrganizationCreateRequestSchema,
  CognitionOrganizationResponseSchema,
  CognitionOrganizationNameRequestSchema,
  CognitionTopicSchema,
  CognitionCollectionSchema,
  CognitionOrganizationMutationResponseSchema,
  CognitionOrganizationCatalogResponseSchema,
  WorkshopDetailResponseSchema,
  WorkshopQualityFindingResponseSchema,
  WorkshopResponseSchema,
} from './contracts/workshop.js';
import type { VerticalRouteContext } from './route-context.js';
import {
  CognitionCommandInvalid,
  CognitionCommandReplayConflict,
  CognitionTargetBusy,
  CognitionOperationStateSchema,
} from '../../modules/cognition/cognition-contract.js';
import {
  COGNITION_ORGANIZATION_CURSOR_MAX_CHARS,
  COGNITION_ORGANIZATION_PAGE_DEFAULT,
  COGNITION_ORGANIZATION_PAGE_MAX,
  CognitionOrganizationConflict,
  CognitionOrganizationInvalid,
} from '../../modules/cognition/cognition-organization-contract.js';
import { CognitionOrganizationCursorInvalid } from '../../modules/cognition/cognition-organization.js';
import { CognitionWorkshopCursorInvalid } from '../../modules/cognition/cognition-workshop.js';
import {
  COGNITION_WORKSHOP_PAGE_DEFAULT,
  COGNITION_WORKSHOP_PAGE_MAX,
  COGNITION_WORKSHOP_CURSOR_MAX_CHARS,
  COGNITION_WORKSHOP_CURSOR_MAX_DECODED_BYTES,
  COGNITION_WORKSHOP_ID_MAX_CHARS,
} from '../../modules/cognition/cognition-workshop-contract.js';

const workshopCursorSchema = z
  .object({
    version: z.literal(1),
    snapshotHighRowId: z.string().regex(/^(0|[1-9][0-9]{0,18})$/u),
    states: z.array(CognitionOperationStateSchema).max(8),
    createdAtMs: z.number().int().nonnegative(),
    operationId: z.string().min(1).max(COGNITION_WORKSHOP_ID_MAX_CHARS),
  })
  .strict();
type WorkshopListCursor = z.infer<typeof workshopCursorSchema>;
const encodeCursor = (value: WorkshopListCursor): string => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
function decodeCursor(cursor: string | undefined) {
  if (cursor === undefined) return null;
  if (cursor.length > COGNITION_WORKSHOP_CURSOR_MAX_CHARS || !/^[A-Za-z0-9_-]+$/u.test(cursor)) {
    return null;
  }
  try {
    const decoded = Buffer.from(cursor, 'base64url');
    if (decoded.byteLength > COGNITION_WORKSHOP_CURSOR_MAX_DECODED_BYTES) return null;
    const parsed = workshopCursorSchema.safeParse(JSON.parse(decoded.toString('utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const qualityCursorSchema = z
  .object({
    version: z.literal(1),
    highSequence: z.number().int().nonnegative(),
    beforeSequence: z.number().int().positive(),
    statuses: z.array(z.enum(['OPEN', 'RESOLVED'])).max(2),
  })
  .strict();
export function decodeQualityCursor(cursor: string | undefined) {
  if (cursor === undefined) return null;
  if (cursor.length > 512 || !/^[A-Za-z0-9_-]+$/u.test(cursor)) return null;
  try {
    const decoded = Buffer.from(cursor, 'base64url');
    if (decoded.toString('base64url') !== cursor || decoded.byteLength > 384) return null;
    const parsed = qualityCursorSchema.safeParse(JSON.parse(decoded.toString('utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function qualityCursorMatchesStatuses(cursor: NonNullable<ReturnType<typeof decodeQualityCursor>>, statuses: readonly ('OPEN' | 'RESOLVED')[]): boolean {
  return JSON.stringify(cursor.statuses) === JSON.stringify(statuses);
}

type WorkshopRouteContext = VerticalRouteContext<
  'cognition' | 'cognitionWorkshopReadModel' | 'commandRouter' | 'judgmentStandards' | 'readModelStatus',
  'requireWebSession'
>;

export function registerWorkshopRoutes(context: WorkshopRouteContext): void {
  const { app, options, requireWebSession, sendError } = context;
  const cognitionParams = z.object({ cognitionId: z.string().min(1).max(256) }).strict();
  const topicParams = cognitionParams.extend({ topicId: z.string().min(1).max(256) }).strict();
  const collectionParams = cognitionParams.extend({ collectionId: z.string().min(1).max(256) }).strict();
  const exceptionParams = cognitionParams
    .extend({
      agentRegistrationId: z.string().min(1).max(256),
    })
    .strict();
  const organizationFailure = (reply: Parameters<typeof sendError>[0], error: unknown) => {
    if (error instanceof CognitionOrganizationInvalid) return sendError(reply, 400, error.code);
    if (error instanceof CognitionOrganizationConflict) return sendError(reply, 409, error.code);
    throw error;
  };

  app.post('/api/v1/cognition-commands', async (request, reply) => {
    const parsed = BrowserCognitionCommandRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'COGNITION_COMMAND_INVALID');
    try {
      const targetHint =
        parsed.data.cognitionId !== null
          ? {
              kind: 'COGNITION_ID' as const,
              cognitionId: parsed.data.cognitionId,
              ...(parsed.data.expectedRevisionId === null ? {} : { expectedRevisionId: parsed.data.expectedRevisionId }),
            }
          : parsed.data.evidenceRefs !== null
            ? { kind: 'EVIDENCE_REFS' as const, evidenceSpanIds: parsed.data.evidenceRefs }
            : parsed.data.exactQuote !== null
              ? { kind: 'EXACT_QUOTE' as const, quote: parsed.data.exactQuote }
              : null;
      const outcome = await options.commandRouter.submitBrowserCommand({
        kind: parsed.data.operation,
        commandText: parsed.data.commandText,
        callerIdempotencyKey: parsed.data.idempotencyKey,
        targetHint,
        useForEvolution: parsed.data.useForEvolution,
        modelPurpose: parsed.data.modelPurpose,
      });
      return BrowserCognitionCommandResponseSchema.parse(outcome);
    } catch (error) {
      if (error instanceof CognitionCommandInvalid) return sendError(reply, 400, error.code);
      if (error instanceof CognitionTargetBusy) return sendError(reply, 409, error.code);
      if (error instanceof CognitionCommandReplayConflict) return sendError(reply, 409, error.code);
      throw error;
    }
  });

  app.get('/api/v1/cognition-command-receipts/:idempotencyKey', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({
        idempotencyKey: z.string().min(1).max(512),
      })
      .strict()
      .safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'COGNITION_STATUS_INVALID');
    const receipt = options.commandRouter.browserCommandReceipt(params.data.idempotencyKey);
    return receipt === null ? sendError(reply, 404, 'COGNITION_STATUS_NOT_FOUND') : BrowserCognitionCommandResponseSchema.parse(receipt);
  });

  app.get('/api/v1/cognition-operations', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z
      .object({
        cursor: z.string().min(1).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(80),
        states: z.string().max(1024).optional(),
      })
      .strict()
      .safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'WORKSHOP_QUERY_INVALID');
    const cursor = decodeCursor(parsed.data.cursor);
    if (parsed.data.cursor !== undefined && cursor === null) return sendError(reply, 400, 'WORKSHOP_CURSOR_INVALID');
    const parsedStates = z
      .array(CognitionOperationStateSchema)
      .max(8)
      .safeParse(parsed.data.states?.split(',').filter(Boolean) ?? []);
    if (!parsedStates.success) return sendError(reply, 400, 'WORKSHOP_QUERY_INVALID');
    const states = [...new Set(parsedStates.data)].sort();
    if (cursor !== null && JSON.stringify(cursor.states) !== JSON.stringify(states)) {
      return sendError(reply, 400, 'WORKSHOP_CURSOR_INVALID');
    }
    const snapshotHighRowId = cursor?.snapshotHighRowId ?? options.cognitionWorkshopReadModel.snapshotHighRowId();
    const projectedRows = options.cognitionWorkshopReadModel.list({
      limit: parsed.data.limit + 1,
      cursor: cursor === null ? null : { createdAtMs: cursor.createdAtMs, operationId: cursor.operationId },
      snapshotHighRowId,
      states,
    });
    const rows = projectedRows.slice(0, parsed.data.limit);
    const last = rows.at(-1);
    return WorkshopResponseSchema.parse({
      rows,
      totalCount: options.cognitionWorkshopReadModel.count({ snapshotHighRowId, states }),
      nextCursor:
        projectedRows.length > parsed.data.limit && last !== undefined
          ? encodeCursor({
              version: 1,
              snapshotHighRowId,
              states,
              createdAtMs: last.createdAtMs,
              operationId: last.operationId,
            })
          : null,
      readModel: options.readModelStatus.status('workshop'),
    });
  });

  app.get('/api/v1/cognition-operations/:operationId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({
        operationId: z.string().min(1).max(COGNITION_WORKSHOP_ID_MAX_CHARS),
      })
      .strict()
      .safeParse(request.params);
    const query = z
      .object({
        cursor: z.string().min(1).optional(),
        limit: z.coerce.number().int().min(1).max(COGNITION_WORKSHOP_PAGE_MAX).default(COGNITION_WORKSHOP_PAGE_DEFAULT),
      })
      .strict()
      .safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'WORKSHOP_QUERY_INVALID');
    try {
      const detail = options.cognition.inspectOperation(params.data.operationId, {
        cursor: query.data.cursor ?? null,
        limit: query.data.limit,
      });
      if (detail === null) return sendError(reply, 404, 'COGNITION_OPERATION_NOT_FOUND');
      return WorkshopDetailResponseSchema.parse({
        ...detail,
        judgmentStandard: options.judgmentStandards.readOperationResult(params.data.operationId),
      });
    } catch (error) {
      if (error instanceof CognitionWorkshopCursorInvalid) {
        return sendError(reply, 400, 'WORKSHOP_CURSOR_INVALID');
      }
      throw error;
    }
  });

  app.get('/api/v1/cognition-quality-findings', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z
      .object({
        cursor: z.string().min(1).max(512).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(50),
        statuses: z.string().max(64).optional(),
      })
      .strict()
      .safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'QUALITY_FINDING_QUERY_INVALID');
    const cursor = decodeQualityCursor(parsed.data.cursor);
    if (parsed.data.cursor !== undefined && cursor === null) {
      return sendError(reply, 400, 'QUALITY_FINDING_CURSOR_INVALID');
    }
    const statuses = z
      .array(z.enum(['OPEN', 'RESOLVED']))
      .max(2)
      .safeParse(parsed.data.statuses?.split(',').filter(Boolean) ?? []);
    if (!statuses.success) return sendError(reply, 400, 'QUALITY_FINDING_QUERY_INVALID');
    const normalizedStatuses = [...new Set(statuses.data)].sort();
    const currentHighSequence = options.cognitionWorkshopReadModel.qualityHighSequence();
    if (
      cursor !== null &&
      (cursor.highSequence > currentHighSequence ||
        cursor.beforeSequence > cursor.highSequence + 1 ||
        !qualityCursorMatchesStatuses(cursor, normalizedStatuses))
    )
      return sendError(reply, 400, 'QUALITY_FINDING_CURSOR_INVALID');
    const highSequence = cursor?.highSequence ?? currentHighSequence;
    const projected = options.cognitionWorkshopReadModel.listQualityFindings({
      limit: parsed.data.limit + 1,
      highSequence,
      beforeSequence: cursor?.beforeSequence ?? highSequence + 1,
      statuses: normalizedStatuses,
    });
    const rows = projected.slice(0, parsed.data.limit);
    const last = rows.at(-1);
    return WorkshopQualityFindingResponseSchema.parse({
      rows: rows.map(({ projectionSequence: _, ...row }) => row),
      nextCursor:
        projected.length > parsed.data.limit && last !== undefined
          ? Buffer.from(
              JSON.stringify({
                version: 1,
                highSequence,
                beforeSequence: last.projectionSequence,
                statuses: normalizedStatuses,
              }),
              'utf8',
            ).toString('base64url')
          : null,
      readModel: options.readModelStatus.status('workshop'),
    });
  });

  app.get('/api/v1/cognitions/:cognitionId/organization', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = cognitionParams.safeParse(request.params);
    const query = z
      .object({
        cursor: z.string().min(1).max(COGNITION_ORGANIZATION_CURSOR_MAX_CHARS).optional(),
        limit: z.coerce.number().int().min(1).max(COGNITION_ORGANIZATION_PAGE_MAX).default(COGNITION_ORGANIZATION_PAGE_DEFAULT),
      })
      .strict()
      .safeParse(request.query);
    if (!params.success || !query.success) {
      return sendError(reply, 400, 'COGNITION_ORGANIZATION_INVALID');
    }
    try {
      const organization = options.cognition.cognitionOrganization(params.data.cognitionId, {
        cursor: query.data.cursor ?? null,
        limit: query.data.limit,
      });
      return organization === null ? sendError(reply, 404, 'COGNITION_NOT_FOUND') : CognitionOrganizationResponseSchema.parse(organization);
    } catch (error) {
      if (error instanceof CognitionOrganizationCursorInvalid) {
        return sendError(reply, 400, error.code);
      }
      throw error;
    }
  });

  app.get('/api/v1/cognition-organization-catalog', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const query = z
      .object({
        kind: z.enum(['TOPICS', 'SUGGESTED_TOPICS', 'COLLECTIONS']),
        cursor: z.string().min(1).max(COGNITION_ORGANIZATION_CURSOR_MAX_CHARS).optional(),
        limit: z.coerce.number().int().min(1).max(COGNITION_ORGANIZATION_PAGE_MAX).default(COGNITION_ORGANIZATION_PAGE_DEFAULT),
      })
      .strict()
      .safeParse(request.query);
    if (!query.success) return sendError(reply, 400, 'COGNITION_ORGANIZATION_CURSOR_INVALID');
    try {
      return CognitionOrganizationCatalogResponseSchema.parse(
        options.cognition.organizationCatalog(query.data.kind, query.data.cursor ?? null, query.data.limit),
      );
    } catch (error) {
      if (error instanceof CognitionOrganizationCursorInvalid) return sendError(reply, 400, error.code);
      throw error;
    }
  });

  app.patch('/api/v1/topics/:topicId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = topicParams.omit({ cognitionId: true }).safeParse(request.params);
    const body = CognitionOrganizationNameRequestSchema.safeParse(request.body);
    if (!params.success || !body.success) return sendError(reply, 400, 'COGNITION_ORGANIZATION_INVALID');
    try {
      return CognitionTopicSchema.parse(options.cognition.confirmTopic(params.data.topicId, body.data.displayName));
    } catch (error) {
      return organizationFailure(reply, error);
    }
  });

  app.patch('/api/v1/collections/:collectionId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = collectionParams.omit({ cognitionId: true }).safeParse(request.params);
    const body = CognitionOrganizationNameRequestSchema.safeParse(request.body);
    if (!params.success || !body.success) return sendError(reply, 400, 'COGNITION_ORGANIZATION_INVALID');
    try {
      return CognitionCollectionSchema.parse(options.cognition.renameCollection(params.data.collectionId, body.data.displayName));
    } catch (error) {
      return organizationFailure(reply, error);
    }
  });

  app.delete('/api/v1/collections/:collectionId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = collectionParams.omit({ cognitionId: true }).safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'COGNITION_ORGANIZATION_INVALID');
    try {
      options.cognition.deleteCollection(params.data.collectionId);
      return CognitionOrganizationMutationResponseSchema.parse({ applied: true });
    } catch (error) {
      return organizationFailure(reply, error);
    }
  });

  const collectionEdgeParams = z.object({ parentCollectionId: z.string().min(1).max(256), childCollectionId: z.string().min(1).max(256) }).strict();
  app.put('/api/v1/collections/:parentCollectionId/children/:childCollectionId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = collectionEdgeParams.safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'COGNITION_ORGANIZATION_INVALID');
    try {
      options.cognition.nestCollection(params.data.parentCollectionId, params.data.childCollectionId);
      return CognitionOrganizationMutationResponseSchema.parse({ applied: true });
    } catch (error) {
      return organizationFailure(reply, error);
    }
  });
  app.delete('/api/v1/collections/:parentCollectionId/children/:childCollectionId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = collectionEdgeParams.safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'COGNITION_ORGANIZATION_INVALID');
    try {
      options.cognition.unnestCollection(params.data.parentCollectionId, params.data.childCollectionId);
      return CognitionOrganizationMutationResponseSchema.parse({ applied: true });
    } catch (error) {
      return organizationFailure(reply, error);
    }
  });

  app.post('/api/v1/cognitions/:cognitionId/topics', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = cognitionParams.safeParse(request.params);
    const body = CognitionOrganizationCreateRequestSchema.safeParse(request.body);
    if (!params.success || !body.success) return sendError(reply, 400, 'COGNITION_ORGANIZATION_INVALID');
    try {
      options.cognition.createTopic(body.data.displayName, params.data.cognitionId, body.data.idempotencyKey);
      return CognitionOrganizationResponseSchema.parse(options.cognition.cognitionOrganization(params.data.cognitionId));
    } catch (error) {
      return organizationFailure(reply, error);
    }
  });

  app.put('/api/v1/cognitions/:cognitionId/topics/:topicId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = topicParams.safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'COGNITION_ORGANIZATION_INVALID');
    try {
      options.cognition.addTopicMembership(params.data.topicId, params.data.cognitionId);
      return CognitionOrganizationResponseSchema.parse(options.cognition.cognitionOrganization(params.data.cognitionId));
    } catch (error) {
      return organizationFailure(reply, error);
    }
  });

  app.delete('/api/v1/cognitions/:cognitionId/topics/:topicId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = topicParams.safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'COGNITION_ORGANIZATION_INVALID');
    try {
      options.cognition.removeTopicMembership(params.data.topicId, params.data.cognitionId);
      return CognitionOrganizationResponseSchema.parse(options.cognition.cognitionOrganization(params.data.cognitionId));
    } catch (error) {
      return organizationFailure(reply, error);
    }
  });

  app.post('/api/v1/cognitions/:cognitionId/collections', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = cognitionParams.safeParse(request.params);
    const body = CognitionOrganizationCreateRequestSchema.safeParse(request.body);
    if (!params.success || !body.success) return sendError(reply, 400, 'COGNITION_ORGANIZATION_INVALID');
    try {
      options.cognition.createCollection(body.data.displayName, params.data.cognitionId, body.data.idempotencyKey);
      return CognitionOrganizationResponseSchema.parse(options.cognition.cognitionOrganization(params.data.cognitionId));
    } catch (error) {
      return organizationFailure(reply, error);
    }
  });

  app.put('/api/v1/cognitions/:cognitionId/collections/:collectionId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = collectionParams.safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'COGNITION_ORGANIZATION_INVALID');
    try {
      options.cognition.addCollectionItem(params.data.collectionId, params.data.cognitionId);
      return CognitionOrganizationResponseSchema.parse(options.cognition.cognitionOrganization(params.data.cognitionId));
    } catch (error) {
      return organizationFailure(reply, error);
    }
  });

  app.delete('/api/v1/cognitions/:cognitionId/collections/:collectionId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = collectionParams.safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'COGNITION_ORGANIZATION_INVALID');
    try {
      options.cognition.removeCollectionItem(params.data.collectionId, params.data.cognitionId);
      return CognitionOrganizationResponseSchema.parse(options.cognition.cognitionOrganization(params.data.cognitionId));
    } catch (error) {
      return organizationFailure(reply, error);
    }
  });

  app.patch('/api/v1/cognitions/:cognitionId/delivery-exceptions/:agentRegistrationId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = exceptionParams.safeParse(request.params);
    const body = CognitionDeliveryExceptionRequestSchema.safeParse(request.body);
    if (!params.success || !body.success) return sendError(reply, 400, 'COGNITION_ORGANIZATION_INVALID');
    try {
      options.cognition.setDeliveryException(params.data.cognitionId, params.data.agentRegistrationId, body.data.decision);
      return CognitionOrganizationResponseSchema.parse(options.cognition.cognitionOrganization(params.data.cognitionId));
    } catch (error) {
      return organizationFailure(reply, error);
    }
  });
}
