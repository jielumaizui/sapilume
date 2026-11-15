import { PORTABLE_ARCHIVE_PREVIEW_TTL_MS, type PortableArchiveCutPreview, PortableArchiveExportError } from '../../composition/portable-archive-export.js';
import { PORTABLE_ARCHIVE_MAX_BYTES, PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS } from '../../modules/data-lifecycle/portable-archive-limits.js';
import {
  PortableArchiveCurrentResponseSchema,
  PortableArchiveOperationParamsSchema,
  type PortableArchivePreview,
  PortableArchivePreviewCommandSchema,
  PortableArchivePreviewResponseSchema,
  PortableArchiveStartCommandSchema,
  PortableArchiveStatusResponseSchema,
} from './contracts/portable-archive.js';
import type { VerticalRouteContext } from './route-context.js';

type PortableArchiveRouteContext = VerticalRouteContext<'portableArchive' | 'userControl', 'requireWebSession' | 'runMutationExclusive'>;

function previewView(preview: PortableArchiveCutPreview): PortableArchivePreview {
  return {
    operationId: preview.operationId,
    format: 'SAPPA01',
    formatVersion: 1,
    cutCreatedAtMs: preview.cutCreatedAtMs,
    cutDigest: preview.cutDescriptorSha256,
    expiresAtMs: preview.expiresAtMs,
    totalItems: preview.totalItems,
    totalBytes: preview.totalBytes,
    contentFileCount: preview.pinCount,
    owners: [...preview.owners],
    exclusions: {
      agentNativeState: 'EXCLUDED',
      credentials: 'EXCLUDED',
      derivedState: 'REBUILD',
      deviceLocalState: 'EXCLUDED',
      localModelArtifacts: 'ABSENT_BY_DESIGN',
    },
    limits: { logicalItemMax: PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS, archiveMaxBytes: PORTABLE_ARCHIVE_MAX_BYTES },
  };
}

/** HTTP is a narrow command/view transport; DataLifecycle remains the operation owner. */
export function registerPortableArchiveRoutes(context: PortableArchiveRouteContext): void {
  const { app, options, requireWebSession, runMutationExclusive, sendError } = context;
  const currentUserId = (): string => options.userControl.getState().userId;

  app.post('/api/v1/portable-archives/preview', async (request, reply) => {
    const parsed = PortableArchivePreviewCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'PORTABLE_ARCHIVE_COMMAND_INVALID');
    const nowMs = Date.now();
    try {
      const preview = await options.portableArchive.createPreview({
        userId: currentUserId(),
        nowMs,
        expiresAtMs: nowMs + PORTABLE_ARCHIVE_PREVIEW_TTL_MS,
        runMutationExclusive: (operation) => runMutationExclusive(request.id, operation),
      });
      return PortableArchivePreviewResponseSchema.parse({ preview: previewView(preview) });
    } catch (error) {
      if (error instanceof PortableArchiveExportError) return sendError(reply, 409, error.code);
      throw error;
    }
  });

  app.post('/api/v1/portable-archives/:operationId/start', async (request, reply) => {
    const params = PortableArchiveOperationParamsSchema.safeParse(request.params);
    const parsed = PortableArchiveStartCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) return sendError(reply, 400, 'PORTABLE_ARCHIVE_COMMAND_INVALID');
    try {
      const status = await options.portableArchive.start({
        userId: currentUserId(),
        operationId: params.data.operationId,
        passphrase: parsed.data.passphrase,
        destinationPath: parsed.data.destinationPath,
        nowMs: Date.now(),
      });
      if (status === null) return sendError(reply, 404, 'PORTABLE_ARCHIVE_OPERATION_NOT_FOUND');
      return PortableArchiveStatusResponseSchema.parse({ status });
    } catch (error) {
      if (error instanceof PortableArchiveExportError) return sendError(reply, 409, error.code);
      throw error;
    }
  });

  app.get('/api/v1/portable-archives/current', async (request, reply) => {
    if (!requireWebSession(request, reply)) return reply;
    return PortableArchiveCurrentResponseSchema.parse({ status: options.portableArchive.current(currentUserId()) });
  });

  app.get('/api/v1/portable-archives/:operationId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return reply;
    const params = PortableArchiveOperationParamsSchema.safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'PORTABLE_ARCHIVE_OPERATION_INVALID');
    const status = options.portableArchive.status({ userId: currentUserId(), operationId: params.data.operationId });
    if (status === null) return sendError(reply, 404, 'PORTABLE_ARCHIVE_OPERATION_NOT_FOUND');
    return PortableArchiveStatusResponseSchema.parse({ status });
  });

  app.post('/api/v1/portable-archives/:operationId/cancel', async (request, reply) => {
    const params = PortableArchiveOperationParamsSchema.safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'PORTABLE_ARCHIVE_COMMAND_INVALID');
    const before = options.portableArchive.status({ userId: currentUserId(), operationId: params.data.operationId });
    if (before === null) return sendError(reply, 404, 'PORTABLE_ARCHIVE_OPERATION_NOT_FOUND');
    const cancellation = { userId: currentUserId(), operationId: params.data.operationId, nowMs: Date.now() };
    const status = await options.portableArchive.cancel(cancellation);
    if (status === null) return sendError(reply, 404, 'PORTABLE_ARCHIVE_OPERATION_NOT_FOUND');
    if (status.state === before.state && status.state !== 'CANCELLED') {
      return sendError(reply, 409, 'PORTABLE_ARCHIVE_NOT_CANCELLABLE');
    }
    return PortableArchiveStatusResponseSchema.parse({ status });
  });
}
