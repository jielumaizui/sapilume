import {
  SourceDeleteCommandSchema,
  SourceDeleteOperationResponseSchema,
  SourceDeletePreviewResponseSchema,
  SourceDeleteResponseSchema,
  SourceDetailResponseSchema,
  SourceFileImportResponseSchema,
  SourceLibraryChangesResponseSchema,
  SourceLibraryResponseSchema,
  type SourceDeleteOperationResponse,
  type SourceDeletePreviewResponse,
  type SourceDeleteResponse,
  type SourceDetailResponse,
  type SourceFileImportResponse,
  type SourceLibraryChangesResponse,
  type SourceLibraryResponse,
} from '@sapilume/core/control-center/sources-contract';
import {
  ApiCommandError,
  BrowserSessionTransport,
  browserSessionTransport,
  queryOf,
} from './transport';

export class SourcesClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  importSourceFile(input: {
    importRequestId: string;
    file: File;
    mode?: 'IMPORT_ONLY' | 'IMPORT_AND_DISTILL' | undefined;
  }): Promise<SourceFileImportResponse> {
    return this.transport.enqueueCommand(async () => {
      const form = new FormData();
      form.append('importRequestId', input.importRequestId);
      form.append('mode', input.mode ?? 'IMPORT_ONLY');
      form.append('file', input.file, input.file.name);
      return SourceFileImportResponseSchema.parse(
        await this.transport.commandForm('/api/v1/sources/files', form),
      );
    });
  }

  sources(
    input: {
      cursor?: string | undefined;
      limit?: number | undefined;
      sourceKind?: 'AGENT_CONVERSATION' | 'FILE' | 'VERIFIED_OBSERVATION' | 'USER_COMMAND' | undefined;
      coverageState?: 'WAITING' | 'PROCESSED' | 'FAILED' | undefined;
    },
    signal?: AbortSignal,
  ): Promise<SourceLibraryResponse> {
    return this.transport.read(SourceLibraryResponseSchema, '/api/v1/sources', queryOf(input), signal);
  }

  sourceDetail(
    sourceId: string,
    signal?: AbortSignal,
    evidenceSpanId?: string,
  ): Promise<SourceDetailResponse> {
    return this.transport.read(
      SourceDetailResponseSchema,
      `/api/v1/sources/${encodeURIComponent(sourceId)}`,
      evidenceSpanId === undefined ? undefined : { evidenceSpanId },
      signal,
    );
  }

  sourceChanges(
    watermark: number,
    signal?: AbortSignal,
  ): Promise<SourceLibraryChangesResponse> {
    return this.transport.read(
      SourceLibraryChangesResponseSchema,
      '/api/v1/sources/changes',
      { watermark: String(watermark) },
      signal,
    );
  }

  sourceDeleteStatus(
    sourceId: string,
    signal?: AbortSignal,
  ): Promise<SourceDeleteOperationResponse | null> {
    return this.transport.read(
      SourceDeleteOperationResponseSchema,
      `/api/v1/sources/${encodeURIComponent(sourceId)}/delete-status`,
      undefined,
      signal,
    ).catch((error: unknown) => {
      if (error instanceof ApiCommandError && error.status === 404) return null;
      throw error;
    });
  }

  sourceDeletePreview(
    sourceId: string,
    signal?: AbortSignal,
  ): Promise<SourceDeletePreviewResponse> {
    return this.transport.read(
      SourceDeletePreviewResponseSchema,
      `/api/v1/sources/${encodeURIComponent(sourceId)}/delete-preview`,
      undefined,
      signal,
    );
  }

  deleteSource(input: {
    sourceId: string;
    expectedSourceGeneration: number;
  }): Promise<SourceDeleteResponse> {
    return this.transport.enqueueCommand(async () =>
      SourceDeleteResponseSchema.parse(
        await this.transport.command(
          `/api/v1/sources/${encodeURIComponent(input.sourceId)}`,
          SourceDeleteCommandSchema.parse({
            expectedSourceGeneration: input.expectedSourceGeneration,
            confirm: true,
          }),
          'DELETE',
        ),
      ),
    );
  }

  retrySourceDelete(input: {
    operationId: string;
    expectedDeletionGeneration: number;
  }): Promise<SourceDeleteOperationResponse> {
    return this.transport.enqueueCommand(async () =>
      SourceDeleteOperationResponseSchema.parse(
        await this.transport.command(
          `/api/v1/source-deletions/${encodeURIComponent(input.operationId)}/retry`,
          {
            expectedDeletionGeneration: input.expectedDeletionGeneration,
          },
        ),
      ),
    );
  }
}

export const sourcesClient = new SourcesClient();
