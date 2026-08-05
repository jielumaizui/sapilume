import {
  AgentsCommandResponseSchema,
  BackupCreateResponseSchema,
  BackupPreviewSchema,
  BackupRestoreResponseSchema,
  BackupRestoreReceiptResponseSchema,
  ControlCenterErrorSchema,
  ControlCenterSessionBootstrapSchema,
  ControlCenterSessionSchema,
  WEB_SESSION_HEADER,
  type ControlCenterSession,
} from '@sapilume/core/control-center-contract';
import type { AgentConnectionPreference } from '@sapilume/core/user-control-contract';
import {
  ProjectCommandResponseSchema,
  UserControlCommandResponseSchema,
  type Locale,
} from '@sapilume/core/user-control-contract';

const WEB_SESSION_STORAGE_KEY = 'sapilume.web-session.v1';
const RESTORE_RECEIPT_STORAGE_KEY = 'sapilume.restore-receipt.v1';

type CommandPath =
  | '/api/v1/agents/reprobe'
  | '/api/v1/backup/create'
  | '/api/v1/backup/restore'
  | '/api/v1/backup/restore/receipt'
  | '/api/v1/needs-attention/dismiss'
  | '/api/v1/user-control/agents/default-project'
  | '/api/v1/user-control/agents/preference'
  | '/api/v1/user-control/agents/project-mappings'
  | '/api/v1/user-control/agents/project-mappings/remove'
  | '/api/v1/user-control/agents/rebind'
  | '/api/v1/user-control/locale'
  | '/api/v1/user-control/onboarding/bookmark'
  | '/api/v1/user-control/onboarding/complete'
  | '/api/v1/user-control/onboarding/restart'
  | '/api/v1/user-control/projects'
  | '/api/v1/user-control/projects/rename'
  | '/api/v1/user-control/projects/select';

/** A failed command whose Core-owned reason code remains available to its caller. */
export class ApiCommandError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly details: Record<string, unknown> | undefined,
  ) {
    super(`command failed with ${status}: ${code}`);
    this.name = 'ApiCommandError';
  }
}

class SessionBootstrapError extends Error {
  constructor(readonly status: number) {
    super(`session bootstrap failed: ${status}`);
    this.name = 'SessionBootstrapError';
  }
}

async function responseJson(response: Response): Promise<unknown> {
  return response.json();
}

async function commandFailure(
  response: Response,
): Promise<{ code: string; details: Record<string, unknown> | undefined }> {
  const parsed = ControlCenterErrorSchema.safeParse(await response.json().catch(() => null));
  return parsed.success
    ? { code: parsed.data.error.code, details: parsed.data.error.details }
    : { code: 'COMMAND_FAILED', details: undefined };
}

/** Owns browser credentials and never exposes a raw request interface. */
class BrowserSessionTransport {
  private pendingBootstrapTicket: string | null | undefined;
  private pendingRestoreReceipt: string | null | undefined;
  private csrfToken: string | null = null;
  private webSessionToken: string | null = null;

