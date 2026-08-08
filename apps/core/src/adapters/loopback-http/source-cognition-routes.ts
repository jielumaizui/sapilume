import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ControlCenterServerOptions } from './server-dependencies.js';
import { dataUseOverviews } from './browser-view-mappers.js';
import {
  CognitionDetailResponseSchema,
  CognitionListResponseSchema,
  ContextPackExplanationResponseSchema,
  DisplayCacheVersionResponseSchema,
  F1DiagnosticsResponseSchema,
  HiveChangesResponseSchema,
  HiveTileResponseSchema,
  SourceDeleteCommandSchema,
  SourceDeleteOperationResponseSchema,
  SourceDeletePreviewResponseSchema,
  SourceDeleteResponseSchema,
  SourceDeleteRetryCommandSchema,
  SourceDetailResponseSchema,
  SourceFileImportResponseSchema,
  SourceLibraryChangesResponseSchema,
  SourceLibraryResponseSchema,
  WorkshopChangesResponseSchema,
  WorkshopDetailResponseSchema,
  WorkshopResponseSchema,
} from './control-center-contract.js';
import {
  SourceDeletionOperationUnknown,
  SourceDeletionRetryUnavailable,
  SourceDeletionTargetStale,
  SourceDeletionTargetUnknown,
} from '../../modules/data-lifecycle/data-lifecycle.js';
import {
  SourceFileImportConflict,
  SourceFileImportDeleted,
} from '../../modules/source-evidence/source-evidence.js';
import {
  SourceFileImportInvalid,
  SourceFileTooLarge,
} from '../../application/source-ingestion.js';

type SourceCognitionOptions = Pick<
  ControlCenterServerOptions,
  | 'activityLog'
  | 'cognition'
  | 'cognitionHiveReadModel'
  | 'cognitionWorkshopReadModel'
  | 'configurationCatalog'
  | 'context'
  | 'dataLifecycle'
  | 'diagnosticsReadModel'
  | 'readModelMaintenance'
  | 'readModelStore'
  | 'sourceDeletionCommands'
  | 'sourceEvidence'
  | 'sourceIngestion'
  | 'sourceLibraryReadModel'
  | 'userControl'
>;

type SendError = (
  reply: FastifyReply,
  statusCode: number,
  code: string,
  details?: Record<string, unknown>,
) => FastifyReply;

interface SourceCognitionRouteContext {
  app: FastifyInstance;
  options: SourceCognitionOptions;
  requireWebSession(request: FastifyRequest, reply: FastifyReply): boolean;
  requireProject(projectId: string, reply: FastifyReply): boolean;
  sendError: SendError;
}

const encodeCursor = (value: Record<string, string | number>): string =>
  Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');

