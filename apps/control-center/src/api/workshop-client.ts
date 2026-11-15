import {
  BrowserCognitionCommandResponseSchema,
  CognitionOrganizationResponseSchema,
  CognitionTopicSchema,
  CognitionCollectionSchema,
  CognitionOrganizationMutationResponseSchema,
  CognitionOrganizationCatalogResponseSchema,
  WorkshopDetailResponseSchema,
  WorkshopResponseSchema,
  WorkshopQualityFindingResponseSchema,
  type BrowserCognitionCommandResponse,
  type CognitionOrganizationResponse,
  type WorkshopDetailResponse,
  type WorkshopResponse,
  type WorkshopQualityFindingResponse,
} from '@sapilume/core/control-center/workshop-contract';
import { type BrowserSessionTransport, browserSessionTransport, queryOf } from './transport';

export class WorkshopClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  submitCognitionCommand(
    input: {
      operation: 'REMEMBER' | 'DISTILL' | 'CORRECT' | 'FORGET';
      commandText: string;
      evidenceRefs?: string[] | undefined;
      exactQuote?: string | undefined;
      cognitionId?: string | undefined;
      expectedRevisionId?: string | undefined;
      useForEvolution?: boolean | undefined;
      modelPurpose?: 'COGNITION_INTERPRETATION' | 'JUDGMENT_STANDARD_EXTRACTION' | undefined;
      idempotencyKey: string;
    },
    signal?: AbortSignal,
  ): Promise<BrowserCognitionCommandResponse> {
    return this.transport.enqueueCommand(
      input.cognitionId === undefined ? `cognition-command:${input.idempotencyKey}` : `cognition:${input.cognitionId}`,
      async () => {
        // Cancellation can prevent a queued send, but cannot undo accepted Core work.
        signal?.throwIfAborted();
        return BrowserCognitionCommandResponseSchema.parse(
          await this.transport.command('/api/v1/cognition-commands', {
            ...input,
            evidenceRefs: input.evidenceRefs ?? null,
            exactQuote: input.exactQuote ?? null,
            cognitionId: input.cognitionId ?? null,
            expectedRevisionId: input.expectedRevisionId ?? null,
          }),
        );
      },
    );
  }

  cognitionCommandReceipt(idempotencyKey: string, signal?: AbortSignal): Promise<BrowserCognitionCommandResponse> {
    return this.transport.read(
      BrowserCognitionCommandResponseSchema,
      `/api/v1/cognition-command-receipts/${encodeURIComponent(idempotencyKey)}`,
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
    return this.transport.read(WorkshopResponseSchema, '/api/v1/cognition-operations', queryOf(input), signal);
  }

  cognitionQualityFindings(
    input: {
      cursor?: string | undefined;
      limit?: number | undefined;
      statuses?: string | undefined;
    } = {},
    signal?: AbortSignal,
  ): Promise<WorkshopQualityFindingResponse> {
    return this.transport.read(WorkshopQualityFindingResponseSchema, '/api/v1/cognition-quality-findings', queryOf(input), signal);
  }

  cognitionOperationDetail(
    operationId: string,
    input: { cursor?: string | undefined; limit?: number | undefined } = {},
    signal?: AbortSignal,
  ): Promise<WorkshopDetailResponse> {
    return this.transport.read(WorkshopDetailResponseSchema, `/api/v1/cognition-operations/${encodeURIComponent(operationId)}`, queryOf(input), signal);
  }

  cognitionOrganization(
    cognitionId: string,
    input: { cursor?: string | undefined; limit?: number | undefined } = {},
    signal?: AbortSignal,
  ): Promise<CognitionOrganizationResponse> {
    return this.transport.read(
      CognitionOrganizationResponseSchema,
      `/api/v1/cognitions/${encodeURIComponent(cognitionId)}/organization`,
      queryOf(input),
      signal,
    );
  }

  organizationCatalog(
    input: { kind: 'TOPICS' | 'SUGGESTED_TOPICS' | 'COLLECTIONS'; cursor?: string | undefined; limit?: number | undefined },
    signal?: AbortSignal,
  ) {
    return this.transport.read(CognitionOrganizationCatalogResponseSchema, '/api/v1/cognition-organization-catalog', queryOf(input), signal);
  }

  confirmTopic(topicId: string, displayName: string) {
    return this.transport.enqueueCommand(`topic:${topicId}`, async () =>
      CognitionTopicSchema.parse(await this.transport.command(`/api/v1/topics/${encodeURIComponent(topicId)}`, { displayName }, 'PATCH')),
    );
  }

  renameCollection(collectionId: string, displayName: string) {
    return this.transport.enqueueCommand(`collection:${collectionId}`, async () =>
      CognitionCollectionSchema.parse(await this.transport.command(`/api/v1/collections/${encodeURIComponent(collectionId)}`, { displayName }, 'PATCH')),
    );
  }

  deleteCollection(collectionId: string) {
    return this.transport.enqueueCommand(`collection:${collectionId}`, async () =>
      CognitionOrganizationMutationResponseSchema.parse(
        await this.transport.command(`/api/v1/collections/${encodeURIComponent(collectionId)}`, undefined, 'DELETE'),
      ),
    );
  }

  nestCollection(parentCollectionId: string, childCollectionId: string) {
    return this.transport.enqueueCommand(`collection:${parentCollectionId}`, async () =>
      CognitionOrganizationMutationResponseSchema.parse(
        await this.transport.command(
          `/api/v1/collections/${encodeURIComponent(parentCollectionId)}/children/${encodeURIComponent(childCollectionId)}`,
          undefined,
          'PUT',
        ),
      ),
    );
  }

  unnestCollection(parentCollectionId: string, childCollectionId: string) {
    return this.transport.enqueueCommand(`collection:${parentCollectionId}`, async () =>
      CognitionOrganizationMutationResponseSchema.parse(
        await this.transport.command(
          `/api/v1/collections/${encodeURIComponent(parentCollectionId)}/children/${encodeURIComponent(childCollectionId)}`,
          undefined,
          'DELETE',
        ),
      ),
    );
  }

  createTopic(cognitionId: string, displayName: string, idempotencyKey: string): Promise<CognitionOrganizationResponse> {
    return this.transport.enqueueCommand(`cognition:${cognitionId}`, async () =>
      CognitionOrganizationResponseSchema.parse(
        await this.transport.command(`/api/v1/cognitions/${encodeURIComponent(cognitionId)}/topics`, {
          displayName,
          idempotencyKey,
        }),
      ),
    );
  }

  removeTopic(cognitionId: string, topicId: string): Promise<CognitionOrganizationResponse> {
    return this.transport.enqueueCommand(`cognition:${cognitionId}`, async () =>
      CognitionOrganizationResponseSchema.parse(
        await this.transport.command(`/api/v1/cognitions/${encodeURIComponent(cognitionId)}/topics/${encodeURIComponent(topicId)}`, undefined, 'DELETE'),
      ),
    );
  }

  addTopic(cognitionId: string, topicId: string): Promise<CognitionOrganizationResponse> {
    return this.transport.enqueueCommand(`cognition:${cognitionId}`, async () =>
      CognitionOrganizationResponseSchema.parse(
        await this.transport.command(`/api/v1/cognitions/${encodeURIComponent(cognitionId)}/topics/${encodeURIComponent(topicId)}`, undefined, 'PUT'),
      ),
    );
  }

  createCollection(cognitionId: string, displayName: string, idempotencyKey: string): Promise<CognitionOrganizationResponse> {
    return this.transport.enqueueCommand(`cognition:${cognitionId}`, async () =>
      CognitionOrganizationResponseSchema.parse(
        await this.transport.command(`/api/v1/cognitions/${encodeURIComponent(cognitionId)}/collections`, {
          displayName,
          idempotencyKey,
        }),
      ),
    );
  }

  removeCollection(cognitionId: string, collectionId: string): Promise<CognitionOrganizationResponse> {
    return this.transport.enqueueCommand(`cognition:${cognitionId}`, async () =>
      CognitionOrganizationResponseSchema.parse(
        await this.transport.command(
          `/api/v1/cognitions/${encodeURIComponent(cognitionId)}/collections/${encodeURIComponent(collectionId)}`,
          undefined,
          'DELETE',
        ),
      ),
    );
  }

  addCollection(cognitionId: string, collectionId: string): Promise<CognitionOrganizationResponse> {
    return this.transport.enqueueCommand(`cognition:${cognitionId}`, async () =>
      CognitionOrganizationResponseSchema.parse(
        await this.transport.command(`/api/v1/cognitions/${encodeURIComponent(cognitionId)}/collections/${encodeURIComponent(collectionId)}`, undefined, 'PUT'),
      ),
    );
  }

  setDeliveryException(cognitionId: string, agentRegistrationId: string, decision: 'INHERIT' | 'ALLOW' | 'DENY'): Promise<CognitionOrganizationResponse> {
    return this.transport.enqueueCommand(`cognition:${cognitionId}`, async () =>
      CognitionOrganizationResponseSchema.parse(
        await this.transport.command(
          `/api/v1/cognitions/${encodeURIComponent(cognitionId)}/delivery-exceptions/${encodeURIComponent(agentRegistrationId)}`,
          { decision },
          'PATCH',
        ),
      ),
    );
  }
}

export const workshopClient = new WorkshopClient();
