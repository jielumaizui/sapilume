import {
  BackupCreateResponseSchema,
  BackupPreviewSchema,
  BackupRestoreReceiptResponseSchema,
  BackupRestoreResponseSchema,
  DiagnosticsRecheckResponseSchema,
  F1DiagnosticsResponseSchema,
  type ControlCenterSession,
  type DiagnosticsRecheckResponse,
} from '@sapilume/core/control-center/system-contract';
import {
  ApiCommandError,
  BrowserSessionTransport,
  browserSessionTransport,
} from './transport';

export class SystemClient {
  constructor(private readonly transport: BrowserSessionTransport = browserSessionTransport) {}

  private sessionLoadInFlight: {
    generation: number;
    request: Promise<ControlCenterSession>;
  } | null = null;
  private restoreReceiptCheckInFlight: Promise<'none' | 'verified' | 'unverified'> | null = null;

  loadSession(): Promise<ControlCenterSession> {
    const generation = this.transport.commandGeneration;
    if (this.sessionLoadInFlight?.generation === generation) {
      return this.sessionLoadInFlight.request;
    }
    const request = this.transport.enqueue(() => this.transport.loadSession());
    const inFlight = { generation, request };
    this.sessionLoadInFlight = inFlight;
    request.then(
      () => this.clearSessionLoad(inFlight),
      () => this.clearSessionLoad(inFlight),
    );
    return request;
  }

  recheckDiagnostics(): Promise<DiagnosticsRecheckResponse> {
    return this.transport.enqueueCommand(async () =>
      DiagnosticsRecheckResponseSchema.parse(
        await this.transport.command('/api/v1/diagnostics/recheck'),
      ),
    );
  }

  createBackup(destinationPath?: string) {
    return this.transport.enqueueCommand(async () =>
      BackupCreateResponseSchema.parse(
        await this.transport.command(
          '/api/v1/backup/create',
          destinationPath === undefined ? {} : { destinationPath },
        ),
      ),
    );
  }

  restoreBackup(path: string, confirmReintroduceOldData: boolean) {
    return this.transport.enqueueCommand(async () => {
      const result = BackupRestoreResponseSchema.parse(
        await this.transport.command('/api/v1/backup/restore', {
          path,
          confirmReintroduceOldData,
        }),
      );
      this.transport.rememberRestoreReceipt(result.receipt);
      return result;
    });
  }

  consumePendingRestoreReceipt(): Promise<'none' | 'verified' | 'unverified'> {
    if (this.restoreReceiptCheckInFlight !== null) return this.restoreReceiptCheckInFlight;
    const receipt = this.transport.restoreReceipt();
    if (receipt === null) return Promise.resolve('none');
    const request = this.transport.enqueueCommand(async () => {
      const result = BackupRestoreReceiptResponseSchema.parse(
        await this.transport.command('/api/v1/backup/restore/receipt', { receipt }),
      );
      this.transport.forgetRestoreReceipt();
      return result.verified ? 'verified' : 'unverified';
    });
    this.restoreReceiptCheckInFlight = request;
    request.then(
      () => this.clearRestoreReceiptCheck(request),
      () => this.clearRestoreReceiptCheck(request),
    );
    return request;
  }

  backupPreviewOf(error: unknown) {
    if (error instanceof ApiCommandError && error.code === 'RESTORE_MAY_REINTRODUCE_OLD_DATA') {
      const parsed = BackupPreviewSchema.safeParse(error.details?.['backup']);
      return parsed.success ? parsed.data : null;
    }
    return null;
  }

  f1Diagnostics(signal?: AbortSignal) {
    return this.transport.read(F1DiagnosticsResponseSchema, '/api/v1/diagnostics/f1', undefined, signal);
  }

  async dismissNeedsAttention(issueId: string): Promise<void> {
    await this.transport.enqueueCommand(() =>
      this.transport.command('/api/v1/needs-attention/dismiss', { issueId }),
    );
  }

  private clearSessionLoad(inFlight: {
    generation: number;
    request: Promise<ControlCenterSession>;
  }): void {
    if (this.sessionLoadInFlight === inFlight) this.sessionLoadInFlight = null;
  }

  private clearRestoreReceiptCheck(
    request: Promise<'none' | 'verified' | 'unverified'>,
  ): void {
    if (this.restoreReceiptCheckInFlight === request) this.restoreReceiptCheckInFlight = null;
  }
}

export const systemClient = new SystemClient();