const decodeCursor = <T extends z.ZodType>(
  cursor: string | undefined,
  schema: T,
): z.output<T> | null => {
  if (cursor === undefined) return null;
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    const parsed = schema.safeParse(value);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

const sourceCursorSchema = z
  .object({ receivedAtMs: z.number().int().nonnegative(), sourceId: z.string().min(1) })
  .strict();
const workshopCursorSchema = z
  .object({ createdAtMs: z.number().int().nonnegative(), operationId: z.string().min(1) })
  .strict();

/** Registers Source Library, Workshop, Context explanation and Hive routes. */
export function registerSourceCognitionRoutes(context: SourceCognitionRouteContext): void {
  const { app, options, requireWebSession, requireProject, sendError } = context;

  app.post('/api/v1/sources/files', async (request, reply) => {
    const effectiveBytes = options.configurationCatalog.effectiveFileMaxSizeMiB() * 1024 * 1024;
    let fileBytes: Buffer | null = null;
    let fileName: string | null = null;
    let declaredContentType: string | null = null;
    let fileCount = 0;
    let fileTooLarge = false;
    const fields = new Map<string, string>();
    let fieldsInvalid = false;
    try {
      for await (const part of request.parts()) {
        if (part.type === 'file') {
          fileCount += 1;
          fileName = part.filename;
          declaredContentType = part.mimetype;
          const chunks: Buffer[] = [];
          let total = 0;
          let overflow = false;
          for await (const chunk of part.file as AsyncIterable<Buffer>) {
            total += chunk.length;
            if (total > effectiveBytes) overflow = true;
            else if (!overflow) chunks.push(chunk);
          }
          if (overflow || part.file.truncated) fileTooLarge = true;
          else if (fileCount === 1) fileBytes = Buffer.concat(chunks);
        } else if (part.type === 'field') {
          if (
            (part.fieldname !== 'projectId' &&
              part.fieldname !== 'importRequestId' &&
              part.fieldname !== 'mode') ||
            typeof part.value !== 'string' ||
            fields.has(part.fieldname)
          ) {
            fieldsInvalid = true;
          } else {
            fields.set(part.fieldname, part.value);
          }
        }
      }
    } catch (error) {
      if (error instanceof app.multipartErrors.RequestFileTooLargeError) {
        return sendError(reply, 413, 'FILE_TOO_LARGE');
      }
      return sendError(reply, 400, 'SOURCE_FILE_IMPORT_INVALID');
    }
    if (request.raw.aborted) return sendError(reply, 400, 'SOURCE_FILE_IMPORT_INVALID');
    if (fileTooLarge) return sendError(reply, 413, 'FILE_TOO_LARGE');
    if (fieldsInvalid || fileCount !== 1 || fileBytes === null) {
      return sendError(reply, 400, 'SOURCE_FILE_IMPORT_INVALID');
    }
    const projectId = fields.get('projectId');
    const importRequestId = fields.get('importRequestId');
    const mode = fields.get('mode');
    if (
      projectId === undefined ||
      importRequestId === undefined ||
      (mode !== 'IMPORT_ONLY' && mode !== 'IMPORT_AND_DISTILL')
    ) {
      return sendError(reply, 400, 'SOURCE_FILE_IMPORT_INVALID');
    }
    if (!options.userControl.listProjects().some((project) => project.projectId === projectId)) {
      return sendError(reply, 404, 'PROJECT_UNKNOWN');
    }
    try {
      const result = options.sourceIngestion.importManualFile({
        importRequestId,
        projectId,
        userId: options.userControl.getState().userId,
        mode,
        fileName: fileName ?? '',
        declaredContentType: declaredContentType ?? '',
        bytes: fileBytes,
        maxSizeBytes: effectiveBytes,
      });
      options.activityLog.record(
        'SOURCE_FILE_IMPORTED',
        'source',
        result.sourceId,
        `${result.canonicalByteLength} bytes imported (${result.transformCode})`,
      );
      return SourceFileImportResponseSchema.parse({
        ...result,
        dataUses: dataUseOverviews(options.dataLifecycle),
      });
    } catch (error) {
      if (error instanceof SourceFileTooLarge) return sendError(reply, 413, error.code);
      if (error instanceof SourceFileImportInvalid) return sendError(reply, 400, error.code);
      if (error instanceof SourceFileImportConflict) return sendError(reply, 409, error.code);
      if (error instanceof SourceFileImportDeleted) return sendError(reply, 409, error.code);
      throw error;
    }
  });

  app.get('/api/v1/display-cache-version', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({ projectId: z.string().min(1) }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'DISPLAY_CACHE_VERSION_INVALID');
    if (!requireProject(parsed.data.projectId, reply)) return;
    return DisplayCacheVersionResponseSchema.parse({
      projectId: parsed.data.projectId,
      ...options.dataLifecycle.displayCacheVersion(),
    });
  });

  app.get('/api/v1/sources', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({
      projectId: z.string().min(1),
      cursor: z.string().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(120).default(80),
      sourceKind: z.enum(['AGENT_CONVERSATION', 'MANUAL_FILE']).optional(),
      coverageState: z.enum(['WAITING', 'PROCESSED', 'FAILED']).optional(),
    }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'SOURCE_QUERY_INVALID');
    if (!requireProject(parsed.data.projectId, reply)) return;
    const cursor = decodeCursor(parsed.data.cursor, sourceCursorSchema);
    if (parsed.data.cursor !== undefined && cursor === null) {
      return sendError(reply, 400, 'SOURCE_CURSOR_INVALID');
    }
    const sourceQuery = {
      projectId: parsed.data.projectId,
      limit: parsed.data.limit + 1,
      cursor,
      sourceKind: parsed.data.sourceKind ?? null,
      coverageState: parsed.data.coverageState ?? null,
    };
    let projectedRows = options.sourceLibraryReadModel.list(sourceQuery);
    const hasSourceProjection = options.sourceLibraryReadModel.list({
      projectId: parsed.data.projectId,
      limit: 1,
      cursor: null,
      sourceKind: null,
      coverageState: null,
    }).length > 0;
    if (projectedRows.length === 0 && !hasSourceProjection) {
      options.readModelMaintenance.synchronizeForRead(200);
      projectedRows = options.sourceLibraryReadModel.list(sourceQuery);
    }
    const rows = projectedRows.slice(0, parsed.data.limit);
    const last = rows.at(-1);
    return SourceLibraryResponseSchema.parse({
      projectId: parsed.data.projectId,
      rows,
      nextCursor: projectedRows.length > parsed.data.limit && last !== undefined
        ? encodeCursor({ receivedAtMs: last.receivedAtMs, sourceId: last.sourceId })
        : null,
      readModel: options.readModelStore.status('sources'),
    });
  });

  app.get('/api/v1/sources/changes', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({
      projectId: z.string().min(1),
      watermark: z.coerce.number().int().min(0).default(0),
    }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'SOURCE_CHANGE_INVALID');
    if (!requireProject(parsed.data.projectId, reply)) return;
    const changes = options.readModelStore.receiptChanges(
      'sources',
      parsed.data.projectId,
      parsed.data.watermark,
    );
    return SourceLibraryChangesResponseSchema.parse({
      projectId: parsed.data.projectId,
      watermark: changes.watermark,
      changes: changes.changes.map((change) => {
        const row = options.sourceLibraryReadModel.row(change.entityId, parsed.data.projectId);
        return { kind: row === null ? 'delete' : 'upsert', sourceId: change.entityId, row };
      }),
      readModel: options.readModelStore.status('sources'),
    });
  });

  app.get('/api/v1/sources/:sourceId/delete-status', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ sourceId: z.string().min(1) }).strict().safeParse(request.params);
    const query = z.object({ projectId: z.string().min(1) }).strict().safeParse(request.query);
    if (!params.success || !query.success) {
      return sendError(reply, 400, 'SOURCE_DELETE_STATUS_INVALID');
    }
    if (!requireProject(query.data.projectId, reply)) return;
    const view = options.dataLifecycle.latestSourceDeletionOperationView(
      params.data.sourceId,
      query.data.projectId,
    );
    if (view === null || view.projectId === null) {
      return sendError(reply, 404, 'SOURCE_DELETE_STATUS_NOT_FOUND');
    }
    return SourceDeleteOperationResponseSchema.parse(view);
  });

  app.get('/api/v1/sources/:sourceId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ sourceId: z.string().min(1) }).strict().safeParse(request.params);
    const query = z.object({
      projectId: z.string().min(1),
      evidenceSpanId: z.string().min(1).optional(),
    }).strict().safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'SOURCE_QUERY_INVALID');
    if (!requireProject(query.data.projectId, reply)) return;
    const detail = options.sourceEvidence.inspectSource(
      params.data.sourceId,
      query.data.projectId,
      query.data.evidenceSpanId,
    );
    if (detail === null) return sendError(reply, 404, 'SOURCE_NOT_FOUND');
    return SourceDetailResponseSchema.parse({
      sourceId: detail.source.sourceId,
      sourceKind: detail.source.sourceKind,
      projectId: query.data.projectId,
      latestRevision: {
        sourceRevisionId: detail.latestRevision.sourceRevisionId,
        revisionSeq: detail.latestRevision.revisionSeq,
        revisionKind: detail.latestRevision.revisionKind,
        receivedAtMs: detail.latestRevision.receivedAtMs,
      },
      spans: detail.spans.map((span) => ({
        evidenceSpanId: span.evidenceSpanId,
        sourceRevisionId: span.sourceRevisionId,
        role: span.role,
        startUtf8Byte: span.startUtf8Byte,
        endUtf8Byte: span.endUtf8Byte,
        quoteSha256: span.quoteSha256,
        lineStart: span.lineStart,
        lineEnd: span.lineEnd,
        quote: span.quote,
      })),
      focusedSpan: detail.focusedSpan === null ? null : {
        evidenceSpanId: detail.focusedSpan.evidenceSpanId,
        sourceRevisionId: detail.focusedSpan.sourceRevisionId,
        role: detail.focusedSpan.role,
        startUtf8Byte: detail.focusedSpan.startUtf8Byte,
        endUtf8Byte: detail.focusedSpan.endUtf8Byte,
        quoteSha256: detail.focusedSpan.quoteSha256,
        lineStart: detail.focusedSpan.lineStart,
        lineEnd: detail.focusedSpan.lineEnd,
        quote: detail.focusedSpan.quote,
      },
    });
  });

  app.get('/api/v1/sources/:sourceId/delete-preview', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ sourceId: z.string().min(1) }).strict().safeParse(request.params);
    const query = z.object({ projectId: z.string().min(1) }).strict().safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'SOURCE_QUERY_INVALID');
    if (!requireProject(query.data.projectId, reply)) return;
    const target = options.sourceEvidence.findSourceDeletionTargetInProject(
      params.data.sourceId,
      query.data.projectId,
    );
    if (target === null) return sendError(reply, 404, 'SOURCE_NOT_FOUND');
    const impact = options.cognition.sourceDeletionImpact(target.sourceId);
    return SourceDeletePreviewResponseSchema.parse({
      sourceId: target.sourceId,
      projectId: query.data.projectId,
      sourceGeneration: target.sourceGeneration,
      ...impact,
      contextStopsImmediately: true,
      physicalCleanup: 'BACKGROUND',
    });
  });

  app.delete('/api/v1/sources/:sourceId', async (request, reply) => {
    const params = z.object({ sourceId: z.string().min(1) }).strict().safeParse(request.params);
    const parsed = SourceDeleteCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) {
      return sendError(reply, 400, 'SOURCE_DELETE_COMMAND_INVALID');
    }
    if (!requireProject(parsed.data.projectId, reply)) return;
    const target = options.sourceEvidence.findSourceDeletionTargetInProject(
      params.data.sourceId,
      parsed.data.projectId,
    );
    if (target === null) return sendError(reply, 404, 'SOURCE_NOT_FOUND');
    try {
      const deletion = options.sourceDeletionCommands.request({
        sourceId: target.sourceId,
        expectedSourceGeneration: parsed.data.expectedSourceGeneration,
      });
      return SourceDeleteResponseSchema.parse({
        sourceId: target.sourceId,
        operationId: deletion.operationId,
        deletionGeneration: deletion.deletionGeneration,
        sourceGeneration: deletion.sourceGeneration,
        status: deletion.status,
        completed: deletion.completed,
        warningCode: deletion.warningCode,
      });
    } catch (error) {
      if (error instanceof SourceDeletionTargetUnknown) return sendError(reply, 404, error.code);
      if (error instanceof SourceDeletionTargetStale) {
        return sendError(reply, 409, error.code, {
          expectedSourceGeneration: error.expectedSourceGeneration,
          actualSourceGeneration: error.actualSourceGeneration,
        });
      }
      throw error;
    }
  });

  app.post('/api/v1/source-deletions/:operationId/retry', async (request, reply) => {
    const params = z.object({ operationId: z.string().min(1) }).strict().safeParse(request.params);
    const parsed = SourceDeleteRetryCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) {
      return sendError(reply, 400, 'SOURCE_DELETE_RETRY_INVALID');
    }
    if (!requireProject(parsed.data.projectId, reply)) return;
    try {
      const view = options.dataLifecycle.retryFailedSourceDeletion({
        operationId: params.data.operationId,
        projectId: parsed.data.projectId,
        expectedDeletionGeneration: parsed.data.expectedDeletionGeneration,
      });
      if (view.projectId === null) throw new SourceDeletionOperationUnknown(params.data.operationId);
      return SourceDeleteOperationResponseSchema.parse(view);
    } catch (error) {
      if (error instanceof SourceDeletionOperationUnknown) return sendError(reply, 404, error.code);
      if (error instanceof SourceDeletionRetryUnavailable) return sendError(reply, 409, error.code);
      throw error;
    }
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

  app.get('/api/v1/context-packs/:packId/explanation', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ packId: z.string().min(1) }).strict().safeParse(request.params);
    const query = z.object({
      projectId: z.string().min(1),
      cognitionId: z.string().min(1).optional(),
      revisionId: z.string().min(1).optional(),
    }).strict().safeParse(request.query);
    if (!params.success || !query.success) {
      return sendError(reply, 400, 'CONTEXT_EXPLANATION_QUERY_INVALID');
    }
    if (!requireProject(query.data.projectId, reply)) return;
    const explanation = options.context.explain({
      packId: params.data.packId,
      projectId: query.data.projectId,
      cognitionId: query.data.cognitionId,
      revisionId: query.data.revisionId,
    });
    if (explanation === null) return sendError(reply, 404, 'CONTEXT_EXPLANATION_NOT_FOUND');
    return ContextPackExplanationResponseSchema.parse({
      packId: explanation.packId,
      packIdentity: explanation.packIdentity,
      runId: explanation.runId,
      nativeTurnId: explanation.nativeTurnId,
      projectId: explanation.projectId,
      evaluatedAtMs: explanation.evaluatedAtMs,
      status: explanation.status,
      truncated: explanation.truncated,
      decisions: explanation.decisions.map((decision) => ({
        cognitionId: decision.cognitionId,
        cognitiveRevisionId: decision.revisionId,
        outcome: decision.outcome,
        reasonCodes: decision.reasonCodes,
        item: decision.item === null ? null : {
          cognitionId: decision.item.cognitionId,
          cognitiveRevisionId: decision.item.revisionId,
          statement: decision.item.statement,
          type: decision.item.type,
          effectiveScope: decision.item.effectiveScope,
          allowedInfluence: [...decision.item.allowedInfluence],
        },
      })),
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

  app.get('/api/v1/diagnostics/f1', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return F1DiagnosticsResponseSchema.parse(options.diagnosticsReadModel.f1Summary());
  });
}
