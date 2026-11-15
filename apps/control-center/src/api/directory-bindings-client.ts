import {
  type DirectoryBindingDetailResponse,
  DirectoryBindingDetailResponseSchema,
  type DirectoryBindingLookupResponse,
  DirectoryBindingLookupResponseSchema,
  type DirectoryBindingMutationResponse,
  DirectoryBindingMutationResponseSchema,
  type DirectoryBindingPreviewResponse,
  DirectoryBindingPreviewResponseSchema,
  type DirectoryBindingsResponse,
  DirectoryBindingsResponseSchema,
  type DirectoryScanResponse,
  DirectoryScanResponseSchema,
  type RetireDirectoryBindingResponse,
  RetireDirectoryBindingResponseSchema,
} from '@sapilume/core/control-center/directory-bindings-contract';
import { type BrowserSessionTransport, browserSessionTransport, queryOf } from './transport';

/** Browser client for the directory binding vertical (P2-01C). */
export class DirectoryBindingsClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  previewDirectoryBinding(rootPath: string, signal?: AbortSignal): Promise<DirectoryBindingPreviewResponse> {
    return this.transport.enqueueCommand('directory-binding-preview', async () =>
      DirectoryBindingPreviewResponseSchema.parse(await this.transport.command('/api/v1/directory-bindings/preview', { rootPath }, 'POST', signal)),
    );
  }

  bindDirectory(input: { rootPath: string }): Promise<DirectoryBindingMutationResponse> {
    return this.transport.enqueueCommand('directory-binding-bind', async () =>
      DirectoryBindingMutationResponseSchema.parse(
        await this.transport.command('/api/v1/directory-bindings', {
          rootPath: input.rootPath,
          confirm: true,
        }),
      ),
    );
  }

  directoryBindings(input: { cursor?: string | undefined } = {}, signal?: AbortSignal): Promise<DirectoryBindingsResponse> {
    return this.transport.read(DirectoryBindingsResponseSchema, '/api/v1/directory-bindings', queryOf(input), signal);
  }

  async directoryBindingByRoot(rootPath: string, signal?: AbortSignal): Promise<DirectoryBindingLookupResponse> {
    return DirectoryBindingLookupResponseSchema.parse(await this.transport.command('/api/v1/directory-bindings/lookup', { rootPath }, 'POST', signal));
  }

  async activeDirectoryBindings(signal?: AbortSignal): Promise<readonly DirectoryBindingsResponse['bindings'][number][]> {
    const bindings: DirectoryBindingsResponse['bindings'] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      signal?.throwIfAborted();
      const page = await this.directoryBindings(cursor === undefined ? {} : { cursor }, signal);
      signal?.throwIfAborted();
      bindings.push(...page.bindings.filter((binding) => binding.state === 'ACTIVE'));
      if (page.nextCursor === null || page.bindings.some((binding) => binding.state !== 'ACTIVE')) return bindings;
      if (page.bindings.length === 0 || seenCursors.has(page.nextCursor)) throw new Error('DIRECTORY_BINDING_CURSOR_NO_PROGRESS');
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
  }

  directoryBinding(
    bindingId: string,
    input: { cursor?: string | undefined; limit?: number | undefined } = {},
    signal?: AbortSignal,
  ): Promise<DirectoryBindingDetailResponse> {
    return this.transport.read(DirectoryBindingDetailResponseSchema, `/api/v1/directory-bindings/${encodeURIComponent(bindingId)}`, queryOf(input), signal);
  }

  requestDirectoryScan(bindingId: string): Promise<DirectoryScanResponse> {
    return this.transport.enqueueCommand(`directory-scan:${bindingId}`, async () =>
      DirectoryScanResponseSchema.parse(
        await this.transport.command(`/api/v1/directory-bindings/${encodeURIComponent(bindingId)}/scans`, {
          confirm: true,
        }),
      ),
    );
  }

  retireDirectoryBinding(bindingId: string, confirm: boolean, expectedDrainSourceCount?: number): Promise<RetireDirectoryBindingResponse> {
    return this.transport.enqueueCommand(`directory-retire:${bindingId}`, async () =>
      RetireDirectoryBindingResponseSchema.parse(
        await this.transport.command(`/api/v1/directory-bindings/${encodeURIComponent(bindingId)}/retire`, {
          confirm,
          ...(expectedDrainSourceCount === undefined ? {} : { expectedDrainSourceCount }),
        }),
      ),
    );
  }
}

export const directoryBindingsClient = new DirectoryBindingsClient();
