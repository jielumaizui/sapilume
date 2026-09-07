import {
  SourceDeleteCommandSchema,
  type SourceDeleteOperationResponse,
  SourceDeleteOperationResponseSchema,
  SourceDeletePreviewCommandSchema,
  type SourceDeletePreviewItemsResponse,
  SourceDeletePreviewItemsResponseSchema,
  type SourceDeletePreviewResponse,
  SourceDeletePreviewResponseSchema,
  type SourceDeleteResponse,
  SourceDeleteResponseSchema,
  type SourceDetailResponse,
  SourceDetailResponseSchema,
  type SourceFileImportResponse,
  SourceFileImportResponseSchema,
  type SourceFolder,
  type SourceFolderDeleteResponse,
  SourceFolderDeleteResponseSchema,
  SourceFolderSchema,
  type SourceFoldersResponse,
  SourceFoldersResponseSchema,
  type SourceLibraryResponse,
  SourceLibraryResponseSchema,
  type SourceOrganizationResponse,
  SourceOrganizationResponseSchema,
} from '@sapilume/core/control-center/sources-contract';
import { ApiCommandError, type ApiPath, type BrowserSessionTransport, browserSessionTransport, queryOf } from './transport';

export const SOURCE_DELETE_STATUS_ROUTE = {
  prefix: '/api/v1/sources/',
  suffix: '/delete-status',
} as const;

export function sourceDeleteStatusPath(sourceId: string): ApiPath {
  return `${SOURCE_DELETE_STATUS_ROUTE.prefix}${encodeURIComponent(sourceId)}${SOURCE_DELETE_STATUS_ROUTE.suffix}`;
}

