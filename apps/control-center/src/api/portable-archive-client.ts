import {
  PortableArchivePreviewResponseSchema,
  PortableArchiveStatusResponseSchema,
  type PortableArchivePreviewResponse,
  type PortableArchiveStatusResponse,
} from '@sapilume/core/control-center/portable-archive-contract';
import { BrowserSessionTransport, browserSessionTransport } from './transport';

/** Browser transport for the durable SAPPA01 export operation. */
export class PortableArchiveClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  preview(): Promise<PortableArchivePreviewResponse> {
    return this.transport.enqueueCommand('portable-archive-preview', async () =>
      PortableArchivePreviewResponseSchema.parse(
        await this.transport.command('/api/v1/portable-archives/preview', {}),
      ));
  }

  start(input: {
    operationId: string;
    passphrase: string;
    destinationPath: string;
  }): Promise<PortableArchiveStatusResponse> {
    return this.transport.enqueueCommand(`portable-archive-start:${input.operationId}`, async () =>
      PortableArchiveStatusResponseSchema.parse(await this.transport.command(
        `/api/v1/portable-archives/${encodeURIComponent(input.operationId)}/start`,
        { passphrase: input.passphrase, destinationPath: input.destinationPath },
      )));
  }

  status(operationId: string, signal?: AbortSignal): Promise<PortableArchiveStatusResponse> {
    return this.transport.read(
      PortableArchiveStatusResponseSchema,
      `/api/v1/portable-archives/${encodeURIComponent(operationId)}`,
      undefined,
      signal,
    );
  }

  cancel(operationId: string): Promise<PortableArchiveStatusResponse> {
    return this.transport.enqueueCommand(`portable-archive-cancel:${operationId}`, async () =>
      PortableArchiveStatusResponseSchema.parse(await this.transport.command(
        `/api/v1/portable-archives/${encodeURIComponent(operationId)}/cancel`,
      )));
  }
}

export const portableArchiveClient = new PortableArchiveClient();
