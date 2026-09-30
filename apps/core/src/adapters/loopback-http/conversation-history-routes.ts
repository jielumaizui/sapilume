import { z } from 'zod';
import type {
  ConversationHistoryRangeRecord,
  ConversationHistoryStreamRecord,
  HistoryImportOperationRecord,
  HistoryImportPreviewRecord,
} from '../../modules/source-evidence/source-conversation-history-contract.js';
import {
  ConversationHistoryDiscoveryGap,
  ConversationHistoryPreviewInvalid,
  ConversationHistoryRangeNotImportable,
  ConversationHistoryReaderDrift,
  ConversationHistoryReadUnauthorized,
  ConversationHistoryRegistrationInvalid,
  ConversationHistoryStreamUnknown,
} from '../../modules/source-evidence/source-conversation-history-contract.js';
import { recordActivityAfterCommit } from '../../support/activity-log-support.js';
import {
  ConfirmHistoryImportPreviewCommandSchema,
  ConfirmHistoryImportPreviewResponseSchema,
  type ConversationHistoryRangeView,
  ConversationHistoryStreamDetailResponseSchema,
  ConversationHistoryStreamsResponseSchema,
  type ConversationHistoryStreamView,
  CreateHistoryImportPreviewCommandSchema,
  DiscoverConversationHistoryRangesCommandSchema,
  DiscoverConversationHistoryRangesResponseSchema,
  DiscoverConversationHistorySessionsCommandSchema,
  DiscoverConversationHistorySessionsResponseSchema,
  HistoryImportOperationResponseSchema,
  type HistoryImportOperationView,
  HistoryImportPreviewDisplaySchema,
  HistoryImportPreviewResponseSchema,
  type HistoryImportPreviewView,
  RequestHistoryImportCommandSchema,
} from './contracts/conversation-history.js';
import type { VerticalRouteContext } from './route-context.js';

type ConversationHistoryRouteContext = VerticalRouteContext<
  'activityLog' | 'conversationHistoryDiscovery' | 'needsAttention' | 'sourceEvidence' | 'transaction' | 'userControl',
  'requireWebSession' | 'requestSignal'
>;

const encodeStreamCursor = (createdAtMs: number, historyStreamId: string): string =>
  Buffer.from(JSON.stringify([createdAtMs, historyStreamId]), 'utf8').toString('base64url');
const decodeStreamCursor = (
  cursor: string | undefined,
): {
  createdAtMs: number;
  historyStreamId: string;
} | null => {
  if (cursor === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 2 ||
      !Number.isSafeInteger(parsed[0]) ||
      parsed[0] < 0 ||
      typeof parsed[1] !== 'string' ||
      parsed[1].length === 0
    )
      return null;
    return { createdAtMs: parsed[0], historyStreamId: parsed[1] };
  } catch {
    return null;
  }
};

const encodeRangeCursor = (rangeSeq: number): string => Buffer.from(String(rangeSeq), 'utf8').toString('base64url');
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
 * Conversation history routes. Discovery commands delegate to the registered
 * adapter and SourceEvidence owner; every GET remains a pure owner read.
 */