  async loadSession(): Promise<ControlCenterSession> {
    const ticket = this.bootstrapTicket();
    const existingToken = ticket === null ? this.loadWebSessionToken() : null;
    const response =
      ticket === null
        ? await fetch('/api/v1/session', {
            headers: existingToken === null ? {} : { [WEB_SESSION_HEADER]: existingToken },
          })
        : await fetch('/api/v1/session/bootstrap', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ticket }),
          });
    if (ticket !== null) {
      // An HTTP response proves Core saw the one-time ticket. A rejected fetch
      // leaves it pending so a user retry can resubmit it.
      this.pendingBootstrapTicket = null;
    }
    if (!response.ok) {
      throw new SessionBootstrapError(response.status);
    }

    const body = await responseJson(response);
    const session =
      ticket === null
        ? ControlCenterSessionSchema.parse(body)
        : (() => {
            const bootstrapped = ControlCenterSessionBootstrapSchema.parse(body);
            this.storeWebSessionToken(bootstrapped.sessionToken);
            const { sessionToken: _sessionToken, ...sessionWithoutToken } = bootstrapped;
            return ControlCenterSessionSchema.parse(sessionWithoutToken);
          })();
    this.csrfToken = session.csrfToken;
    return session;
  }

  async command(path: CommandPath, body?: unknown): Promise<unknown> {
    const response = await fetch(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [WEB_SESSION_HEADER]: this.loadWebSessionToken() ?? '',
        'x-sapilume-csrf': this.csrfToken ?? '',
      },
      body: JSON.stringify(body ?? {}),
    });
    if (!response.ok) {
      const failure = await commandFailure(response);
      throw new ApiCommandError(failure.code, response.status, failure.details);
    }
    return responseJson(response);
  }

  rememberRestoreReceipt(receipt: string): void {
    this.pendingRestoreReceipt = receipt;
    if (typeof window === 'undefined') return;
    try {
      window.sessionStorage?.setItem(RESTORE_RECEIPT_STORAGE_KEY, receipt);
    } catch {
      // The restore remains complete; only its post-reload notice is unavailable.
    }
  }

  restoreReceipt(): string | null {
    if (this.pendingRestoreReceipt !== undefined) return this.pendingRestoreReceipt;
    try {
      this.pendingRestoreReceipt =
        typeof window === 'undefined'
          ? null
          : (window.sessionStorage?.getItem(RESTORE_RECEIPT_STORAGE_KEY) ?? null);
    } catch {
      this.pendingRestoreReceipt = null;
    }
    return this.pendingRestoreReceipt;
  }

  forgetRestoreReceipt(): void {
    this.pendingRestoreReceipt = null;
    if (typeof window === 'undefined') return;
    try {
      window.sessionStorage?.removeItem(RESTORE_RECEIPT_STORAGE_KEY);
    } catch {
      // The in-memory owner is already cleared; stale storage cannot prove success.
    }
  }

  private loadWebSessionToken(): string | null {
    if (this.webSessionToken !== null) return this.webSessionToken;
    try {
      const originStorage = typeof window === 'undefined' ? undefined : window.localStorage;
      const legacyTabStorage = typeof window === 'undefined' ? undefined : window.sessionStorage;
      this.webSessionToken = originStorage?.getItem(WEB_SESSION_STORAGE_KEY) ?? null;
      if (this.webSessionToken === null) {
        const legacyToken = legacyTabStorage?.getItem(WEB_SESSION_STORAGE_KEY) ?? null;
        if (legacyToken !== null) {
          this.webSessionToken = legacyToken;
          originStorage?.setItem(WEB_SESSION_STORAGE_KEY, legacyToken);
          legacyTabStorage?.removeItem(WEB_SESSION_STORAGE_KEY);
        }
      }
    } catch {
      // The current page can still authenticate with an in-memory token.
    }
    return this.webSessionToken;
  }

  private storeWebSessionToken(token: string): void {
    this.webSessionToken = token;
    if (typeof window === 'undefined') return;
    try {
      window.localStorage?.setItem(WEB_SESSION_STORAGE_KEY, token);
    } catch {
      // The current page remains authenticated through the in-memory token.
    }
    try {
      window.sessionStorage?.removeItem(WEB_SESSION_STORAGE_KEY);
    } catch {
      // Legacy cleanup is best-effort when tab storage is unavailable.
    }
  }

  private bootstrapTicket(): string | null {
    if (this.pendingBootstrapTicket !== undefined) return this.pendingBootstrapTicket;
    if (typeof window === 'undefined') {
      this.pendingBootstrapTicket = null;
      return null;
    }
    const parameters = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    this.pendingBootstrapTicket = parameters.get('sapilume-bootstrap');
    if (this.pendingBootstrapTicket !== null) {
      window.history.replaceState(
        null,
        '',
        `${window.location.pathname}${window.location.search}`,
      );
    }
    return this.pendingBootstrapTicket;
  }
}

/**
 * The complete browser-facing Core interface. Calls are serialized so a stale
 * response from an earlier overlapping command cannot replace newer session state.
 */
export class ControlCenterClient {
  private readonly transport = new BrowserSessionTransport();
  private operationTail: Promise<void> = Promise.resolve();
  private commandGeneration = 0;
  private sessionLoadInFlight: {
    generation: number;
    request: Promise<ControlCenterSession>;
  } | null = null;
  private restoreReceiptCheckInFlight: Promise<'none' | 'verified' | 'unverified'> | null = null;

  loadSession(): Promise<ControlCenterSession> {
    const generation = this.commandGeneration;
    if (this.sessionLoadInFlight?.generation === generation) {
      return this.sessionLoadInFlight.request;
    }
    const request = this.enqueue(() => this.transport.loadSession());
    const inFlight = { generation, request };
    this.sessionLoadInFlight = inFlight;
    request.then(
      () => this.clearSessionLoad(inFlight),
      () => this.clearSessionLoad(inFlight),
    );
    return request;
  }

