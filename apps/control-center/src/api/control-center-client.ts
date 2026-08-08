import {
  AgentsCommandResponseSchema,
  AgentRunsResponseSchema,
  AgentRunStopResponseSchema,
  BackupCreateResponseSchema,
  BackupPreviewSchema,
  BackupRestoreResponseSchema,
  BackupRestoreReceiptResponseSchema,
  BrowserCognitionCommandResponseSchema,
  ConfigurationCatalogResponseSchema,
  ConfigurationHistoryResponseSchema,
  CognitionDetailResponseSchema,
  ContextPackExplanationResponseSchema,
  CognitionListResponseSchema,
  ControlCenterErrorSchema,
  ControlCenterSessionBootstrapSchema,
  ControlCenterSessionSchema,
  DataUsesCommandResponseSchema,
  DisplayCacheVersionResponseSchema,
  DiagnosticsRecheckResponseSchema,
  LlmModelProfileResponseSchema,
  F1DiagnosticsResponseSchema,
  HiveChangesResponseSchema,
  HiveTileResponseSchema,
  SourceDetailResponseSchema,
  SourceDeleteCommandSchema,
  SourceDeletePreviewResponseSchema,
  SourceDeleteResponseSchema,
  SourceDeleteOperationResponseSchema,
  SourceFileImportResponseSchema,
  SourceLibraryResponseSchema,
  SourceLibraryChangesResponseSchema,
  WorkshopDetailResponseSchema,
  WorkshopResponseSchema,
  WorkshopChangesResponseSchema,
  WEB_SESSION_HEADER,
  type BrowserCognitionCommandResponse,
  type AgentRunsResponse,
  type ControlCenterSession,
  type DataUseOverview,
  type DiagnosticsRecheckResponse,
  type LlmModelProfileView,
  type CognitionDetailResponse,
  type ContextPackExplanationResponse,
  type CognitionListResponse,
  type HiveChangesResponse,
  type HiveTileResponse,
  type SourceDetailResponse,
  type SourceDeletePreviewResponse,
  type SourceDeleteResponse,
  type SourceDeleteOperationResponse,
  type SourceFileImportResponse,
  type SourceLibraryResponse,
  type SourceLibraryChangesResponse,
  type WorkshopDetailResponse,
  type WorkshopResponse,
  type WorkshopChangesResponse,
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
  | `/api/v1/agent-runs/${string}/stop`
  | '/api/v1/agents/reprobe'
  | '/api/v1/backup/create'
  | '/api/v1/backup/restore'
  | '/api/v1/backup/restore/receipt'
  | '/api/v1/cognition-commands'
  | '/api/v1/configuration/changes'
  | '/api/v1/configuration/reset'
  | '/api/v1/data-use-grants'
  | '/api/v1/data-use-grants/revoke'
  | '/api/v1/diagnostics/recheck'
  | '/api/v1/model-profiles/llm'
  | '/api/v1/model-profiles/llm/activate'
  | '/api/v1/model-profiles/llm/smoke'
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
  | '/api/v1/user-control/projects/select'
  | `/api/v1/source-deletions/${string}/retry`
  | `/api/v1/sources/${string}`;

type GetPath =
  | '/api/v1/agent-runs'
  | '/api/v1/display-cache-version'
  | '/api/v1/configuration/catalog'
  | '/api/v1/configuration/effective'
  | '/api/v1/configuration/history'
  | '/api/v1/model-profiles/llm'
  | '/api/v1/sources'
  | '/api/v1/sources/changes'
  | '/api/v1/cognition-operations'
  | '/api/v1/cognition-operations/changes'
  | '/api/v1/cognitions'
  | '/api/v1/cognition-hive/tiles'
  | '/api/v1/cognition-hive/changes'
  | `/api/v1/cognition-commands/${string}`
  | `/api/v1/context-packs/${string}/explanation`
  | '/api/v1/diagnostics/f1';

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

/** A failed initial session request with the Core-owned reason preserved. */
export class SessionLoadError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(`session load failed with ${status}: ${code}`);
    this.name = 'SessionLoadError';
  }
}

