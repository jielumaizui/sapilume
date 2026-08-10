import {
  DisplayCacheVersionResponseSchema,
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
    projectId: string;
    importRequestId: string;
    file: File;
    mode?: 'IMPORT_ONLY' | 'IMPORT_AND_DISTILL' | undefined;
  }): Promise<SourceFileImportResponse> {
    return this.transport.enqueueCommand(async () => {
      const form = new FormData();
      form.append('projectId', input.projectId);
      form.append('importRequestId', input.importRequestId);
      form.append('mode', input.mode ?? 'IMPORT_ONLY');
      form.append('file', input.file, input.file.name);
      return SourceFileImportResponseSchema.parse(
        await this.transport.commandForm('/api/v1/sources/files', form),
      );
    });
  }

  displayCacheVersion(projectId: string, signal?: AbortSignal) {
    return this.transport.read(
      DisplayCacheVersionResponseSchema,
      '/api/v1/display-cache-version',
      { projectId },
      signal,
    );
  }

  sources(
    input: {
      projectId: string;
      cursor?: string | undefined;
      limit?: number | undefined;
      sourceKind?: 'AGENT_CONVERSATION' | 'MANUAL_FILE' | undefined;
      coverageState?: 'WAITING' | 'PROCESSED' | 'FAILED' | undefined;
    },
    signal?: AbortSignal,
  ): Promise<SourceLibraryResponse> {
    return this.transport.read(SourceLibraryResponseSchema, '/api/v1/sources', queryOf(input), signal);
  }

  sourceDetail(
    sourceId: string,
    projectId: string,
    signal?: AbortSignal,
    evidenceSpanId?: string,
  ): Promise<SourceDetailResponse> {
    return this.transport.read(
      SourceDetailResponseSchema,
      `/api/v1/sources/${encodeURIComponent(sourceId)}`,
      { projectId, ...(evidenceSpanId === undefined ? {} : { evidenceSpanId }) },
      signal,
    );
  }

  sourceChanges(
    projectId: string,
    watermark: number,
    signal?: AbortSignal,
  ): Promise<SourceLibraryChangesResponse> {
    return this.transport.read(
      SourceLibraryChangesResponseSchema,
      '/api/v1/sources/changes',
      { projectId, watermark: String(watermark) },
      signal,
    );
  }

  sourceDeleteStatus(
    sourceId: string,
    projectId: string,
    signal?: AbortSignal,
  ): Promise<SourceDeleteOperationResponse | null> {
    return this.transport.read(
      SourceDeleteOperationResponseSchema,
      `/api/v1/sources/${encodeURIComponent(sourceId)}/delete-status`,
      { projectId },
      signal,
    ).catch((error: unknown) => {
      if (error instanceof ApiCommandError && error.status === 404) return null;
      throw error;
    });
  }

  sourceDeletePreview(
    sourceId: string,
    projectId: string,
    signal?: AbortSignal,
  ): Promise<SourceDeletePreviewResponse> {
    return this.transport.read(
      SourceDeletePreviewResponseSchema,
      `/api/v1/sources/${encodeURIComponent(sourceId)}/delete-preview`,
      { projectId },
      signal,
    );
  }

  deleteSource(input: {
    sourceId: string;
    projectId: string;
    expectedSourceGeneration: number;
  }): Promise<SourceDeleteResponse> {
    return this.transport.enqueueCommand(async () =>
      SourceDeleteResponseSchema.parse(
        await this.transport.command(
          `/api/v1/sources/${encodeURIComponent(input.sourceId)}`,
          SourceDeleteCommandSchema.parse({
            projectId: input.projectId,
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
    projectId: string;
    expectedDeletionGeneration: number;
  }): Promise<SourceDeleteOperationResponse> {
    return this.transport.enqueueCommand(async () =>
      SourceDeleteOperationResponseSchema.parse(
        await this.transport.command(
          `/api/v1/source-deletions/${encodeURIComponent(input.operationId)}/retry`,
          {
            projectId: input.projectId,
            expectedDeletionGeneration: input.expectedDeletionGeneration,
          },
        ),
      ),
    );
  }
}

export const sourcesClient = new SourcesClient();
