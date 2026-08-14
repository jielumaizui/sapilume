import { z } from 'zod';
import {
  ConfirmHistoryImportPreviewCommandSchema,
  ConfirmHistoryImportPreviewResponseSchema,
  ConversationHistoryStreamDetailResponseSchema,
  ConversationHistoryStreamsResponseSchema,
  CreateHistoryImportPreviewCommandSchema,
  HistoryImportOperationResponseSchema,
  HistoryImportPreviewDisplaySchema,
  HistoryImportPreviewResponseSchema,
  RequestHistoryImportCommandSchema,
  type ConversationHistoryRangeView,
  type ConversationHistoryStreamView,
  type HistoryImportOperationView,
  type HistoryImportPreviewView,
} from './contracts/conversation-history.js';
import type { VerticalRouteContext } from './route-context.js';
import type {
  ConversationHistoryRangeRecord,
  ConversationHistoryStreamRecord,
  HistoryImportOperationRecord,
  HistoryImportPreviewRecord,
} from '../../modules/source-evidence/source-conversation-history-contract.js';
import {
  ConversationHistoryPreviewInvalid,
  ConversationHistoryRangeNotImportable,
  ConversationHistoryStreamUnknown,
} from '../../modules/source-evidence/source-conversation-history-contract.js';

type ConversationHistoryRouteContext = VerticalRouteContext<
  | 'activityLog'
  | 'sourceEvidence'
  | 'userControl',
  'requireWebSession'
>;

const encodeRangeCursor = (rangeSeq: number): string =>
  Buffer.from(String(rangeSeq), 'utf8').toString('base64url');
const decodeRangeCursor = (cursor: string | undefined): number | null => {
  if (cursor === undefined) return null;
  try {
    const decoded = Number(Buffer.from(cursor, 'base64url').toString('utf8'));
    return Number.isSafeInteger(decoded) && decoded >= 0 ? decoded : null;
  } catch {
    return null;
  }
};

function streamView(stream: ConversationHistoryStreamRecord): ConversationHistoryStreamView {
  return {
    historyStreamId: stream.historyStreamId,
    agentRegistrationId: stream.agentRegistrationId,
    connectorInstallationId: stream.connectorInstallationId,
    surfaceId: stream.surfaceId,
    nativeSessionId: stream.nativeSessionId,
    readerId: stream.readerId,
    readerVersion: stream.readerVersion,
    state: stream.state,
    createdAtMs: stream.createdAtMs,
    updatedAtMs: stream.updatedAtMs,
  };
}

function rangeView(range: ConversationHistoryRangeRecord): ConversationHistoryRangeView {
  return {
    historyRangeId: range.historyRangeId,
    nativeRangeKey: range.nativeRangeKey,
    rangeSeq: range.rangeSeq,
    fidelity: range.fidelity,
    missingReason: range.missingReason,
    compressionSource: range.compressionSource,
    estimatedLossNote: range.estimatedLossNote,
    plannedEventCount: range.plannedEventCount,
    importedEventCount: range.importedEventCount,
    importState: range.importState,
    importOperationId: range.importOperationId,
  };
}

function operationView(operation: HistoryImportOperationRecord): HistoryImportOperationView {
  return {
    operationId: operation.operationId,
    historyStreamId: operation.historyStreamId,
    state: operation.state,
    plannedEventCount: operation.plannedEventCount,
    importedEventCount: operation.importedEventCount,
    lastErrorCode: operation.lastErrorCode,
    startedAtMs: operation.startedAtMs,
    finishedAtMs: operation.finishedAtMs,
    createdAtMs: operation.createdAtMs,
  };
}

function previewView(preview: HistoryImportPreviewRecord): HistoryImportPreviewView {
  return {
    previewId: preview.previewId,
    requestId: preview.requestId,
    historyStreamId: preview.historyStreamId,
    rangeSetDigest: preview.rangeSetDigest,
    compressedRangeCount: preview.compressedRangeCount,
    plannedEventCount: preview.plannedEventCount,
    display: HistoryImportPreviewDisplaySchema.parse(JSON.parse(preview.displayJson)),
    status: preview.status,
    createdAtMs: preview.createdAtMs,
    expiresAtMs: preview.expiresAtMs,
    importOperationId: preview.importOperationId,
  };
}

/**
 * Conversation history routes (P2-01D Part 2). Discovery stays with the
 * reader/owner path (never HTTP); these routes operate on streams a reader
 * already registered. Every GET is a pure owner read (zero writes); the
 * preview/confirm/import commands are the only mutations.
 */
