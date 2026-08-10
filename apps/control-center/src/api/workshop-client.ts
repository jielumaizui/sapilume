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
    operation: 'REMEMBER' | 'DISTILL' | 'CORRECT' | 'FORGET' | 'CHANGE_SCOPE';
    commandText: string;
    projectId: string;
    evidenceRefs?: string[] | undefined;
    exactQuote?: string | undefined;
    cognitionId?: string | undefined;
    requestedScope?: 'USER_GLOBAL' | 'PROJECT' | 'PROJECT_AGENT' | undefined;
    scopeAgentRegistrationId?: string | undefined;
    scopeConfirmation?: true | undefined;
    idempotencyKey: string;
  }): Promise<BrowserCognitionCommandResponse> {
    return this.transport.enqueueCommand(async () =>
      BrowserCognitionCommandResponseSchema.parse(
        await this.transport.command('/api/v1/cognition-commands', {
          ...input,
          evidenceRefs: input.evidenceRefs ?? null,
          exactQuote: input.exactQuote ?? null,
          cognitionId: input.cognitionId ?? null,
          requestedScope: input.requestedScope ?? null,
          scopeAgentRegistrationId: input.scopeAgentRegistrationId ?? null,
          scopeConfirmation: input.scopeConfirmation ?? null,
        }),
      ),
    );
  }

  cognitionCommandStatus(
    operationId: string,
    projectId: string,
    signal?: AbortSignal,
  ): Promise<BrowserCognitionCommandResponse> {
    return this.transport.read(
      BrowserCognitionCommandResponseSchema,
      `/api/v1/cognition-commands/${encodeURIComponent(operationId)}`,
      { projectId },
      signal,
    );
  }

  cognitionOperations(
    input: {
      projectId: string;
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
    projectId: string,
    watermark: number,
    signal?: AbortSignal,
  ): Promise<WorkshopChangesResponse> {
    return this.transport.read(
      WorkshopChangesResponseSchema,
      '/api/v1/cognition-operations/changes',
      { projectId, watermark: String(watermark) },
      signal,
    );
  }

  cognitionOperationDetail(
    operationId: string,
    projectId: string,
    signal?: AbortSignal,
  ): Promise<WorkshopDetailResponse> {
    return this.transport.read(
      WorkshopDetailResponseSchema,
      `/api/v1/cognition-operations/${encodeURIComponent(operationId)}`,
      { projectId },
      signal,
    );
  }
}

export const workshopClient = new WorkshopClient();