export function registerConversationHistoryRoutes(context: ConversationHistoryRouteContext): void {
  const { app, options, requireWebSession, requestSignal, sendError } = context;

  const previewErrorStatus = (error: ConversationHistoryPreviewInvalid): 404 | 409 | 410 => {
    if (error.reason === 'NOT_FOUND') return 404;
    if (error.reason === 'EXPIRED') return 410;
    return 409;
  };

  app.get('/api/v1/conversation-history/streams', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const query = z
      .object({
        agentRegistrationId: z.string().min(1).optional(),
        cursor: z.string().min(1).max(4_096).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(50),
      })
      .strict()
      .safeParse(request.query);
    if (!query.success) return sendError(reply, 400, 'CONVERSATION_HISTORY_QUERY_INVALID');
    const cursor = decodeStreamCursor(query.data.cursor);
    if (query.data.cursor !== undefined && cursor === null) {
      return sendError(reply, 400, 'CONVERSATION_HISTORY_CURSOR_INVALID');
    }
    const page = options.sourceEvidence.conversationHistory.historyStreamsPage({
      userId: options.userControl.getState().userId,
      agentRegistrationId: query.data.agentRegistrationId ?? null,
      afterCreatedAtMs: cursor?.createdAtMs ?? null,
      afterHistoryStreamId: cursor?.historyStreamId ?? null,
      limit: query.data.limit + 1,
    });
    const streams = page.slice(0, query.data.limit);
    const last = streams.at(-1);
    return ConversationHistoryStreamsResponseSchema.parse({
      streams: streams.map(streamView),
      nextCursor: page.length > query.data.limit && last !== undefined ? encodeStreamCursor(last.createdAtMs, last.historyStreamId) : null,
    });
  });

  app.post('/api/v1/conversation-history/session-discoveries', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = DiscoverConversationHistorySessionsCommandSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONVERSATION_HISTORY_SESSION_DISCOVERY_INVALID');
    }
    try {
      const result = await options.conversationHistoryDiscovery.discoverSessions({
        agentRegistrationId: parsed.data.agentRegistrationId,
        signal: requestSignal(request),
        deadlineAtMs: Date.now() + 15_000,
      });
      return DiscoverConversationHistorySessionsResponseSchema.parse(result);
    } catch (error) {
      if (error instanceof ConversationHistoryReadUnauthorized) return sendError(reply, 403, error.code);
      if (error instanceof ConversationHistoryRegistrationInvalid) return sendError(reply, 409, error.code);
      if (error instanceof ConversationHistoryReaderDrift) return sendError(reply, 409, error.code);
      throw error;
    }
  });

  app.post('/api/v1/conversation-history/streams/:streamId/discovery', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ streamId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    const parsed = DiscoverConversationHistoryRangesCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) {
      return sendError(reply, 400, 'CONVERSATION_HISTORY_RANGE_DISCOVERY_INVALID');
    }
    try {
      const result = await options.sourceEvidence.conversationHistory.discoverHistoryRanges({
        historyStreamId: params.data.streamId,
        restart: parsed.data.restart,
        signal: requestSignal(request),
      });
      return DiscoverConversationHistoryRangesResponseSchema.parse({
        ...result,
        stream: streamView(result.stream),
      });
    } catch (error) {
      if (error instanceof ConversationHistoryStreamUnknown) return sendError(reply, 404, error.code);
      if (error instanceof ConversationHistoryReadUnauthorized) return sendError(reply, 403, error.code);
      if (error instanceof ConversationHistoryDiscoveryGap) return sendError(reply, 409, error.code);
      if (error instanceof ConversationHistoryReaderDrift) return sendError(reply, 409, error.code);
      throw error;
    }
  });

  app.get('/api/v1/conversation-history/streams/:streamId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ streamId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    const query = z
      .object({
        cursor: z.string().min(1).max(4_096).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(100),
      })
      .strict()
      .safeParse(request.query);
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
      nextCursor: page.length > query.data.limit && last !== undefined ? encodeRangeCursor(last.rangeSeq) : null,
      totalRanges: owner.countHistoryRanges(stream.historyStreamId),
    });
  });

  app.post('/api/v1/conversation-history/streams/:streamId/import-previews', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ streamId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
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
      if (error instanceof ConversationHistoryReaderDrift) return sendError(reply, 409, error.code);
      if (error instanceof ConversationHistoryPreviewInvalid) {
        return sendError(reply, previewErrorStatus(error), error.code, { reason: error.reason });
      }
      throw error;
    }
  });

  app.post('/api/v1/conversation-history/import-previews/:requestId/confirm', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ requestId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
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
      await recordActivityAfterCommit(
        options,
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
      if (error instanceof ConversationHistoryReaderDrift) return sendError(reply, 409, error.code);
      if (error instanceof ConversationHistoryPreviewInvalid) {
        return sendError(reply, previewErrorStatus(error), error.code, { reason: error.reason });
      }
      throw error;
    }
  });

  app.post('/api/v1/conversation-history/streams/:streamId/imports', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ streamId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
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
      await recordActivityAfterCommit(
        options,
        'HISTORY_IMPORT_REQUESTED',
        'conversation-history-stream',
        params.data.streamId,
        `history import requested (${parsed.data.historyRangeIds.length} range(s))`,
      );
      return HistoryImportOperationResponseSchema.parse({ operation: operationView(operation) });
    } catch (error) {
      if (error instanceof ConversationHistoryStreamUnknown) return sendError(reply, 404, error.code);
      if (error instanceof ConversationHistoryReaderDrift) return sendError(reply, 409, error.code);
      if (error instanceof ConversationHistoryRangeNotImportable) {
        return sendError(reply, 409, error.code);
      }
      throw error;
    }
  });

  app.get('/api/v1/conversation-history/import-operations/:operationId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ operationId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'CONVERSATION_HISTORY_OPERATION_QUERY_INVALID');
    const operation = options.sourceEvidence.conversationHistory.historyImportOperation(params.data.operationId);
    if (operation === null) return sendError(reply, 404, 'HISTORY_IMPORT_OPERATION_UNKNOWN');
    return HistoryImportOperationResponseSchema.parse({ operation: operationView(operation) });
  });
}