export type SessionLoadFailure =
  | 'core-unreachable'
  | 'session-reopen-required'
  | 'request-failed';

/**
 * Keeps the application gate honest: a 401 from a healthy Core is a local
 * browser-session recovery action, never evidence that the Core is offline.
 */
export function classifySessionLoadFailure(error: unknown): SessionLoadFailure {
  if (error instanceof SessionLoadError) {
    switch (error.code) {
      case 'WEB_SESSION_BOOTSTRAP_REQUIRED':
      case 'WEB_SESSION_INVALID':
      case 'WEB_BOOTSTRAP_TICKET_INVALID':
        return 'session-reopen-required';
      default:
        return 'request-failed';
    }
  }
  return error instanceof TypeError ? 'core-unreachable' : 'request-failed';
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

function queryOf(input: Record<string, string | number | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(input)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, String(value)]),
  );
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
      const failure = await commandFailure(response);
      throw new SessionLoadError(failure.code, response.status);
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

  async command(
    path: CommandPath,
    body?: unknown,
    method: 'POST' | 'PUT' | 'DELETE' = 'POST',
  ): Promise<unknown> {
    const response = await fetch(path, {
      method,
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

  async commandForm(path: '/api/v1/sources/files', body: FormData): Promise<unknown> {
    // The browser sets the multipart boundary; only credentials are explicit.
    const response = await fetch(path, {
      method: 'POST',
      headers: {
        [WEB_SESSION_HEADER]: this.loadWebSessionToken() ?? '',
        'x-sapilume-csrf': this.csrfToken ?? '',
      },
      body,
    });
    if (!response.ok) {
      const failure = await commandFailure(response);
      throw new ApiCommandError(failure.code, response.status, failure.details);
    }
    return responseJson(response);
  }

  async get(path: GetPath, query?: Record<string, string>, signal?: AbortSignal): Promise<unknown> {
    const url = query === undefined ? path : `${path}?${new URLSearchParams(query).toString()}`;
    const response = await fetch(url, {
      headers: { [WEB_SESSION_HEADER]: this.loadWebSessionToken() ?? '' },
      ...(signal === undefined ? {} : { signal }),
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

  recheckDiagnostics(): Promise<DiagnosticsRecheckResponse> {
    return this.enqueueCommand(async () =>
      DiagnosticsRecheckResponseSchema.parse(
        await this.transport.command('/api/v1/diagnostics/recheck'),
      ),
    );
  }

  private read<T>(
    schema: { parse(input: unknown): T },
    path: GetPath,
    query?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.transport.get(path, query, signal).then((body) => schema.parse(body));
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

  grantDataUse(
    useKind: DataUseOverview['useKind'],
    scope?: {
      projectId?: string | undefined;
      processingLocation?: 'LOCAL' | 'REMOTE' | undefined;
      providerId?: string | undefined;
      profileGeneration?: number | undefined;
    },
  ) {
    return this.enqueueCommand(async () =>
      DataUsesCommandResponseSchema.parse(
        await this.transport.command('/api/v1/data-use-grants', {
          useKind,
          projectId: scope?.projectId ?? null,
          agentRegistrationId: null,
          processingLocation: scope?.processingLocation ?? null,
          providerId: scope?.providerId ?? null,
          profileGeneration: scope?.profileGeneration ?? null,
        }),
      ).dataUses,
    );
  }

  revokeDataUse(permissionId: string) {
    return this.enqueueCommand(async () =>
      DataUsesCommandResponseSchema.parse(
        await this.transport.command('/api/v1/data-use-grants/revoke', { permissionId }),
      ).dataUses,
    );
  }

  importSourceFile(input: {
    projectId: string;
    importRequestId: string;
    file: File;
    mode?: 'IMPORT_ONLY' | 'IMPORT_AND_DISTILL' | undefined;
  }): Promise<SourceFileImportResponse> {
    return this.enqueueCommand(async () => {
      const form = new FormData();
      form.append('projectId', input.projectId);
      form.append('importRequestId', input.importRequestId);
      form.append('mode', input.mode ?? 'IMPORT_ONLY');
      form.append('file', input.file, input.file.name);
      return SourceFileImportResponseSchema.parse(
        await this.transport.commandForm('/api/v1/sources/files', form),
      );
    });
  }

  /**
   * The F1-05 explicit cognition command: the honest receipt is either the
   * final result or PROCESSING — never an early "saved".
   */
  submitCognitionCommand(input: {
    operation: 'REMEMBER' | 'DISTILL' | 'CORRECT' | 'FORGET' | 'CHANGE_SCOPE';
    commandText: string;
    projectId: string;
    evidenceRefs?: string[] | undefined;
    exactQuote?: string | undefined;
    cognitionId?: string | undefined;
    requestedScope?: 'PROJECT' | 'PROJECT_AGENT' | 'USER_GLOBAL' | undefined;
    scopeAgentRegistrationId?: string | undefined;
    scopeConfirmation?: true | undefined;
    idempotencyKey: string;
  }): Promise<BrowserCognitionCommandResponse> {
    return this.enqueueCommand(async () =>
      BrowserCognitionCommandResponseSchema.parse(
        await this.transport.command('/api/v1/cognition-commands', {
          operation: input.operation,
          commandText: input.commandText,
          projectId: input.projectId,
          evidenceRefs: input.evidenceRefs ?? null,
          exactQuote: input.exactQuote ?? null,
          cognitionId: input.cognitionId ?? null,
          requestedScope: input.requestedScope ?? null,
          scopeAgentRegistrationId: input.scopeAgentRegistrationId ?? null,
          scopeConfirmation: input.scopeConfirmation ?? null,
          idempotencyKey: input.idempotencyKey,
        }),
      ),
    );
  }

  cognitionCommandStatus(
    operationId: string,
    projectId: string,
    signal?: AbortSignal,
  ): Promise<BrowserCognitionCommandResponse> {
    return this.read(
      BrowserCognitionCommandResponseSchema,
      `/api/v1/cognition-commands/${encodeURIComponent(operationId)}` as GetPath,
      { projectId },
      signal,
    );
  }

  configurationCatalog() {
    return this.enqueueCommand(async () =>
      ConfigurationCatalogResponseSchema.parse(
        await this.transport.get('/api/v1/configuration/catalog'),
      ).entries,
    );
  }

  configurationHistory(key: string) {
    return this.enqueueCommand(async () =>
      ConfigurationHistoryResponseSchema.parse(
        await this.transport.get('/api/v1/configuration/history', { key }),
      ).revisions,
    );
  }

  changeConfiguration(changes: Array<{ key: string; value: number; expectedRevision: number }>) {
    return this.enqueueCommand(async () =>
      ConfigurationCatalogResponseSchema.parse(
        await this.transport.command('/api/v1/configuration/changes', { changes }),
      ).entries,
    );
  }

  resetConfiguration(key: string, expectedRevision: number) {
    return this.enqueueCommand(async () =>
      ConfigurationCatalogResponseSchema.parse(
        await this.transport.command('/api/v1/configuration/reset', { key, expectedRevision }),
      ).entries,
    );
  }

  llmModelProfile(): Promise<LlmModelProfileView | null> {
    return this.enqueueCommand(async () =>
      LlmModelProfileResponseSchema.parse(await this.transport.get('/api/v1/model-profiles/llm'))
        .profile,
    );
  }

  displayCacheVersion(projectId: string, signal?: AbortSignal) {
    return this.read(
      DisplayCacheVersionResponseSchema,
      '/api/v1/display-cache-version',
      { projectId },
      signal,
    );
  }

  agentRuns(projectId: string, signal?: AbortSignal): Promise<AgentRunsResponse> {
    return this.read(AgentRunsResponseSchema, '/api/v1/agent-runs', { projectId }, signal);
  }

  stopAgentRun(runId: string, projectId: string) {
    return this.enqueueCommand(async () =>
      AgentRunStopResponseSchema.parse(
        await this.transport.command(
          `/api/v1/agent-runs/${encodeURIComponent(runId)}/stop`,
          { projectId },
        ),
      ),
    );
  }

  sources(input: {
    projectId: string;
    cursor?: string | undefined;
    limit?: number | undefined;
    sourceKind?: 'AGENT_CONVERSATION' | 'MANUAL_FILE' | undefined;
    coverageState?: 'WAITING' | 'PROCESSED' | 'FAILED' | undefined;
  }, signal?: AbortSignal): Promise<SourceLibraryResponse> {
    return this.read(SourceLibraryResponseSchema, '/api/v1/sources', queryOf(input), signal);
  }

  sourceDetail(
    sourceId: string,
    projectId: string,
    signal?: AbortSignal,
    evidenceSpanId?: string,
  ): Promise<SourceDetailResponse> {
    return this.read(
      SourceDetailResponseSchema,
      `/api/v1/sources/${encodeURIComponent(sourceId)}` as GetPath,
      { projectId, ...(evidenceSpanId === undefined ? {} : { evidenceSpanId }) },
      signal,
    );
  }

  sourceChanges(
    projectId: string,
    watermark: number,
    signal?: AbortSignal,
  ): Promise<SourceLibraryChangesResponse> {
    return this.read(
      SourceLibraryChangesResponseSchema,
      '/api/v1/sources/changes',
      { projectId, watermark: String(watermark) },
      signal,
    );
  }

  sourceDeleteStatus(
    sourceId: string,
    projectId: string,
    signal?: AbortSignal,
  ): Promise<SourceDeleteOperationResponse | null> {
    return this.read(
      SourceDeleteOperationResponseSchema,
      `/api/v1/sources/${encodeURIComponent(sourceId)}/delete-status` as GetPath,
      { projectId },
      signal,
    ).catch((error: unknown) => {
      if (error instanceof ApiCommandError && error.status === 404) return null;
      throw error;
    });
  }

  sourceDeletePreview(
    sourceId: string,
    projectId: string,
    signal?: AbortSignal,
  ): Promise<SourceDeletePreviewResponse> {
    return this.read(
      SourceDeletePreviewResponseSchema,
      `/api/v1/sources/${encodeURIComponent(sourceId)}/delete-preview` as GetPath,
      { projectId },
      signal,
    );
  }

  deleteSource(input: {
    sourceId: string;
    projectId: string;
    expectedSourceGeneration: number;
  }): Promise<SourceDeleteResponse> {
    return this.enqueueCommand(async () =>
      SourceDeleteResponseSchema.parse(
        await this.transport.command(
          `/api/v1/sources/${encodeURIComponent(input.sourceId)}`,
          SourceDeleteCommandSchema.parse({
            projectId: input.projectId,
            expectedSourceGeneration: input.expectedSourceGeneration,
            confirm: true,
          }),
          'DELETE',
        ),
      ),
    );
  }

  retrySourceDelete(input: {
    operationId: string;
    projectId: string;
    expectedDeletionGeneration: number;
  }): Promise<SourceDeleteOperationResponse> {
    return this.enqueueCommand(async () =>
      SourceDeleteOperationResponseSchema.parse(
        await this.transport.command(
          `/api/v1/source-deletions/${encodeURIComponent(input.operationId)}/retry`,
          {
            projectId: input.projectId,
            expectedDeletionGeneration: input.expectedDeletionGeneration,
          },
        ),
      ),
    );
  }

  cognitionOperations(input: {
    projectId: string;
    cursor?: string | undefined;
    limit?: number | undefined;
    states?: string | undefined;
  }, signal?: AbortSignal): Promise<WorkshopResponse> {
    return this.read(WorkshopResponseSchema, '/api/v1/cognition-operations', queryOf(input), signal);
  }

  workshopChanges(
    projectId: string,
    watermark: number,
    signal?: AbortSignal,
  ): Promise<WorkshopChangesResponse> {
    return this.read(
      WorkshopChangesResponseSchema,
      '/api/v1/cognition-operations/changes',
      { projectId, watermark: String(watermark) },
      signal,
    );
  }

  cognitionOperationDetail(operationId: string, projectId: string, signal?: AbortSignal): Promise<WorkshopDetailResponse> {
    return this.read(WorkshopDetailResponseSchema, `/api/v1/cognition-operations/${encodeURIComponent(operationId)}` as GetPath, { projectId }, signal);
  }

  cognitions(input: {
    projectId: string;
    cursor?: string | undefined;
    limit?: number | undefined;
    type?: string | undefined;
    scope?: string | undefined;
  }, signal?: AbortSignal): Promise<CognitionListResponse> {
    return this.read(CognitionListResponseSchema, '/api/v1/cognitions', queryOf(input), signal);
  }

  cognitionDetail(cognitionId: string, projectId: string, signal?: AbortSignal): Promise<CognitionDetailResponse> {
    return this.read(CognitionDetailResponseSchema, `/api/v1/cognitions/${encodeURIComponent(cognitionId)}` as GetPath, { projectId }, signal);
  }

  contextPackExplanation(
    packId: string,
    projectId: string,
    cognitionId?: string,
    signal?: AbortSignal,
  ): Promise<ContextPackExplanationResponse> {
    return this.read(
      ContextPackExplanationResponseSchema,
      `/api/v1/context-packs/${encodeURIComponent(packId)}/explanation` as GetPath,
      {
        projectId,
        ...(cognitionId === undefined ? {} : { cognitionId }),
      },
      signal,
    );
  }

  hiveTiles(input: {
    projectId: string;
    minTileQ: number;
    maxTileQ: number;
    minTileR: number;
    maxTileR: number;
    limit?: number | undefined;
  }, signal?: AbortSignal): Promise<HiveTileResponse> {
    return this.read(HiveTileResponseSchema, '/api/v1/cognition-hive/tiles', queryOf(input), signal);
  }

  hiveChanges(projectId: string, watermark: number, signal?: AbortSignal): Promise<HiveChangesResponse> {
    return this.read(HiveChangesResponseSchema, '/api/v1/cognition-hive/changes', { projectId, watermark: String(watermark) }, signal);
  }

  f1Diagnostics(signal?: AbortSignal) {
    return this.read(F1DiagnosticsResponseSchema, '/api/v1/diagnostics/f1', undefined, signal);
  }

  saveLlmModelProfile(input: {
    profileId?: string | undefined;
    endpointUrl: string;
    modelId: string;
    credential:
      | { action: 'keep' }
      | { action: 'set'; secret: string }
      | { action: 'clear' };
    inputBudgetTokens: number;
    outputBudgetTokens: number;
  }): Promise<LlmModelProfileView> {
    return this.enqueueCommand(async () => {
      const { profile } = LlmModelProfileResponseSchema.parse(
        await this.transport.command('/api/v1/model-profiles/llm', input, 'PUT'),
      );
      if (profile === null) {
        throw new ApiCommandError('MODEL_PROFILE_SAVE_FAILED', 500, undefined);
      }
      return profile;
    });
  }

  smokeLlmModelProfile(input: { profileId: string; expectedGeneration: number }) {
    return this.enqueueCommand(async () => {
      const { profile } = LlmModelProfileResponseSchema.parse(
        await this.transport.command('/api/v1/model-profiles/llm/smoke', input),
      );
      if (profile === null) {
        throw new ApiCommandError('MODEL_PROFILE_SMOKE_FAILED', 500, undefined);
      }
      return profile;
    });
  }

  activateLlmModelProfile(input: { profileId: string; expectedGeneration: number }) {
    return this.enqueueCommand(async () => {
      const { profile } = LlmModelProfileResponseSchema.parse(
        await this.transport.command('/api/v1/model-profiles/llm/activate', input),
      );
      if (profile === null) {
        throw new ApiCommandError('MODEL_PROFILE_ACTIVATE_FAILED', 500, undefined);
      }
      return profile;
    });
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
