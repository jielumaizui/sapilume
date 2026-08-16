import {
  ConfirmHistoryImportPreviewResponseSchema,
  ConversationHistoryStreamDetailResponseSchema,
  ConversationHistoryStreamsResponseSchema,
  DiscoverConversationHistoryRangesResponseSchema,
  DiscoverConversationHistorySessionsResponseSchema,
  HistoryImportOperationResponseSchema,
  HistoryImportPreviewResponseSchema,
  type ConfirmHistoryImportPreviewResponse,
  type ConversationHistoryStreamDetailResponse,
  type ConversationHistoryStreamsResponse,
  type DiscoverConversationHistoryRangesResponse,
  type DiscoverConversationHistorySessionsResponse,
  type HistoryImportOperationResponse,
  type HistoryImportPreviewResponse,
} from '@sapilume/core/control-center/conversation-history-contract';
import { BrowserSessionTransport, browserSessionTransport, queryOf } from './transport';

/** Browser client for the conversation history vertical (P2-01D). */
export class ConversationHistoryClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  conversationHistoryStreams(
    input: {
      agentRegistrationId?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    } = {},
    signal?: AbortSignal,
  ): Promise<ConversationHistoryStreamsResponse> {
    return this.transport.read(
      ConversationHistoryStreamsResponseSchema,
      '/api/v1/conversation-history/streams',
      queryOf(input),
      signal,
    );
  }

  discoverSessions(
    agentRegistrationId: string,
    signal?: AbortSignal,
  ): Promise<DiscoverConversationHistorySessionsResponse> {
    return this.transport.enqueueCommand(`history-session-discovery:${agentRegistrationId}`, async () =>
      DiscoverConversationHistorySessionsResponseSchema.parse(
        await this.transport.command(
          '/api/v1/conversation-history/session-discoveries',
          { agentRegistrationId },
          'POST',
          signal,
        ),
      ));
  }

  discoverRanges(
    streamId: string,
    restart: boolean,
    signal?: AbortSignal,
  ): Promise<DiscoverConversationHistoryRangesResponse> {
    return this.transport.enqueueCommand(`history-range-discovery:${streamId}`, async () =>
      DiscoverConversationHistoryRangesResponseSchema.parse(
        await this.transport.command(
          `/api/v1/conversation-history/streams/${encodeURIComponent(streamId)}/discovery`,
          { restart },
          'POST',
          signal,
        ),
      ));
  }

  conversationHistoryStream(
    streamId: string,
    input: { cursor?: string | undefined; limit?: number | undefined } = {},
    signal?: AbortSignal,
  ): Promise<ConversationHistoryStreamDetailResponse> {
    return this.transport.read(
      ConversationHistoryStreamDetailResponseSchema,
      `/api/v1/conversation-history/streams/${encodeURIComponent(streamId)}`,
      queryOf(input),
      signal,
    );
  }

  createHistoryImportPreview(
    streamId: string,
    requestId: string,
  ): Promise<HistoryImportPreviewResponse> {
    return this.transport.enqueueCommand(`history-import-preview:${streamId}`, async () =>
      HistoryImportPreviewResponseSchema.parse(
        await this.transport.command(
          `/api/v1/conversation-history/streams/${encodeURIComponent(streamId)}/import-previews`,
          { requestId },
        ),
      ));
  }

  confirmHistoryImportPreview(requestId: string): Promise<ConfirmHistoryImportPreviewResponse> {
    return this.transport.enqueueCommand(`history-import-confirm:${requestId}`, async () =>
      ConfirmHistoryImportPreviewResponseSchema.parse(
        await this.transport.command(
          `/api/v1/conversation-history/import-previews/${encodeURIComponent(requestId)}/confirm`,
          { confirm: true },
        ),
      ));
  }

  requestHistoryImport(
    streamId: string,
    historyRangeIds: readonly string[],
  ): Promise<HistoryImportOperationResponse> {
    return this.transport.enqueueCommand(`history-import:${streamId}`, async () =>
      HistoryImportOperationResponseSchema.parse(
        await this.transport.command(
          `/api/v1/conversation-history/streams/${encodeURIComponent(streamId)}/imports`,
          { historyRangeIds: [...historyRangeIds] },
        ),
      ));
  }

  historyImportOperation(
    operationId: string,
    signal?: AbortSignal,
  ): Promise<HistoryImportOperationResponse> {
    return this.transport.read(
      HistoryImportOperationResponseSchema,
      `/api/v1/conversation-history/import-operations/${encodeURIComponent(operationId)}`,
      undefined,
      signal,
    );
  }
}

export const conversationHistoryClient = new ConversationHistoryClient();
