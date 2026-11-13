import { z } from 'zod';
import { SourceDeletionPreviewInvalid, SourceDeletionPreviewTooLarge } from '../../application/source-deletion-command.js';
import { SourceFileTooLarge } from '../../application/source-ingestion.js';
import {
  SourceDeletionOperationUnknown,
  SourceDeletionRetryUnavailable,
  SourceDeletionTargetStale,
  SourceDeletionTargetUnknown,
} from '../../modules/data-lifecycle/data-lifecycle.js';
import {
  SourceFileImportConflict,
  SourceFileImportDeleted,
  SourceFileImportInvalid,
  SourceFileImportUnsupported,
  SourceFileParserUnavailable,
  SourceFileParseTimeout,
  SourceFileRevisionConflict,
  SourceFolderConflict,
  SourceOrganizationConflict,
} from '../../modules/source-evidence/source-evidence-values.js';
import { SourceKindSchema } from '../../modules/source-evidence/source-kind-contract.js';
import { recordActivityAfterCommit } from '../../support/activity-log-support.js';
import { dataUseOverviews } from './browser-view-mappers.js';
import {
  CreateSourceFolderCommandSchema,
  DeleteSourceFolderCommandSchema,
  OrganizeSourceCommandSchema,
  SourceDeleteCommandSchema,
  SourceDeleteOperationResponseSchema,
  SourceDeletePreviewCommandSchema,
  SourceDeletePreviewItemsResponseSchema,
  SourceDeletePreviewResponseSchema,
  SourceDeleteResponseSchema,
  SourceDeleteRetryCommandSchema,
  SourceDetailResponseSchema,
  SourceFileImportResponseSchema,
  SourceFolderDeleteResponseSchema,
  SourceFolderSchema,
  SourceFoldersResponseSchema,
  SourceLibraryResponseSchema,
  SourceOrganizationResponseSchema,
  UpdateSourceFolderCommandSchema,
} from './contracts/sources.js';
import type { VerticalRouteContext } from './route-context.js';

const encodeCursor = (value: object): string => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
const sourceListQuerySchema = z
  .object({
    cursor: z.string().min(1).max(4_096).optional(),
    limit: z.coerce.number().int().min(1).max(120).default(80),
    sourceKind: SourceKindSchema.optional(),
    coverageState: z.enum(['WAITING', 'PROCESSED', 'FAILED']).optional(),
    folderId: z.string().min(1).optional(),
    originAgentId: z.string().min(1).optional(),
    receivedAfterMs: z.coerce.number().int().nonnegative().optional(),
    receivedBeforeMs: z.coerce.number().int().nonnegative().optional(),
  })
  .strict();

const sourceCursorSchema = z
  .object({
    receivedAtMs: z.number().int().nonnegative(),
    sourceId: z.string().min(1),
    filters: z
      .object({
        sourceKind: SourceKindSchema.nullable(),
        coverageState: z.enum(['WAITING', 'PROCESSED', 'FAILED']).nullable(),
        folderId: z.string().min(1).nullable(),
        originAgentId: z.string().min(1).nullable(),
        receivedAfterMs: z.number().int().nonnegative().nullable(),
        receivedBeforeMs: z.number().int().nonnegative().nullable(),
      })
      .strict(),
  })
  .strict();
type SourceListCursor = z.infer<typeof sourceCursorSchema>;
type SourceListFilters = SourceListCursor['filters'];
const sourceSpanCursorSchema = z
  .object({
    revisionSeq: z.number().int().min(1),
    fragmentOrdinal: z.number().int().nonnegative(),
    startUtf8Byte: z.number().int().nonnegative(),
    endUtf8Byte: z.number().int().positive(),
    evidenceSpanId: z.string().min(1),
  })
  .strict();
