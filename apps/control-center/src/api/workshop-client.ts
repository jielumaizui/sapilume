import {
  BrowserCognitionCommandResponseSchema,
  WorkshopChangesResponseSchema,
  WorkshopDetailResponseSchema,
  WorkshopResponseSchema,
  type BrowserCognitionCommandResponse,
  type WorkshopChangesResponse,
  type WorkshopDetailResponse,
  type WorkshopResponse,
} from '@sapilume/core/control-center/workshop-contract';
import { BrowserSessionTransport, browserSessionTransport, queryOf } from './transport';

export class WorkshopClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  submitCognitionCommand(input: {
    operation: 'REMEMBER' | 'DISTILL' | 'CORRECT' | 'FORGET';
    commandText: string;
    evidenceRefs?: string[] | undefined;
    exactQuote?: string | undefined;
    cognitionId?: string | undefined;
    expectedRevisionId?: string | undefined;
    idempotencyKey: string;
  }): Promise<BrowserCognitionCommandResponse> {
    return this.transport.enqueueCommand(async () =>
      BrowserCognitionCommandResponseSchema.parse(
        await this.transport.command('/api/v1/cognition-commands', {
          ...input,
          evidenceRefs: input.evidenceRefs ?? null,
          exactQuote: input.exactQuote ?? null,
          cognitionId: input.cognitionId ?? null,
          expectedRevisionId: input.expectedRevisionId ?? null,
        }),
      ),
    );
  }

  cognitionCommandStatus(
    operationId: string,
    signal?: AbortSignal,
  ): Promise<BrowserCognitionCommandResponse> {
    return this.transport.read(
      BrowserCognitionCommandResponseSchema,
      `/api/v1/cognition-commands/${encodeURIComponent(operationId)}`,
      undefined,
      signal,
    );
  }

  cognitionOperations(
    input: {
      cursor?: string | undefined;
      limit?: number | undefined;
      states?: string | undefined;
    },
    signal?: AbortSignal,
  ): Promise<WorkshopResponse> {
    return this.transport.read(
      WorkshopResponseSchema,
      '/api/v1/cognition-operations',
      queryOf(input),
      signal,
    );
  }

  workshopChanges(
    watermark: number,
    signal?: AbortSignal,
  ): Promise<WorkshopChangesResponse> {
    return this.transport.read(
      WorkshopChangesResponseSchema,
      '/api/v1/cognition-operations/changes',
      { watermark: String(watermark) },
      signal,
    );
  }

  cognitionOperationDetail(
    operationId: string,
    signal?: AbortSignal,
  ): Promise<WorkshopDetailResponse> {
    return this.transport.read(
      WorkshopDetailResponseSchema,
      `/api/v1/cognition-operations/${encodeURIComponent(operationId)}`,
      undefined,
      signal,
    );
  }
}

export const workshopClient = new WorkshopClient();
