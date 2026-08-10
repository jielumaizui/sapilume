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
const workshopCursorSchema = z.object({
  createdAtMs: z.number().int().nonnegative(),
  operationId: z.string().min(1),
}).strict();
function decodeCursor(cursor: string | undefined) {
  if (cursor === undefined) return null;
  try {
    const parsed = workshopCursorSchema.safeParse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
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
    const params = z.object({ operationId: z.string().min(1) }).strict().safeParse(request.params);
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
      states: z.string().optional(),
    }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'WORKSHOP_QUERY_INVALID');
    const cursor = decodeCursor(parsed.data.cursor);
    if (parsed.data.cursor !== undefined && cursor === null) return sendError(reply, 400, 'WORKSHOP_CURSOR_INVALID');
    const states = parsed.data.states?.split(',').filter(Boolean) ?? [];
    if (states.length > 8) return sendError(reply, 400, 'WORKSHOP_QUERY_INVALID');
    const projectedRows = options.cognitionWorkshopReadModel.list({
      limit: parsed.data.limit + 1,
      cursor,
      states,
    });
    const rows = projectedRows.slice(0, parsed.data.limit);
    const last = rows.at(-1);
    return WorkshopResponseSchema.parse({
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
    const params = z.object({ operationId: z.string().min(1) }).strict().safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'WORKSHOP_QUERY_INVALID');
    const detail = options.cognition.inspectOperation(params.data.operationId);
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
        applicabilitySummary: interpretation.applicability.summary,
        allowedInfluence: [...interpretation.proposedAllowedInfluence],
        temporalKind: interpretation.temporalValidity.kind,
        uncertainty: interpretation.uncertainty,
        assertionStatus: interpretation.assertionStatus,
        relationKind: interpretation.relationKind,
      })),
    });
  });
}
