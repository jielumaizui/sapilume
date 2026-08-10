import { z } from 'zod';
import {
  BrowserCognitionCommandRequestSchema,
  BrowserCognitionCommandResponseSchema,
  WorkshopChangesResponseSchema,
  WorkshopDetailResponseSchema,
  WorkshopResponseSchema,
} from './contracts/workshop.js';
import type { VerticalRouteContext } from './route-context.js';
import { CognitionCommandInvalid } from '../../modules/cognition/cognition-contract.js';

const encodeCursor = (value: Record<string, string | number>): string =>
  Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
const workshopCursorSchema = z
  .object({ createdAtMs: z.number().int().nonnegative(), operationId: z.string().min(1) })
  .strict();
const decodeCursor = (cursor: string | undefined, _schema?: unknown) => {
  if (cursor === undefined) return null;
  try {
    const parsed = workshopCursorSchema.safeParse(
      JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

type WorkshopRouteContext = VerticalRouteContext<
  'cognition' | 'cognitionWorkshopReadModel' | 'commandRouter' | 'readModelMaintenance' | 'readModelStore',
  'requireWebSession' | 'requireProject'
>;

export function registerWorkshopRoutes(context: WorkshopRouteContext): void {
  const { app, options, requireWebSession, requireProject, sendError } = context;

  app.post('/api/v1/cognition-commands', async (request, reply) => {
    const parsed = BrowserCognitionCommandRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    try {
      const outcome = await options.commandRouter.submitBrowserCommand({
        kind: parsed.data.operation,
        commandText: parsed.data.commandText,
        projectId: parsed.data.projectId,
        callerIdempotencyKey: parsed.data.idempotencyKey,
        targetHint:
          parsed.data.cognitionId !== null && parsed.data.cognitionId !== undefined
            ? {
                kind: 'COGNITION_ID',
                cognitionId: parsed.data.cognitionId,
                requestedScope: parsed.data.requestedScope ?? undefined,
                scopeAgentRegistrationId: parsed.data.scopeAgentRegistrationId ?? undefined,
                scopeAuthorizationBasis:
                  parsed.data.scopeConfirmation === true ? 'BROWSER_SCOPE_DIALOG' : undefined,
              }
            : parsed.data.evidenceRefs !== null
              ? { kind: 'EVIDENCE_REFS', evidenceSpanIds: parsed.data.evidenceRefs }
              : parsed.data.exactQuote !== null
                ? { kind: 'EXACT_QUOTE', quote: parsed.data.exactQuote }
                : null,
      });
      return BrowserCognitionCommandResponseSchema.parse(outcome);
    } catch (error) {
      if (error instanceof CognitionCommandInvalid) return sendError(reply, 400, error.code);
      throw error;
    }
  });

  app.get('/api/v1/cognition-commands/:operationId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ operationId: z.string().min(1) }).strict().safeParse(request.params);
    const query = z.object({ projectId: z.string().min(1) }).strict().safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'COGNITION_STATUS_INVALID');
    if (!requireProject(query.data.projectId, reply)) return;
    const status = options.commandRouter.browserCommandStatus(
      params.data.operationId,
      query.data.projectId,
    );
    if (status === null) return sendError(reply, 404, 'COGNITION_STATUS_NOT_FOUND');
    return BrowserCognitionCommandResponseSchema.parse(status);
  });

  app.get('/api/v1/cognition-operations', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({
      projectId: z.string().min(1),
      cursor: z.string().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(80),
      states: z.string().optional(),
    }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'WORKSHOP_QUERY_INVALID');
    if (!requireProject(parsed.data.projectId, reply)) return;
    const cursor = decodeCursor(parsed.data.cursor, workshopCursorSchema);
    if (parsed.data.cursor !== undefined && cursor === null) {
      return sendError(reply, 400, 'WORKSHOP_CURSOR_INVALID');
    }
    const states = parsed.data.states?.split(',').filter((state) => state.length > 0) ?? [];
    if (states.length > 8) return sendError(reply, 400, 'WORKSHOP_QUERY_INVALID');
    const workshopQuery = {
      projectId: parsed.data.projectId,
      limit: parsed.data.limit + 1,
      cursor,
      states,
    };
    let projectedRows = options.cognitionWorkshopReadModel.list(workshopQuery);
    const hasWorkshopProjection = options.cognitionWorkshopReadModel.list({
      projectId: parsed.data.projectId,
      limit: 1,
      cursor: null,
      states: [],
    }).length > 0;
    if (projectedRows.length === 0 && !hasWorkshopProjection) {
      options.readModelMaintenance.synchronizeForRead(200);
      projectedRows = options.cognitionWorkshopReadModel.list(workshopQuery);
    }
    const rows = projectedRows.slice(0, parsed.data.limit);
    const last = rows.at(-1);
    return WorkshopResponseSchema.parse({
      projectId: parsed.data.projectId,
      rows,
      nextCursor: projectedRows.length > parsed.data.limit && last !== undefined
        ? encodeCursor({ createdAtMs: last.createdAtMs, operationId: last.operationId })
        : null,
      readModel: options.readModelStore.status('workshop'),
    });
  });

  app.get('/api/v1/cognition-operations/changes', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({
      projectId: z.string().min(1),
      watermark: z.coerce.number().int().min(0).default(0),
    }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'WORKSHOP_CHANGE_INVALID');
    if (!requireProject(parsed.data.projectId, reply)) return;
    const changes = options.readModelStore.receiptChanges(
      'workshop',
      parsed.data.projectId,
      parsed.data.watermark,
    );
    return WorkshopChangesResponseSchema.parse({
      projectId: parsed.data.projectId,
      watermark: changes.watermark,
      changes: changes.changes.map((change) => {
        const row = options.cognitionWorkshopReadModel.row(change.entityId, parsed.data.projectId);
        return { kind: row === null ? 'delete' : 'upsert', operationId: change.entityId, row };
      }),
      readModel: options.readModelStore.status('workshop'),
    });
  });

  app.get('/api/v1/cognition-operations/:operationId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ operationId: z.string().min(1) }).strict().safeParse(request.params);
    const query = z.object({ projectId: z.string().min(1) }).strict().safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'WORKSHOP_QUERY_INVALID');
    if (!requireProject(query.data.projectId, reply)) return;
    const detail = options.cognition.inspectOperation(params.data.operationId, query.data.projectId);
    if (detail === null) return sendError(reply, 404, 'COGNITION_OPERATION_NOT_FOUND');
    return WorkshopDetailResponseSchema.parse({
      operationId: detail.operation.operationId,
      state: detail.operation.state,
      finalResult: detail.command?.finalResult ?? null,
      detailCode: detail.command?.finalDetailCode ?? detail.operation.failureCode ?? detail.operation.lastErrorCode,
      targetSpans: detail.targetSpans.map((span) => ({
        evidenceSpanId: span.evidenceSpanId,
        sourceId: span.sourceId,
        sourceRevisionId: span.sourceRevisionId,
        startUtf8Byte: span.startUtf8Byte,
        endUtf8Byte: span.endUtf8Byte,
        lineStart: span.lineStart,
        lineEnd: span.lineEnd,
        quoteSha256: span.quoteSha256,
      })),
      interpretationCount: detail.interpretations.length,
      interpretations: detail.interpretations.map((interpretation) => ({
        proposedType: interpretation.proposedType,
        proposedScope: interpretation.proposedScope,
        allowedInfluence: [...interpretation.proposedAllowedInfluence],
        uncertainty: interpretation.uncertainty,
        persistence: interpretation.persistence,
      })),
    });
  });

}