export class SourcesClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  importSourceFile(input: {
    importRequestId: string;
    file: File;
    mode?: 'IMPORT_ONLY' | 'IMPORT_AND_DISTILL' | undefined;
    target?: { sourceId: string; expectedSourceRevisionId: string } | undefined;
  }): Promise<SourceFileImportResponse> {
    return this.transport.enqueueCommand(
      input.target === undefined ? `source-import:${input.importRequestId}` : `source:${input.target.sourceId}`,
      async () => {
        const form = new FormData();
        form.append('importRequestId', input.importRequestId);
        form.append('mode', input.mode ?? 'IMPORT_ONLY');
        if (input.target !== undefined) {
          form.append('sourceId', input.target.sourceId);
          form.append('expectedSourceRevisionId', input.target.expectedSourceRevisionId);
        }
        form.append('file', input.file, input.file.name);
        return SourceFileImportResponseSchema.parse(await this.transport.commandForm('/api/v1/sources/files', form));
      },
    );
  }

  sources(
    input: {
      cursor?: string | undefined;
      limit?: number | undefined;
      sourceKind?: 'AGENT_CONVERSATION' | 'FILE' | 'VERIFIED_OBSERVATION' | 'USER_COMMAND' | undefined;
      coverageState?: 'WAITING' | 'PROCESSED' | 'FAILED' | undefined;
      folderId?: string | undefined;
      originAgentId?: string | undefined;
      receivedAfterMs?: number | undefined;
      receivedBeforeMs?: number | undefined;
    },
    signal?: AbortSignal,
  ): Promise<SourceLibraryResponse> {
    return this.transport.read(SourceLibraryResponseSchema, '/api/v1/sources', queryOf(input), signal);
  }

  sourceFolders(signal?: AbortSignal): Promise<SourceFoldersResponse> {
    return this.transport.read(SourceFoldersResponseSchema, '/api/v1/source-folders', undefined, signal);
  }

  createSourceFolder(input: { parentFolderId: string | null; displayName: string }): Promise<SourceFolder> {
    return this.transport.enqueueCommand('source-folders', async () => SourceFolderSchema.parse(await this.transport.command('/api/v1/source-folders', input)));
  }

  updateSourceFolder(input: { folderId: string; parentFolderId: string | null; displayName: string; expectedFolderRevision: number }): Promise<SourceFolder> {
    const { folderId, ...command } = input;
    return this.transport.enqueueCommand(`source-folder:${folderId}`, async () =>
      SourceFolderSchema.parse(await this.transport.command(`/api/v1/source-folders/${encodeURIComponent(folderId)}`, command, 'PATCH')),
    );
  }

  deleteSourceFolder(input: { folderId: string; expectedFolderRevision: number }): Promise<SourceFolderDeleteResponse> {
    return this.transport.enqueueCommand(`source-folder:${input.folderId}`, async () =>
      SourceFolderDeleteResponseSchema.parse(
        await this.transport.command(
          `/api/v1/source-folders/${encodeURIComponent(input.folderId)}`,
          { expectedFolderRevision: input.expectedFolderRevision },
          'DELETE',
        ),
      ),
    );
  }

  organizeSource(input: {
    sourceId: string;
    displayName: string | null;
    folderId: string | null;
    expectedOrganizationRevision: number;
  }): Promise<SourceOrganizationResponse> {
    const { sourceId, ...command } = input;
    return this.transport.enqueueCommand(`source:${sourceId}`, async () =>
      SourceOrganizationResponseSchema.parse(await this.transport.command(`/api/v1/sources/${encodeURIComponent(sourceId)}/organization`, command, 'PATCH')),
    );
  }

  sourceDetail(
    sourceId: string,
    input: {
      evidenceSpanId?: string | undefined;
      spanCursor?: string | undefined;
      limit?: number | undefined;
    } = {},
    signal?: AbortSignal,
  ): Promise<SourceDetailResponse> {
    return this.transport.read(SourceDetailResponseSchema, `/api/v1/sources/${encodeURIComponent(sourceId)}`, queryOf(input), signal);
  }

  sourceDeleteStatus(sourceId: string, signal?: AbortSignal): Promise<SourceDeleteOperationResponse | null> {
    return this.transport.read(SourceDeleteOperationResponseSchema, sourceDeleteStatusPath(sourceId), undefined, signal).catch((error: unknown) => {
      if (error instanceof ApiCommandError && error.status === 404) return null;
      throw error;
    });
  }

  sourceDeletePreview(
    input: { sourceId: string } & (
      | { mode: 'DELETE_SOURCE_KEEP_COGNITION'; expectedSourceGeneration: number }
      | {
          mode: 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS';
          expectedSourceGeneration: number;
          requestId: string;
        }
    ),
    signal?: AbortSignal,
  ): Promise<SourceDeletePreviewResponse> {
    const { sourceId, ...command } = input;
    return this.transport.enqueueCommand(`source:${sourceId}`, async () =>
      SourceDeletePreviewResponseSchema.parse(
        await this.transport.command(
          `/api/v1/sources/${encodeURIComponent(sourceId)}/deletion-previews`,
          SourceDeletePreviewCommandSchema.parse(command),
          'POST',
          signal,
        ),
      ),
    );
  }

  sourceDeletePreviewItems(
    input: {
      previewId: string;
      afterOrdinal?: number | undefined;
      limit?: number | undefined;
    },
    signal?: AbortSignal,
  ): Promise<SourceDeletePreviewItemsResponse> {
    return this.transport.read(
      SourceDeletePreviewItemsResponseSchema,
      `/api/v1/source-deletion-previews/${encodeURIComponent(input.previewId)}/items`,
      queryOf({ afterOrdinal: input.afterOrdinal ?? -1, limit: input.limit ?? 100 }),
      signal,
    );
  }

  deleteSource(
    input: { sourceId: string } & (
      | { mode: 'DELETE_SOURCE_KEEP_COGNITION'; expectedSourceGeneration: number }
      | { mode: 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS'; previewId: string }
    ),
  ): Promise<SourceDeleteResponse> {
    const { sourceId, ...command } = input;
    return this.transport.enqueueCommand(`source:${sourceId}`, async () =>
      SourceDeleteResponseSchema.parse(
        await this.transport.command(
          `/api/v1/sources/${encodeURIComponent(sourceId)}`,
          SourceDeleteCommandSchema.parse({
            ...command,
            confirm: true,
          }),
          'DELETE',
        ),
      ),
    );
  }

  retrySourceDelete(input: { operationId: string; expectedDeletionGeneration: number }): Promise<SourceDeleteOperationResponse> {
    return this.transport.enqueueCommand(`source-deletion:${input.operationId}`, async () =>
      SourceDeleteOperationResponseSchema.parse(
        await this.transport.command(`/api/v1/source-deletions/${encodeURIComponent(input.operationId)}/retry`, {
          expectedDeletionGeneration: input.expectedDeletionGeneration,
        }),
      ),
    );
  }
}

export const sourcesClient = new SourcesClient();