const previewErrorStatus = (error: SourceDeletionPreviewInvalid): 404 | 409 => (error.reason === 'NOT_FOUND' ? 404 : 409);
function decodeCursor<T>(cursor: string | undefined, schema: z.ZodType<T>): T | null {
  if (cursor === undefined) return null;
  if (Buffer.byteLength(cursor, 'utf8') > 4_096) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function decodeSourceListCursor(cursor: string | undefined): SourceListCursor | null {
  return decodeCursor(cursor, sourceCursorSchema);
}

export function sourceCursorMatchesFilters(cursor: SourceListCursor, filters: SourceListFilters): boolean {
  return JSON.stringify(cursor.filters) === JSON.stringify(filters);
}

const sourceFolderResponse = (folder: { folderId: string; parentFolderId: string | null; displayName: string; folderRevision: number }) =>
  SourceFolderSchema.parse({
    folderId: folder.folderId,
    parentFolderId: folder.parentFolderId,
    displayName: folder.displayName,
    folderRevision: folder.folderRevision,
  });

const sourceOrganizationResponse = (organization: { sourceId: string; displayName: string | null; folderId: string | null; organizationRevision: number }) =>
  SourceOrganizationResponseSchema.parse({
    sourceId: organization.sourceId,
    displayName: organization.displayName,
    folderId: organization.folderId,
    organizationRevision: organization.organizationRevision,
  });

type SourcesRouteContext = VerticalRouteContext<
  | 'activityLog'
  | 'configurationCatalog'
  | 'dataLifecycle'
  | 'needsAttention'
  | 'readModelStatus'
  | 'sourceDeletionCommands'
  | 'sourceEvidence'
  | 'sourceIngestion'
  | 'sourceLibraryReadModel'
  | 'transaction'
  | 'userControl',
  'requireWebSession' | 'requestBodyReceived'
>;

export function registerSourcesRoutes(context: SourcesRouteContext): void {
  const { app, options, requireWebSession, requestBodyReceived, sendError } = context;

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
          part.type !== 'field' ||
          !['importRequestId', 'mode', 'sourceId', 'expectedSourceRevisionId'].includes(part.fieldname) ||
          typeof part.value !== 'string' ||
          fields.has(part.fieldname)
        ) {
          fieldsInvalid = true;
        } else {
          fields.set(part.fieldname, part.value);
        }
      }
      requestBodyReceived(request);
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
    const sourceId = fields.get('sourceId');
    const expectedSourceRevisionId = fields.get('expectedSourceRevisionId');
    if (
      fieldsInvalid ||
      fileCount !== 1 ||
      fileBytes === null ||
      importRequestId === undefined ||
      (mode !== 'IMPORT_ONLY' && mode !== 'IMPORT_AND_DISTILL') ||
      (sourceId === undefined) !== (expectedSourceRevisionId === undefined)
    ) {
      return sendError(reply, 400, 'SOURCE_FILE_IMPORT_INVALID');
    }
    try {
      const result = await options.sourceIngestion.importManualFile({
        importRequestId,
        userId: options.userControl.getState().userId,
        mode,
        fileName: fileName ?? '',
        declaredContentType: declaredContentType ?? '',
        bytes: fileBytes,
        maxSizeBytes: effectiveBytes,
        target: sourceId === undefined ? null : { sourceId, expectedSourceRevisionId: expectedSourceRevisionId! },
      });
      await recordActivityAfterCommit(
        options,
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
      if (error instanceof SourceFileImportUnsupported) return sendError(reply, 422, error.reasonCode);
      if (error instanceof SourceFileParseTimeout) return sendError(reply, 503, error.code);
      if (error instanceof SourceFileParserUnavailable) return sendError(reply, 503, error.code);
      if (error instanceof SourceFileImportConflict) return sendError(reply, 409, error.code);
      if (error instanceof SourceFileImportDeleted) return sendError(reply, 409, error.code);
      if (error instanceof SourceFileRevisionConflict) return sendError(reply, 409, error.code);
      throw error;
    }
  });

  app.get('/api/v1/sources', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = sourceListQuerySchema.safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'SOURCE_QUERY_INVALID');
    if (parsed.data.receivedAfterMs !== undefined && parsed.data.receivedBeforeMs !== undefined && parsed.data.receivedAfterMs >= parsed.data.receivedBeforeMs)
      return sendError(reply, 400, 'SOURCE_QUERY_INVALID');
    const filters = {
      sourceKind: parsed.data.sourceKind ?? null,
      coverageState: parsed.data.coverageState ?? null,
      folderId: parsed.data.folderId ?? null,
      originAgentId: parsed.data.originAgentId ?? null,
      receivedAfterMs: parsed.data.receivedAfterMs ?? null,
      receivedBeforeMs: parsed.data.receivedBeforeMs ?? null,
    };
    const cursor = decodeSourceListCursor(parsed.data.cursor);
    if (parsed.data.cursor !== undefined && (cursor === null || !sourceCursorMatchesFilters(cursor, filters)))
      return sendError(reply, 400, 'SOURCE_CURSOR_INVALID');
    const projectedRows = options.sourceLibraryReadModel.list({
      limit: parsed.data.limit + 1,
      cursor: cursor === null ? null : { receivedAtMs: cursor.receivedAtMs, sourceId: cursor.sourceId },
      ...filters,
    });
    const rows = projectedRows.slice(0, parsed.data.limit);
    const last = rows.at(-1);
    return SourceLibraryResponseSchema.parse({
      rows,
      totalCount: options.sourceLibraryReadModel.count(filters),
      nextCursor:
        projectedRows.length > parsed.data.limit && last !== undefined
          ? encodeCursor({ receivedAtMs: last.receivedAtMs, sourceId: last.sourceId, filters })
          : null,
      exactQuoteReadiness: options.sourceEvidence.exactQuoteIndexReadiness(),
      readModel: options.readModelStatus.status('sources'),
    });
  });

  app.get('/api/v1/source-folders', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return SourceFoldersResponseSchema.parse({
      folders: options.sourceEvidence.listSourceFolders().map(sourceFolderResponse),
    });
  });

  app.post('/api/v1/source-folders', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = CreateSourceFolderCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'SOURCE_FOLDER_COMMAND_INVALID');
    try {
      return sourceFolderResponse(options.sourceEvidence.createSourceFolder(parsed.data));
    } catch (error) {
      if (error instanceof SourceFolderConflict) return sendError(reply, 409, error.code);
      throw error;
    }
  });

  app.patch('/api/v1/source-folders/:folderId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ folderId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    const parsed = UpdateSourceFolderCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) return sendError(reply, 400, 'SOURCE_FOLDER_COMMAND_INVALID');
    try {
      return sourceFolderResponse(
        options.sourceEvidence.updateSourceFolder({
          folderId: params.data.folderId,
          ...parsed.data,
        }),
      );
    } catch (error) {
      if (error instanceof SourceFolderConflict) return sendError(reply, 409, error.code);
      throw error;
    }
  });

  app.delete('/api/v1/source-folders/:folderId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ folderId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    const parsed = DeleteSourceFolderCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) return sendError(reply, 400, 'SOURCE_FOLDER_COMMAND_INVALID');
    try {
      const reparentedFolders = options.sourceEvidence.deleteSourceFolder({ folderId: params.data.folderId, ...parsed.data });
      return SourceFolderDeleteResponseSchema.parse({
        deleted: true,
        reparentedFolders: reparentedFolders.map(sourceFolderResponse),
      });
    } catch (error) {
      if (error instanceof SourceFolderConflict) return sendError(reply, 409, error.code);
      throw error;
    }
  });

  app.patch('/api/v1/sources/:sourceId/organization', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ sourceId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    const parsed = OrganizeSourceCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) return sendError(reply, 400, 'SOURCE_ORGANIZATION_COMMAND_INVALID');
    try {
      return sourceOrganizationResponse(
        options.sourceEvidence.organizeSource({
          sourceId: params.data.sourceId,
          ...parsed.data,
        }),
      );
    } catch (error) {
      if (error instanceof SourceOrganizationConflict || error instanceof SourceFolderConflict) {
        return sendError(reply, 409, error.code);
      }
      throw error;
    }
  });

  app.get('/api/v1/sources/:sourceId/delete-status', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ sourceId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'SOURCE_DELETE_STATUS_INVALID');
    const view = options.dataLifecycle.latestSourceDeletionOperationView(params.data.sourceId);
    return view === null ? sendError(reply, 404, 'SOURCE_DELETE_STATUS_NOT_FOUND') : SourceDeleteOperationResponseSchema.parse(view);
  });

  app.get('/api/v1/sources/:sourceId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ sourceId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    const query = z
      .object({
        evidenceSpanId: z.string().min(1).optional(),
        spanCursor: z.string().min(1).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(100),
      })
      .strict()
      .safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'SOURCE_QUERY_INVALID');
    const spanCursor = decodeCursor(query.data.spanCursor, sourceSpanCursorSchema);
    if (query.data.spanCursor !== undefined && spanCursor === null) {
      return sendError(reply, 400, 'SOURCE_SPAN_CURSOR_INVALID');
    }
    const detail = options.sourceEvidence.inspectSource(params.data.sourceId, {
      ...(query.data.evidenceSpanId === undefined ? {} : { focusEvidenceSpanId: query.data.evidenceSpanId }),
      ...(spanCursor === null ? {} : { after: spanCursor }),
      limit: query.data.limit,
    });
    if (detail === null) return sendError(reply, 404, 'SOURCE_NOT_FOUND');
    const latest = detail.latestRevision;
    const representation = latest === null ? null : options.sourceEvidence.sourceRepresentation(latest.sourceRevisionId);
    const web = detail.web;
    return SourceDetailResponseSchema.parse({
      sourceId: detail.source.sourceId,
      sourceKind: detail.source.sourceKind,
      sourceGeneration: detail.source.sourceGeneration,
      lifecycleState: detail.source.lifecycleState,
      organization: (() => {
        const organization = options.sourceEvidence.sourceOrganization(detail.source.sourceId);
        return organization === null
          ? null
          : {
              displayName: organization.displayName,
              folderId: organization.folderId,
              organizationRevision: organization.organizationRevision,
            };
      })(),
      latestRevision:
        latest === null
          ? null
          : {
              sourceRevisionId: latest.sourceRevisionId,
              revisionSeq: latest.revisionSeq,
              revisionKind: latest.revisionKind,
              receivedAtMs: latest.committedAtMs,
            },
      representation:
        representation === null
          ? null
          : {
              parserId: representation.parserId,
              parserVersion: representation.parserVersion,
              warnings: [...representation.warnings],
            },
      web:
        web === null
          ? null
          : {
              provenance: web.provenance,
              canonicalUrl: web.canonicalUrl,
              retrievedAtMs: web.retrievedAtMs,
              publishedAtMs: web.publishedAtMs,
              author: web.author,
              publisher: web.publisher,
              licensingClass: web.licensingClass,
              retentionClass: web.retentionClass,
              expiresAtMs: web.expiresAtMs,
            },
      conversation:
        detail.source.sourceKind === 'AGENT_CONVERSATION' &&
        detail.source.originAgentId !== null &&
        detail.source.connectorInstallationId !== null &&
        detail.source.nativeSessionId !== null
          ? {
              agentRegistrationId: detail.source.originAgentId,
              connectorInstallationId: detail.source.connectorInstallationId,
              nativeSessionId: detail.source.nativeSessionId,
            }
          : null,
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
      evidenceSpanCount: detail.evidenceSpanCount,
      nextSpanCursor: detail.nextSpanCursor === null ? null : encodeCursor(detail.nextSpanCursor),
      focusedSpanId: detail.focusEvidenceSpanId,
    });
  });

  app.post('/api/v1/sources/:sourceId/deletion-previews', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ sourceId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    const parsed = SourceDeletePreviewCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) return sendError(reply, 400, 'SOURCE_DELETE_PREVIEW_INVALID');
    if (parsed.data.mode === 'DELETE_SOURCE_KEEP_COGNITION') {
      const target = options.sourceEvidence.findSourceDeletionTarget(params.data.sourceId);
      if (target === null) return sendError(reply, 404, 'SOURCE_DELETION_TARGET_UNKNOWN');
      if (target.sourceGeneration !== parsed.data.expectedSourceGeneration) {
        return sendError(reply, 409, 'SOURCE_DELETION_TARGET_STALE');
      }
      return SourceDeletePreviewResponseSchema.parse({
        mode: parsed.data.mode,
        sourceId: target.sourceId,
        sourceGeneration: target.sourceGeneration,
        cognitionPolicy: 'KEEP_COGNITION',
        provenanceAfterDeletion: 'DEGRADED_OR_MISSING',
        physicalCleanup: 'BACKGROUND',
      });
    }
    try {
      const preview = await options.sourceDeletionCommands.previewCascade({
        requestId: parsed.data.requestId,
        userId: options.userControl.getState().userId,
        sourceId: params.data.sourceId,
        expectedSourceGeneration: parsed.data.expectedSourceGeneration,
      });
      const page = options.sourceDeletionCommands.cascadePreviewItems({
        previewId: preview.previewId,
        userId: options.userControl.getState().userId,
        afterOrdinal: -1,
        limit: 101,
      });
      const items = page.slice(0, 100);
      return SourceDeletePreviewResponseSchema.parse({
        mode: parsed.data.mode,
        previewId: preview.previewId,
        sourceId: preview.sourceId,
        sourceDisplayName: preview.sourceDisplayName,
        sourceGeneration: preview.sourceGeneration,
        deletionGeneration: preview.deletionGeneration,
        cognitionWatermark: preview.cognitionWatermark,
        currentHeadDigest: preview.currentHeadDigest,
        candidateDigest: preview.candidateDigest,
        candidateCount: preview.candidateCount,
        candidateBytes: preview.candidateBytes,
        deleteCount: preview.deleteCount,
        degradeCount: preview.degradeCount,
        keepCount: preview.keepCount,
        createdAtMs: preview.createdAtMs,
        expiresAtMs: preview.expiresAtMs,
        items,
        nextOrdinal: page.length > 100 ? items.at(-1)!.ordinal : null,
      });
    } catch (error) {
      if (error instanceof SourceDeletionTargetUnknown) return sendError(reply, 404, error.code);
      if (error instanceof SourceDeletionTargetStale) return sendError(reply, 409, error.code);
      if (error instanceof SourceDeletionPreviewInvalid) {
        return sendError(reply, previewErrorStatus(error), error.code);
      }
      if (error instanceof SourceDeletionPreviewTooLarge) return sendError(reply, 413, error.code);
      throw error;
    }
  });

  app.get('/api/v1/source-deletion-previews/:previewId/items', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ previewId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    const query = z
      .object({
        afterOrdinal: z.coerce.number().int().min(-1).default(-1),
        limit: z.coerce.number().int().min(1).max(100).default(100),
      })
      .strict()
      .safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'SOURCE_DELETE_PREVIEW_ITEMS_INVALID');
    try {
      const page = options.sourceDeletionCommands.cascadePreviewItems({
        previewId: params.data.previewId,
        userId: options.userControl.getState().userId,
        afterOrdinal: query.data.afterOrdinal,
        limit: query.data.limit + 1,
      });
      const items = page.slice(0, query.data.limit);
      return SourceDeletePreviewItemsResponseSchema.parse({
        items,
        nextOrdinal: page.length > query.data.limit ? items.at(-1)!.ordinal : null,
      });
    } catch (error) {
      if (error instanceof SourceDeletionPreviewInvalid) {
        return sendError(reply, previewErrorStatus(error), error.code);
      }
      throw error;
    }
  });

  app.delete('/api/v1/sources/:sourceId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ sourceId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    const parsed = SourceDeleteCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) return sendError(reply, 400, 'SOURCE_DELETE_COMMAND_INVALID');
    try {
      const deletion =
        parsed.data.mode === 'DELETE_SOURCE_KEEP_COGNITION'
          ? options.sourceDeletionCommands.request({
              sourceId: params.data.sourceId,
              expectedSourceGeneration: parsed.data.expectedSourceGeneration,
            })
          : await options.sourceDeletionCommands.confirmCascade({
              sourceId: params.data.sourceId,
              previewId: parsed.data.previewId,
              userId: options.userControl.getState().userId,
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
      if (error instanceof SourceDeletionPreviewInvalid) {
        return sendError(reply, previewErrorStatus(error), error.code);
      }
      throw error;
    }
  });

  app.post('/api/v1/source-deletions/:operationId/retry', async (request, reply) => {
    const params = z
      .object({ operationId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    const parsed = SourceDeleteRetryCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) return sendError(reply, 400, 'SOURCE_DELETE_RETRY_INVALID');
    try {
      return SourceDeleteOperationResponseSchema.parse(
        options.dataLifecycle.retryFailedSourceDeletion({
          operationId: params.data.operationId,
          expectedDeletionGeneration: parsed.data.expectedDeletionGeneration,
        }),
      );
    } catch (error) {
      if (error instanceof SourceDeletionOperationUnknown) return sendError(reply, 404, error.code);
      if (error instanceof SourceDeletionRetryUnavailable) return sendError(reply, 409, error.code);
      throw error;
    }
  });
}
