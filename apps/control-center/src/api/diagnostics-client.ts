import {
  DiagnosticsFullResponseSchema,
  F1DiagnosticsResponseSchema,
  StorageSummaryResponseSchema,
  StorageCleanupResponseSchema,
  SupportBundleCreateResponseSchema,
  SupportBundlePreviewSchema,
  type DiagnosticsFullResponse,
} from '@sapilume/core/control-center/diagnostics-contract';
import { type BrowserSessionTransport, browserSessionTransport } from './transport';

/** Lazy System-page client; diagnostics code is absent from session bootstrap. */
export class DiagnosticsClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  recheck(): Promise<DiagnosticsFullResponse> {
    return this.transport.enqueueCommand('diagnostics', async () =>
      DiagnosticsFullResponseSchema.parse(await this.transport.command('/api/v1/diagnostics/recheck')),
    );
  }

  previewSupportBundle() {
    return this.transport.enqueueCommand('diagnostics-support-preview', async () =>
      SupportBundlePreviewSchema.parse(await this.transport.command('/api/v1/diagnostics/support/preview')),
    );
  }

  createSupportBundle(previewId: string, destinationPath: string) {
    return this.transport.enqueueCommand('diagnostics-support', async () =>
      SupportBundleCreateResponseSchema.parse(await this.transport.command('/api/v1/diagnostics/support/create', { previewId, destinationPath })),
    );
  }

  summary(signal?: AbortSignal) {
    return this.transport.read(F1DiagnosticsResponseSchema, '/api/v1/diagnostics/f1', undefined, signal);
  }

  storageSummary(signal?: AbortSignal) {
    return this.transport.read(StorageSummaryResponseSchema, '/api/v1/diagnostics/storage', undefined, signal);
  }

  cleanupStorage() {
    return this.transport.enqueueCommand('diagnostics-storage-cleanup', async () =>
      StorageCleanupResponseSchema.parse(await this.transport.command('/api/v1/diagnostics/storage/cleanup')),
    );
  }
}

export const diagnosticsClient = new DiagnosticsClient();