export function registerConversationHistoryRoutes(context: ConversationHistoryRouteContext): void {
  const { app, options, requireWebSession, sendError } = context;

  const previewErrorStatus = (error: ConversationHistoryPreviewInvalid): 404 | 409 | 410 => {
    if (error.reason === 'NOT_FOUND') return 404;
    if (error.reason === 'EXPIRED') return 410;
    return 409;
  };

  app.get('/api/v1/conversation-history/streams', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const streams = options.sourceEvidence.conversationHistory
      .listHistoryStreams(options.userControl.getState().userId);
    return ConversationHistoryStreamsResponseSchema.parse({
      streams: streams.map(streamView),
    });
  });

  app.get('/api/v1/conversation-history/streams/:streamId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ streamId: z.string().min(1) }).strict().safeParse(request.params);
    const query = z.object({
      cursor: z.string().min(1).max(4_096).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(100),
    }).strict().safeParse(request.query);
    if (!params.success || !query.success) {
      return sendError(reply, 400, 'CONVERSATION_HISTORY_QUERY_INVALID');
    }
    if (query.data.cursor !== undefined && decodeRangeCursor(query.data.cursor) === null) {
      return sendError(reply, 400, 'CONVERSATION_HISTORY_CURSOR_INVALID');
    }
    const owner = options.sourceEvidence.conversationHistory;
    const stream = owner.historyStream(params.data.streamId);
    if (stream === null) return sendError(reply, 404, 'CONVERSATION_HISTORY_STREAM_UNKNOWN');
    const page = owner.historyRangesPage({
      historyStreamId: stream.historyStreamId,
      afterRangeSeq: decodeRangeCursor(query.data.cursor),
      limit: query.data.limit + 1,
    });
    const ranges = page.slice(0, query.data.limit);
    const last = ranges.at(-1);
    return ConversationHistoryStreamDetailResponseSchema.parse({
      stream: streamView(stream),
      ranges: ranges.map(rangeView),
      nextCursor: page.length > query.data.limit && last !== undefined
        ? encodeRangeCursor(last.rangeSeq)
        : null,
      totalRanges: owner.countHistoryRanges(stream.historyStreamId),
    });
  });

  app.post('/api/v1/conversation-history/streams/:streamId/import-previews', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ streamId: z.string().min(1) }).strict().safeParse(request.params);
    const parsed = CreateHistoryImportPreviewCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) {
      return sendError(reply, 400, 'CONVERSATION_HISTORY_PREVIEW_COMMAND_INVALID');
    }
    try {
      const preview = options.sourceEvidence.conversationHistory.createHistoryImportPreview({
        requestId: parsed.data.requestId,
        userId: options.userControl.getState().userId,
        historyStreamId: params.data.streamId,
      });
      return HistoryImportPreviewResponseSchema.parse({ preview: previewView(preview) });
    } catch (error) {
      if (error instanceof ConversationHistoryStreamUnknown) return sendError(reply, 404, error.code);
      if (error instanceof ConversationHistoryPreviewInvalid) {
        return sendError(reply, previewErrorStatus(error), error.code, { reason: error.reason });
      }
      throw error;
    }
  });

  app.post('/api/v1/conversation-history/import-previews/:requestId/confirm', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ requestId: z.string().min(1) }).strict().safeParse(request.params);
    const parsed = ConfirmHistoryImportPreviewCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) {
      return sendError(reply, 400, 'CONVERSATION_HISTORY_CONFIRM_COMMAND_INVALID');
    }
    const owner = options.sourceEvidence.conversationHistory;
    const userId = options.userControl.getState().userId;
    const existing = owner.historyImportPreviewByRequest(userId, params.data.requestId);
    if (existing === null) return sendError(reply, 404, 'HISTORY_IMPORT_PREVIEW_INVALID');
    try {
      const operation = owner.confirmHistoryImportPreview({
        previewId: existing.previewId,
        userId,
      });
      options.activityLog.record(
        'HISTORY_IMPORT_CONFIRMED',
        'conversation-history-stream',
        existing.historyStreamId,
        `compressed history import confirmed (${existing.compressedRangeCount} range(s))`,
      );
      const confirmed = owner.historyImportPreview(existing.previewId);
      if (confirmed === null) return sendError(reply, 404, 'HISTORY_IMPORT_PREVIEW_INVALID');
      return ConfirmHistoryImportPreviewResponseSchema.parse({
        preview: previewView(confirmed),
        operation: operationView(operation),
      });
    } catch (error) {
      if (error instanceof ConversationHistoryPreviewInvalid) {
        return sendError(reply, previewErrorStatus(error), error.code, { reason: error.reason });
      }
      throw error;
    }
  });

  app.post('/api/v1/conversation-history/streams/:streamId/imports', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ streamId: z.string().min(1) }).strict().safeParse(request.params);
    const parsed = RequestHistoryImportCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) {
      return sendError(reply, 400, 'CONVERSATION_HISTORY_IMPORT_COMMAND_INVALID');
    }
    try {
      const operation = options.sourceEvidence.conversationHistory.requestHistoryImport({
        userId: options.userControl.getState().userId,
        historyStreamId: params.data.streamId,
        historyRangeIds: parsed.data.historyRangeIds,
      });
      options.activityLog.record(
        'HISTORY_IMPORT_REQUESTED',
        'conversation-history-stream',
        params.data.streamId,
        `history import requested (${parsed.data.historyRangeIds.length} range(s))`,
      );
      return HistoryImportOperationResponseSchema.parse({ operation: operationView(operation) });
    } catch (error) {
      if (error instanceof ConversationHistoryStreamUnknown) return sendError(reply, 404, error.code);
      if (error instanceof ConversationHistoryRangeNotImportable) {
        return sendError(reply, 409, error.code);
      }
      throw error;
    }
  });

  app.get('/api/v1/conversation-history/import-operations/:operationId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ operationId: z.string().min(1) }).strict().safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'CONVERSATION_HISTORY_OPERATION_QUERY_INVALID');
    const operation = options.sourceEvidence.conversationHistory
      .historyImportOperation(params.data.operationId);
    if (operation === null) return sendError(reply, 404, 'HISTORY_IMPORT_OPERATION_UNKNOWN');
    return HistoryImportOperationResponseSchema.parse({ operation: operationView(operation) });
  });
}
