import {
  type PortableArchiveCurrentResponse,
  PortableArchiveCurrentResponseSchema,
  type PortableArchivePreviewResponse,
  PortableArchivePreviewResponseSchema,
  type PortableArchiveStatusResponse,
  PortableArchiveStatusResponseSchema,
} from '@sapilume/core/control-center/portable-archive-contract';
import {
  type PortableRestoreAcceptedResponse,
  PortableRestoreAcceptedResponseSchema,
  type PortableRestoreCancelledResponse,
  PortableRestoreCancelledResponseSchema,
  type PortableRestorePreviewResponse,
  PortableRestorePreviewResponseSchema,
} from '@sapilume/core/control-center/portable-restore-contract';
import { type BrowserSessionTransport, browserSessionTransport } from './transport';

/** Browser transport for the durable SAPPA01 export operation. */
export class PortableArchiveClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  preview(): Promise<PortableArchivePreviewResponse> {
    return this.transport.enqueueCommand('portable-archive-preview', async () =>
      PortableArchivePreviewResponseSchema.parse(await this.transport.command('/api/v1/portable-archives/preview', {})),
    );
  }

  start(input: { operationId: string; passphrase: string; destinationPath: string }): Promise<PortableArchiveStatusResponse> {
    return this.transport.enqueueCommand(`portable-archive-start:${input.operationId}`, async () =>
      PortableArchiveStatusResponseSchema.parse(
        await this.transport.command(`/api/v1/portable-archives/${encodeURIComponent(input.operationId)}/start`, {
          passphrase: input.passphrase,
          destinationPath: input.destinationPath,
        }),
      ),
    );
  }

  current(signal?: AbortSignal): Promise<PortableArchiveCurrentResponse> {
    return this.transport.read(PortableArchiveCurrentResponseSchema, '/api/v1/portable-archives/current', undefined, signal);
  }

  status(operationId: string, signal?: AbortSignal): Promise<PortableArchiveStatusResponse> {
    return this.transport.read(PortableArchiveStatusResponseSchema, `/api/v1/portable-archives/${encodeURIComponent(operationId)}`, undefined, signal);
  }

  cancel(operationId: string): Promise<PortableArchiveStatusResponse> {
    return this.transport.enqueueCommand(`portable-archive-cancel:${operationId}`, async () =>
      PortableArchiveStatusResponseSchema.parse(await this.transport.command(`/api/v1/portable-archives/${encodeURIComponent(operationId)}/cancel`)),
    );
  }

  previewRestore(input: { archivePath: string; passphrase: string }): Promise<PortableRestorePreviewResponse> {
    return this.transport.enqueueCommand('portable-restore-preview', async () =>
      PortableRestorePreviewResponseSchema.parse(await this.transport.command('/api/v1/portable-restores/preview', input)),
    );
  }

  confirmRestore(input: {
    operationId: string;
    previewBindingDigest: string;
    archivePath: string;
    passphrase: string;
  }): Promise<PortableRestoreAcceptedResponse> {
    return this.transport.enqueueCommand(`portable-restore-confirm:${input.operationId}`, async () =>
      PortableRestoreAcceptedResponseSchema.parse(
        await this.transport.command(`/api/v1/portable-restores/${encodeURIComponent(input.operationId)}/confirm`, {
          previewBindingDigest: input.previewBindingDigest,
          archivePath: input.archivePath,
          passphrase: input.passphrase,
        }),
      ),
    );
  }

  cancelRestore(operationId: string): Promise<PortableRestoreCancelledResponse> {
    return this.transport.enqueueCommand(`portable-restore-cancel:${operationId}`, async () =>
      PortableRestoreCancelledResponseSchema.parse(await this.transport.command(`/api/v1/portable-restores/${encodeURIComponent(operationId)}/cancel`)),
    );
  }
}

export const portableArchiveClient = new PortableArchiveClient();
