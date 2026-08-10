import { z } from 'zod';
import { dataUseOverviews } from './browser-view-mappers.js';
import {
  DisplayCacheVersionResponseSchema,
  SourceDeleteCommandSchema,
  SourceDeleteOperationResponseSchema,
  SourceDeletePreviewResponseSchema,
  SourceDeleteResponseSchema,
  SourceDeleteRetryCommandSchema,
  SourceDetailResponseSchema,
  SourceFileImportResponseSchema,
  SourceLibraryChangesResponseSchema,
  SourceLibraryResponseSchema,
} from './contracts/sources.js';
import type { VerticalRouteContext } from './route-context.js';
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

const encodeCursor = (value: Record<string, string | number>): string =>
  Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
const sourceCursorSchema = z
  .object({
    receivedAtMs: z.number().int().nonnegative(),
    sourceId: z.string().min(1),
  })
  .strict();
const decodeCursor = (cursor: string | undefined, _schema?: unknown) => {
  if (cursor === undefined) return null;
  try {
    const parsed = sourceCursorSchema.safeParse(
      JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

type SourcesRouteContext = VerticalRouteContext<
  | 'activityLog'
  | 'cognition'
  | 'configurationCatalog'
  | 'dataLifecycle'
  | 'readModelMaintenance'
  | 'readModelStore'
  | 'sourceDeletionCommands'
  | 'sourceEvidence'
  | 'sourceIngestion'
  | 'sourceLibraryReadModel'
  | 'userControl',
  'requireWebSession' | 'requireProject'
>;

export function registerSourcesRoutes(context: SourcesRouteContext): void {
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

}
