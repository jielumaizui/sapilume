import { z } from 'zod';
import { dataUseOverviews } from './browser-view-mappers.js';
import {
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
} from '../../modules/source-evidence/source-evidence-values.js';
import { SourceFileImportInvalid, SourceFileTooLarge } from '../../application/source-ingestion.js';

const encodeCursor = (value: Record<string, string | number>): string =>
  Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
const sourceCursorSchema = z.object({
  receivedAtMs: z.number().int().nonnegative(),
  sourceId: z.string().min(1),
}).strict();
function decodeCursor(cursor: string | undefined) {
  if (cursor === undefined) return null;
  try {
    const parsed = sourceCursorSchema.safeParse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

type SourcesRouteContext = VerticalRouteContext<
  | 'activityLog'
  | 'configurationCatalog'
  | 'dataLifecycle'
  | 'readModelStore'
  | 'sourceDeletionCommands'
  | 'sourceEvidence'
  | 'sourceIngestion'
  | 'sourceLibraryReadModel'
  | 'userControl',
  'requireWebSession'
>;

export function registerSourcesRoutes(context: SourcesRouteContext): void {
  const { app, options, requireWebSession, sendError } = context;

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
          for await (const chunk of part.file as AsyncIterable<Buffer>) {
            total += chunk.length;
            if (total > effectiveBytes) fileTooLarge = true;
            else if (!fileTooLarge) chunks.push(chunk);
          }
          if (part.file.truncated) fileTooLarge = true;
          else if (fileCount === 1 && !fileTooLarge) fileBytes = Buffer.concat(chunks);
        } else if (
          part.type !== 'field'
          || (part.fieldname !== 'importRequestId' && part.fieldname !== 'mode')
          || typeof part.value !== 'string'
          || fields.has(part.fieldname)
        ) {
          fieldsInvalid = true;
        } else {
          fields.set(part.fieldname, part.value);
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
    const importRequestId = fields.get('importRequestId');
    const mode = fields.get('mode');
    if (
      fieldsInvalid
      || fileCount !== 1
      || fileBytes === null
      || importRequestId === undefined
      || (mode !== 'IMPORT_ONLY' && mode !== 'IMPORT_AND_DISTILL')
    ) {
      return sendError(reply, 400, 'SOURCE_FILE_IMPORT_INVALID');
    }
    try {
      const result = options.sourceIngestion.importManualFile({
        importRequestId,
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

  app.get('/api/v1/sources', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({
      cursor: z.string().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(120).default(80),
      sourceKind: z.enum(['AGENT_CONVERSATION', 'FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND']).optional(),
      coverageState: z.enum(['WAITING', 'PROCESSED', 'FAILED']).optional(),
    }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'SOURCE_QUERY_INVALID');
    const cursor = decodeCursor(parsed.data.cursor);
    if (parsed.data.cursor !== undefined && cursor === null) return sendError(reply, 400, 'SOURCE_CURSOR_INVALID');
    const projectedRows = options.sourceLibraryReadModel.list({
      limit: parsed.data.limit + 1,
      cursor,
      sourceKind: parsed.data.sourceKind ?? null,
      coverageState: parsed.data.coverageState ?? null,
    });
    const rows = projectedRows.slice(0, parsed.data.limit);
    const last = rows.at(-1);
    return SourceLibraryResponseSchema.parse({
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
      watermark: z.coerce.number().int().min(0).default(0),
      limit: z.coerce.number().int().min(1).max(500).default(200),
    }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'SOURCE_CHANGE_INVALID');
    const changes = options.readModelStore.receiptChanges('sources', parsed.data.watermark, parsed.data.limit);
    return SourceLibraryChangesResponseSchema.parse({
      watermark: changes.watermark,
      changes: changes.changes.map((change) => {
        const row = options.sourceLibraryReadModel.row(change.entityId);
        return { kind: row === null ? 'delete' : 'upsert', sourceId: change.entityId, row };
      }),
      readModel: options.readModelStore.status('sources'),
    });
  });

  app.get('/api/v1/sources/:sourceId/delete-status', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ sourceId: z.string().min(1) }).strict().safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'SOURCE_DELETE_STATUS_INVALID');
    const view = options.dataLifecycle.latestSourceDeletionOperationView(params.data.sourceId);
    return view === null
      ? sendError(reply, 404, 'SOURCE_DELETE_STATUS_NOT_FOUND')
      : SourceDeleteOperationResponseSchema.parse(view);
  });

  app.get('/api/v1/sources/:sourceId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ sourceId: z.string().min(1) }).strict().safeParse(request.params);
    const query = z.object({ evidenceSpanId: z.string().min(1).optional() }).strict().safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'SOURCE_QUERY_INVALID');
    const detail = options.sourceEvidence.inspectSource(params.data.sourceId, query.data.evidenceSpanId);
    if (detail === null) return sendError(reply, 404, 'SOURCE_NOT_FOUND');
    const latest = detail.revisions.at(-1) ?? null;
    return SourceDetailResponseSchema.parse({
      sourceId: detail.source.sourceId,
      sourceKind: detail.source.sourceKind,
      sourceGeneration: detail.source.sourceGeneration,
      lifecycleState: detail.source.lifecycleState,
      latestRevision: latest === null ? null : {
        sourceRevisionId: latest.sourceRevisionId,
        revisionSeq: latest.revisionSeq,
        revisionKind: latest.revisionKind,
        receivedAtMs: latest.committedAtMs,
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
      focusedSpanId: detail.focusEvidenceSpanId,
    });
  });

  app.get('/api/v1/sources/:sourceId/delete-preview', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ sourceId: z.string().min(1) }).strict().safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'SOURCE_QUERY_INVALID');
    const target = options.sourceEvidence.findSourceDeletionTarget(params.data.sourceId);
    if (target === null) return sendError(reply, 404, 'SOURCE_NOT_FOUND');
    return SourceDeletePreviewResponseSchema.parse({
      sourceId: target.sourceId,
      operationKind: 'DELETE_SOURCE_KEEP_COGNITION',
      sourceGeneration: target.sourceGeneration,
      cognitionPolicy: 'KEEP_COGNITION',
      provenanceAfterDeletion: 'DEGRADED_OR_MISSING',
      physicalCleanup: 'BACKGROUND',
    });
  });

  app.delete('/api/v1/sources/:sourceId', async (request, reply) => {
    const params = z.object({ sourceId: z.string().min(1) }).strict().safeParse(request.params);
    const parsed = SourceDeleteCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) return sendError(reply, 400, 'SOURCE_DELETE_COMMAND_INVALID');
    try {
      const deletion = options.sourceDeletionCommands.request({
        sourceId: params.data.sourceId,
        expectedSourceGeneration: parsed.data.expectedSourceGeneration,
      });
      return SourceDeleteResponseSchema.parse({ sourceId: params.data.sourceId, ...deletion });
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
    if (!params.success || !parsed.success) return sendError(reply, 400, 'SOURCE_DELETE_RETRY_INVALID');
    try {
      return SourceDeleteOperationResponseSchema.parse(options.dataLifecycle.retryFailedSourceDeletion({
        operationId: params.data.operationId,
        expectedDeletionGeneration: parsed.data.expectedDeletionGeneration,
      }));
    } catch (error) {
      if (error instanceof SourceDeletionOperationUnknown) return sendError(reply, 404, error.code);
      if (error instanceof SourceDeletionRetryUnavailable) return sendError(reply, 409, error.code);
      throw error;
    }
  });
}
