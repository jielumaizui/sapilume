import {
  DirectoryBindingDetailResponseSchema,
  DirectoryBindingMutationResponseSchema,
  DirectoryBindingPreviewResponseSchema,
  DirectoryBindingsResponseSchema,
  DirectoryScanResponseSchema,
  RetireDirectoryBindingResponseSchema,
  type DirectoryBindingDetailResponse,
  type DirectoryBindingMutationResponse,
  type DirectoryBindingPreviewResponse,
  type DirectoryBindingsResponse,
  type DirectoryScanResponse,
  type RetireDirectoryBindingResponse,
} from '@sapilume/core/control-center/directory-bindings-contract';
import { BrowserSessionTransport, browserSessionTransport, queryOf } from './transport';

/** Browser client for the directory binding vertical (P2-01C). */
export class DirectoryBindingsClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  previewDirectoryBinding(rootPath: string): Promise<DirectoryBindingPreviewResponse> {
    return this.transport.enqueueCommand('directory-binding-preview', async () =>
      DirectoryBindingPreviewResponseSchema.parse(
        await this.transport.command('/api/v1/directory-bindings/preview', { rootPath }),
      ));
  }

  bindDirectory(input: { rootPath: string }): Promise<DirectoryBindingMutationResponse> {
    return this.transport.enqueueCommand('directory-binding-bind', async () =>
      DirectoryBindingMutationResponseSchema.parse(
        await this.transport.command('/api/v1/directory-bindings', {
          rootPath: input.rootPath,
          confirm: true,
        }),
      ));
  }

  directoryBindings(signal?: AbortSignal): Promise<DirectoryBindingsResponse> {
    return this.transport.read(
      DirectoryBindingsResponseSchema,
      '/api/v1/directory-bindings',
      undefined,
      signal,
    );
  }

  directoryBinding(
    bindingId: string,
    input: { cursor?: string | undefined; limit?: number | undefined } = {},
    signal?: AbortSignal,
  ): Promise<DirectoryBindingDetailResponse> {
    return this.transport.read(
      DirectoryBindingDetailResponseSchema,
      `/api/v1/directory-bindings/${encodeURIComponent(bindingId)}`,
      queryOf(input),
      signal,
    );
  }

  requestDirectoryScan(bindingId: string): Promise<DirectoryScanResponse> {
    return this.transport.enqueueCommand(`directory-scan:${bindingId}`, async () =>
      DirectoryScanResponseSchema.parse(
        await this.transport.command(
          `/api/v1/directory-bindings/${encodeURIComponent(bindingId)}/scans`,
          { confirm: true },
        ),
      ));
  }

  retireDirectoryBinding(
    bindingId: string,
    confirm: boolean,
    expectedDrainSourceCount?: number,
  ): Promise<RetireDirectoryBindingResponse> {
    return this.transport.enqueueCommand(`directory-retire:${bindingId}`, async () =>
      RetireDirectoryBindingResponseSchema.parse(
        await this.transport.command(
          `/api/v1/directory-bindings/${encodeURIComponent(bindingId)}/retire`,
          { confirm, ...(expectedDrainSourceCount === undefined ? {} : { expectedDrainSourceCount }) },
        ),
      ));
  }
}

export const directoryBindingsClient = new DirectoryBindingsClient();
