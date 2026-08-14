import {
  ExportPreviewResponseSchema,
  ExportStatusResponseSchema,
  type ExportPreviewResponse,
  type ExportStatusResponse,
} from '@sapilume/core/control-center/exports-contract';
import { BrowserSessionTransport, browserSessionTransport } from './transport';

/** Browser client for the human-readable export vertical (P2-01E). */
export class ExportsClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  previewExport(input: {
    requestId: string;
    includeEvidence: boolean;
  }): Promise<ExportPreviewResponse> {
    return this.transport.enqueueCommand('export-preview', async () =>
      ExportPreviewResponseSchema.parse(
        await this.transport.command('/api/v1/exports/preview', input),
      ));
  }

  startExport(input: {
    previewRequestId: string;
    destinationPath?: string | undefined;
  }): Promise<ExportStatusResponse> {
    return this.transport.enqueueCommand('export-run', async () =>
      ExportStatusResponseSchema.parse(
        await this.transport.command('/api/v1/exports', input),
      ));
  }

  exportStatus(signal?: AbortSignal): Promise<ExportStatusResponse> {
    return this.transport.read(
      ExportStatusResponseSchema,
      '/api/v1/exports/current',
      undefined,
      signal,
    );
  }

  cancelExport(): Promise<ExportStatusResponse> {
    return this.transport.enqueueCommand('export-cancel', async () =>
      ExportStatusResponseSchema.parse(
        await this.transport.command('/api/v1/exports/current/cancel'),
      ));
  }
}

export const exportsClient = new ExportsClient();
