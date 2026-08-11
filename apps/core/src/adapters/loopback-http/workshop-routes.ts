import { z } from 'zod';
import {
  BrowserCognitionCommandRequestSchema,
  BrowserCognitionCommandResponseSchema,
  CognitionDeliveryExceptionRequestSchema,
  CognitionOrganizationCreateRequestSchema,
  CognitionOrganizationResponseSchema,
  WorkshopChangesResponseSchema,
  WorkshopDetailResponseSchema,
  WorkshopResponseSchema,
} from './contracts/workshop.js';
import type { VerticalRouteContext } from './route-context.js';
import {
  CognitionCommandInvalid,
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
import {
  CognitionWorkshopCursorInvalid,
} from '../../modules/cognition/cognition-workshop.js';
import {
  COGNITION_WORKSHOP_PAGE_DEFAULT,
  COGNITION_WORKSHOP_PAGE_MAX,
  COGNITION_WORKSHOP_CURSOR_MAX_CHARS,
  COGNITION_WORKSHOP_CURSOR_MAX_DECODED_BYTES,
  COGNITION_WORKSHOP_ID_MAX_CHARS,
} from '../../modules/cognition/cognition-workshop-contract.js';

const workshopCursorSchema = z.object({
  version: z.literal(1),
  snapshotHighRowId: z.string().regex(/^(0|[1-9][0-9]{0,18})$/u),
  states: z.array(CognitionOperationStateSchema).max(8),
  createdAtMs: z.number().int().nonnegative(),
  operationId: z.string().min(1).max(COGNITION_WORKSHOP_ID_MAX_CHARS),
}).strict();
type WorkshopListCursor = z.infer<typeof workshopCursorSchema>;
const encodeCursor = (value: WorkshopListCursor): string =>
  Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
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

type WorkshopRouteContext = VerticalRouteContext<
  'cognition' | 'cognitionWorkshopReadModel' | 'commandRouter' | 'readModelStore',
  'requireWebSession'
>;

export function registerWorkshopRoutes(context: WorkshopRouteContext): void {
  const { app, options, requireWebSession, sendError } = context;
  const cognitionParams = z.object({ cognitionId: z.string().min(1).max(256) }).strict();
  const topicParams = cognitionParams.extend({ topicId: z.string().min(1).max(256) }).strict();
  const collectionParams = cognitionParams.extend({ collectionId: z.string().min(1).max(256) }).strict();
  const exceptionParams = cognitionParams.extend({
    agentRegistrationId: z.string().min(1).max(256),
  }).strict();
  const organizationFailure = (reply: Parameters<typeof sendError>[0], error: unknown) => {
    if (error instanceof CognitionOrganizationInvalid) return sendError(reply, 400, error.code);
    if (error instanceof CognitionOrganizationConflict) return sendError(reply, 409, error.code);
    throw error;
  };

  app.post('/api/v1/cognition-commands', async (request, reply) => {
    const parsed = BrowserCognitionCommandRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'COGNITION_COMMAND_INVALID');
    try {
      const targetHint = parsed.data.cognitionId !== null
        ? {
            kind: 'COGNITION_ID' as const,
            cognitionId: parsed.data.cognitionId,
            ...(parsed.data.expectedRevisionId === null
              ? {}
              : { expectedRevisionId: parsed.data.expectedRevisionId }),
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
      });
      return BrowserCognitionCommandResponseSchema.parse(outcome);
    } catch (error) {
      if (error instanceof CognitionCommandInvalid) return sendError(reply, 400, error.code);
      throw error;
    }
  });

  app.get('/api/v1/cognition-commands/:operationId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({
      operationId: z.string().min(1).max(COGNITION_WORKSHOP_ID_MAX_CHARS),
    }).strict().safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'COGNITION_STATUS_INVALID');
    const status = options.commandRouter.browserCommandStatus(params.data.operationId);
    return status === null
      ? sendError(reply, 404, 'COGNITION_STATUS_NOT_FOUND')
      : BrowserCognitionCommandResponseSchema.parse(status);
  });

  app.get('/api/v1/cognition-operations', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({
      cursor: z.string().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(80),
      states: z.string().max(1024).optional(),
    }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'WORKSHOP_QUERY_INVALID');
    const cursor = decodeCursor(parsed.data.cursor);
    if (parsed.data.cursor !== undefined && cursor === null) return sendError(reply, 400, 'WORKSHOP_CURSOR_INVALID');
    const parsedStates = z.array(CognitionOperationStateSchema).max(8).safeParse(
      parsed.data.states?.split(',').filter(Boolean) ?? [],
    );
    if (!parsedStates.success) return sendError(reply, 400, 'WORKSHOP_QUERY_INVALID');
    const states = [...new Set(parsedStates.data)].sort();
    if (cursor !== null && JSON.stringify(cursor.states) !== JSON.stringify(states)) {
      return sendError(reply, 400, 'WORKSHOP_CURSOR_INVALID');
    }
    const snapshotHighRowId = cursor?.snapshotHighRowId
      ?? options.cognitionWorkshopReadModel.snapshotHighRowId();
    const projectedRows = options.cognitionWorkshopReadModel.list({
      limit: parsed.data.limit + 1,
      cursor: cursor === null
        ? null
        : { createdAtMs: cursor.createdAtMs, operationId: cursor.operationId },
      snapshotHighRowId,
      states,
    });
    const rows = projectedRows.slice(0, parsed.data.limit);
    const last = rows.at(-1);
    return WorkshopResponseSchema.parse({
      rows,
      nextCursor: projectedRows.length > parsed.data.limit && last !== undefined
        ? encodeCursor({
            version: 1,
            snapshotHighRowId,
            states,
            createdAtMs: last.createdAtMs,
            operationId: last.operationId,
          })
        : null,
      readModel: options.readModelStore.status('workshop'),
    });
  });

  app.get('/api/v1/cognition-operations/changes', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({
      watermark: z.coerce.number().int().min(0).default(0),
      limit: z.coerce.number().int().min(1).max(500).default(200),
    }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'WORKSHOP_CHANGE_INVALID');
    const changes = options.readModelStore.receiptChanges('workshop', parsed.data.watermark, parsed.data.limit);
    return WorkshopChangesResponseSchema.parse({
      watermark: changes.watermark,
      changes: changes.changes.map((change) => {
        const row = options.cognitionWorkshopReadModel.row(change.entityId);
        return { kind: row === null ? 'delete' : 'upsert', operationId: change.entityId, row };
      }),
      readModel: options.readModelStore.status('workshop'),
    });
  });

  app.get('/api/v1/cognition-operations/:operationId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({
      operationId: z.string().min(1).max(COGNITION_WORKSHOP_ID_MAX_CHARS),
    }).strict().safeParse(request.params);
    const query = z.object({
      cursor: z.string().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(COGNITION_WORKSHOP_PAGE_MAX)
        .default(COGNITION_WORKSHOP_PAGE_DEFAULT),
    }).strict().safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'WORKSHOP_QUERY_INVALID');
    try {
      const detail = options.cognition.inspectOperation(params.data.operationId, {
        cursor: query.data.cursor ?? null,
        limit: query.data.limit,
      });
      if (detail === null) return sendError(reply, 404, 'COGNITION_OPERATION_NOT_FOUND');
      return WorkshopDetailResponseSchema.parse(detail);
    } catch (error) {
      if (error instanceof CognitionWorkshopCursorInvalid) {
        return sendError(reply, 400, 'WORKSHOP_CURSOR_INVALID');
      }
      throw error;
    }
  });

  app.get('/api/v1/cognitions/:cognitionId/organization', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = cognitionParams.safeParse(request.params);
    const query = z.object({
      cursor: z.string().min(1).max(COGNITION_ORGANIZATION_CURSOR_MAX_CHARS).optional(),
      limit: z.coerce.number().int().min(1).max(COGNITION_ORGANIZATION_PAGE_MAX)
        .default(COGNITION_ORGANIZATION_PAGE_DEFAULT),
    }).strict().safeParse(request.query);
    if (!params.success || !query.success) {
      return sendError(reply, 400, 'COGNITION_ORGANIZATION_INVALID');
    }
    try {
      const organization = options.cognition.cognitionOrganization(params.data.cognitionId, {
        cursor: query.data.cursor ?? null,
        limit: query.data.limit,
      });
      return organization === null
        ? sendError(reply, 404, 'COGNITION_NOT_FOUND')
        : CognitionOrganizationResponseSchema.parse(organization);
    } catch (error) {
      if (error instanceof CognitionOrganizationCursorInvalid) {
        return sendError(reply, 400, error.code);
      }
      throw error;
    }
  });

  app.post('/api/v1/cognitions/:cognitionId/topics', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = cognitionParams.safeParse(request.params);
    const body = CognitionOrganizationCreateRequestSchema.safeParse(request.body);
    if (!params.success || !body.success) return sendError(reply, 400, 'COGNITION_ORGANIZATION_INVALID');
    try {
      options.cognition.createTopic(
        body.data.displayName,
        params.data.cognitionId,
        body.data.idempotencyKey,
      );
      return CognitionOrganizationResponseSchema.parse(
        options.cognition.cognitionOrganization(params.data.cognitionId),
      );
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
      return CognitionOrganizationResponseSchema.parse(
        options.cognition.cognitionOrganization(params.data.cognitionId),
      );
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
      options.cognition.createCollection(
        body.data.displayName,
        params.data.cognitionId,
        body.data.idempotencyKey,
      );
      return CognitionOrganizationResponseSchema.parse(
        options.cognition.cognitionOrganization(params.data.cognitionId),
      );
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
      return CognitionOrganizationResponseSchema.parse(
        options.cognition.cognitionOrganization(params.data.cognitionId),
      );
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
      options.cognition.setDeliveryException(
        params.data.cognitionId,
        params.data.agentRegistrationId,
        body.data.decision,
      );
      return CognitionOrganizationResponseSchema.parse(
        options.cognition.cognitionOrganization(params.data.cognitionId),
      );
    } catch (error) {
      return organizationFailure(reply, error);
    }
  });
}