  chooseLocale(locale: Locale) {
    return this.userControlCommand('/api/v1/user-control/locale', { locale });
  }

  acknowledgeBookmark() {
    return this.userControlCommand('/api/v1/user-control/onboarding/bookmark');
  }

  completeOnboarding(locale: Locale) {
    return this.userControlCommand('/api/v1/user-control/onboarding/complete', { locale });
  }

  restartOnboarding() {
    return this.userControlCommand('/api/v1/user-control/onboarding/restart');
  }

  createProject(name: string) {
    return this.projectCommand('/api/v1/user-control/projects', { name });
  }

  renameProject(projectId: string, name: string) {
    return this.projectCommand('/api/v1/user-control/projects/rename', { projectId, name });
  }

  selectProject(projectId: string) {
    return this.projectCommand('/api/v1/user-control/projects/select', { projectId });
  }

  setAgentConnectionPreference(
    agentRegistrationId: string,
    preference: AgentConnectionPreference,
  ) {
    return this.agentsCommand('/api/v1/user-control/agents/preference', {
      agentRegistrationId,
      preference,
    });
  }

  reprobeAgents() {
    return this.agentsCommand('/api/v1/agents/reprobe');
  }

  rebindAgent(agentRegistrationId: string) {
    return this.agentsCommand('/api/v1/user-control/agents/rebind', { agentRegistrationId });
  }

  addAgentProjectMapping(
    agentRegistrationId: string,
    kind: 'cwd' | 'native_session',
    key: string,
    projectId: string,
  ) {
    return this.agentsCommand('/api/v1/user-control/agents/project-mappings', {
      agentRegistrationId,
      connectorInstallationId: null,
      kind,
      key,
      projectId,
    });
  }

  removeAgentProjectMapping(mappingId: string) {
    return this.agentsCommand('/api/v1/user-control/agents/project-mappings/remove', {
      mappingId,
    });
  }

  setAgentDefaultProject(agentRegistrationId: string, projectId: string | null) {
    return this.agentsCommand('/api/v1/user-control/agents/default-project', {
      agentRegistrationId,
      projectId,
    });
  }

  createBackup(destinationPath?: string) {
    return this.enqueueCommand(async () =>
      BackupCreateResponseSchema.parse(
        await this.transport.command(
          '/api/v1/backup/create',
          destinationPath === undefined ? {} : { destinationPath },
        ),
      ),
    );
  }

  restoreBackup(path: string, confirmReintroduceOldData: boolean) {
    return this.enqueueCommand(async () => {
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
    const request = this.enqueueCommand(async () => {
      const result = BackupRestoreReceiptResponseSchema.parse(
        await this.transport.command('/api/v1/backup/restore/receipt', { receipt }),
      );
      this.transport.forgetRestoreReceipt();
      return result.verified ? 'verified' : 'unverified';
    });
    this.restoreReceiptCheckInFlight = request;
    request.then(
      () => {
        if (this.restoreReceiptCheckInFlight === request) this.restoreReceiptCheckInFlight = null;
      },
      () => {
        if (this.restoreReceiptCheckInFlight === request) this.restoreReceiptCheckInFlight = null;
      },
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

  async dismissNeedsAttention(issueId: string): Promise<void> {
    await this.enqueueCommand(() =>
      this.transport.command('/api/v1/needs-attention/dismiss', { issueId }),
    );
  }

  private userControlCommand(path: CommandPath, body?: unknown) {
    return this.enqueueCommand(async () =>
      UserControlCommandResponseSchema.parse(await this.transport.command(path, body)).userControl,
    );
  }

  private projectCommand(path: CommandPath, body: unknown) {
    return this.enqueueCommand(async () =>
      ProjectCommandResponseSchema.parse(await this.transport.command(path, body)),
    );
  }

  private agentsCommand(path: CommandPath, body?: unknown) {
    return this.enqueueCommand(async () =>
      AgentsCommandResponseSchema.parse(await this.transport.command(path, body)),
    );
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const scheduled = this.operationTail.then(operation);
    this.operationTail = scheduled.then(
      () => undefined,
      () => undefined,
    );
    return scheduled;
  }

  private enqueueCommand<T>(operation: () => Promise<T>): Promise<T> {
    this.commandGeneration += 1;
    return this.enqueue(operation);
  }

  private clearSessionLoad(inFlight: {
    generation: number;
    request: Promise<ControlCenterSession>;
  }): void {
    if (this.sessionLoadInFlight === inFlight) this.sessionLoadInFlight = null;
  }
}

export const controlCenterClient = new ControlCenterClient();
