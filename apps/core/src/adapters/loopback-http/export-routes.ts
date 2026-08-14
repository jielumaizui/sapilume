import type { FastifyReply } from 'fastify';
import {
  ExportCancelled,
  ExportCutStale,
  ExportDestinationInvalid,
  ExportDiskSpaceInsufficient,
  ExportIntegrityViolation,
  ExportOperationInProgress,
  ExportPreviewInvalid,
  ExportPreviewTooLarge,
} from '../../composition/export-composer.js';
import type { ExportPreview } from '../../modules/data-lifecycle/data-lifecycle.js';
import {
  ExportPreviewCommandSchema,
  ExportPreviewResponseSchema,
  ExportStartCommandSchema,
  ExportStatusResponseSchema,
  type ExportPreviewView,
} from './contracts/exports.js';
import type { SendError, VerticalRouteContext } from './route-context.js';

type ExportRouteContext = VerticalRouteContext<
  | 'humanReadableExport'
  | 'userControl',
  'requireWebSession'
>;

function previewView(preview: ExportPreview): ExportPreviewView {
  return {
    previewId: preview.previewId,
    requestId: preview.requestId,
    includeEvidence: preview.includeEvidence,
    cognitionCount: preview.cognitionCount,
    evidenceSpanCount: preview.evidenceSpanCount,
    estimatedBytes: preview.estimatedBytes,
    cutDigest: preview.cutDigest,
    status: preview.status,
    createdAtMs: preview.createdAtMs,
    expiresAtMs: preview.expiresAtMs,
  };
}

function exportErrorResponse(
  reply: FastifyReply,
  error: unknown,
  sendError: SendError,
): FastifyReply | undefined {
  if (error instanceof ExportPreviewInvalid) {
    if (error.reason === 'NOT_FOUND') {
      return sendError(reply, 404, error.code, { reason: error.reason });
    }
    if (error.reason === 'EXPIRED') {
      return sendError(reply, 410, error.code, { reason: error.reason });
    }
    return sendError(reply, 409, error.code, { reason: error.reason });
  }
  if (error instanceof ExportPreviewTooLarge) return sendError(reply, 413, error.code);
  if (error instanceof ExportDiskSpaceInsufficient) return sendError(reply, 413, error.code);
  if (error instanceof ExportDestinationInvalid) return sendError(reply, 400, error.code);
  if (error instanceof ExportOperationInProgress) return sendError(reply, 409, error.code);
  if (error instanceof ExportCancelled) return sendError(reply, 409, error.code);
  if (error instanceof ExportCutStale || error instanceof ExportIntegrityViolation) {
    return sendError(reply, 409, error.code);
  }
  return undefined;
}

/**
 * Human-readable export routes (P2-01E Part 2). Preview creation and the
 * confirm/start command are the only mutations; the status GET is a pure
 * read of the process-local tracker, and cancel only aborts the in-flight
 * run. The durable preview truth stays with the DataLifecycle owner.
 */
export function registerExportRoutes(context: ExportRouteContext): void {
  const { app, options, requireWebSession, sendError } = context;

  app.post('/api/v1/exports/preview', async (request, reply) => {
    const parsed = ExportPreviewCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EXPORT_COMMAND_INVALID');
    try {
      const preview = options.humanReadableExport.createPreview({
        requestId: parsed.data.requestId,
        userId: options.userControl.getState().userId,
        includeEvidence: parsed.data.includeEvidence,
      });
      return ExportPreviewResponseSchema.parse({ preview: previewView(preview) });
    } catch (error) {
      const mapped = exportErrorResponse(reply, error, sendError);
      if (mapped !== undefined) return mapped;
      throw error;
    }
  });

  app.post('/api/v1/exports', async (request, reply) => {
    const parsed = ExportStartCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'EXPORT_COMMAND_INVALID');
    const userId = options.userControl.getState().userId;
    const preview = options.humanReadableExport.previewByRequest(
      userId,
      parsed.data.previewRequestId,
    );
    if (preview === null) return sendError(reply, 404, 'EXPORT_PREVIEW_NOT_FOUND');
    try {
      options.humanReadableExport.start({
        previewId: preview.previewId,
        userId,
        destinationPath: parsed.data.destinationPath,
      });
      return ExportStatusResponseSchema.parse({ status: options.humanReadableExport.status() });
    } catch (error) {
      const mapped = exportErrorResponse(reply, error, sendError);
      if (mapped !== undefined) return mapped;
      throw error;
    }
  });

  app.get('/api/v1/exports/current', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return ExportStatusResponseSchema.parse({ status: options.humanReadableExport.status() });
  });

  app.post('/api/v1/exports/current/cancel', async (_request, reply) => {
    if (!options.humanReadableExport.cancel()) {
      return sendError(reply, 409, 'EXPORT_NOT_RUNNING');
    }
    return ExportStatusResponseSchema.parse({ status: options.humanReadableExport.status() });
  });
}
