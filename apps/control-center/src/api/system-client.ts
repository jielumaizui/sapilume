import {
  BackupCreateResponseSchema,
  BackupOperationProgressSchema,
  BackupRestoreResponseSchema,
  DiagnosticsRecheckResponseSchema,
  F1DiagnosticsResponseSchema,
  NeedsAttentionPageSchema,
  type ControlCenterSession,
  type DiagnosticsRecheckResponse,
} from '@sapilume/core/control-center/system-contract';
import { BrowserSessionTransport, browserSessionTransport } from './transport';

export class SystemClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  private sessionLoadInFlight: {
    generation: number;
    request: Promise<ControlCenterSession>;
  } | null = null;

  loadSession(): Promise<ControlCenterSession> {
    const generation = this.transport.commandGeneration;
    if (this.sessionLoadInFlight?.generation === generation) {
      return this.sessionLoadInFlight.request;
    }
    const request = this.transport.loadSession();
    const inFlight = { generation, request };
    this.sessionLoadInFlight = inFlight;
    request.then(
      () => this.clearSessionLoad(inFlight),
      () => this.clearSessionLoad(inFlight),
    );
    return request;
  }

  recheckDiagnostics(): Promise<DiagnosticsRecheckResponse> {
    return this.transport.enqueueCommand('diagnostics', async () =>
      DiagnosticsRecheckResponseSchema.parse(
        await this.transport.command('/api/v1/diagnostics/recheck'),
      ),
    );
  }

  createBackup(destinationPath?: string) {
    return this.transport.enqueueCommand('backup', async () =>
      BackupCreateResponseSchema.parse(
        await this.transport.command(
          '/api/v1/backup/create',
          destinationPath === undefined ? {} : { destinationPath },
        ),
      ),
    );
  }

  restoreBackup(path: string) {
    return this.transport.enqueueCommand('backup', async () => {
      const result = BackupRestoreResponseSchema.parse(
        await this.transport.command('/api/v1/backup/restore', {
          path,
        }),
      );
      this.transport.adoptRestoredSession(result.session);
      return result;
    });
  }

  backupProgress(signal?: AbortSignal) {
    return this.transport.read(
      BackupOperationProgressSchema,
      '/api/v1/backup/status',
      undefined,
      signal,
    );
  }

  consumeRestoreCompleted(): 'none' | 'verified' {
    return this.transport.consumeRestoreCompleted() ? 'verified' : 'none';
  }

  f1Diagnostics(signal?: AbortSignal) {
    return this.transport.read(F1DiagnosticsResponseSchema, '/api/v1/diagnostics/f1', undefined, signal);
  }

  needsAttention(cursor?: string, signal?: AbortSignal) {
    return this.transport.read(
      NeedsAttentionPageSchema,
      '/api/v1/needs-attention',
      cursor === undefined ? undefined : { cursor },
      signal,
    );
  }

  async dismissNeedsAttention(issueId: string): Promise<void> {
    await this.transport.enqueueCommand(`needs-attention:${issueId}`, () =>
      this.transport.command('/api/v1/needs-attention/dismiss', { issueId }),
    );
  }

  private clearSessionLoad(inFlight: {
    generation: number;
    request: Promise<ControlCenterSession>;
  }): void {
    if (this.sessionLoadInFlight === inFlight) this.sessionLoadInFlight = null;
  }
}

export const systemClient = new SystemClient();
