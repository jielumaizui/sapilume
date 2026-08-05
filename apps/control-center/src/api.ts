import {
  AgentsCommandResponseSchema,
  BackupCreateResponseSchema,
  BackupPreviewSchema,
  BackupRestoreResponseSchema,
  ControlCenterErrorSchema,
  ControlCenterSessionBootstrapSchema,
  ControlCenterSessionSchema,
  WEB_SESSION_HEADER,
  type AgentsCommandResponse,
  type BackupCreateResponse,
  type BackupPreview,
  type BackupRestoreResponse,
  type ControlCenterSession,
} from '@sapilume/core/control-center-contract';
import {
  ProjectCommandResponseSchema,
  UserControlCommandResponseSchema,
  type AgentConnectionPreference,
  type Locale,
  type ProjectCommandResponse,
  type UserControlCommandResponse,
  type UserControlState,
} from '@sapilume/core/user-control-contract';

export type SessionInfo = ControlCenterSession;
export type { AgentsCommandResponse } from '@sapilume/core/control-center-contract';

/** A failed command whose server-side reason code is preserved for the UI. */
export class ApiCommandError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: string, status: number, details?: Record<string, unknown> | undefined) {
    super(`command failed with ${status}: ${code}`);
    this.name = 'ApiCommandError';
    this.code = code;
    this.details = details;
  }
}

let csrfToken: string | null = null;
let webSessionToken: string | null = null;
const WEB_SESSION_STORAGE_KEY = 'sapilume.web-session.v1';

function loadWebSessionToken(): string | null {
  if (webSessionToken !== null) {
    return webSessionToken;
  }
  const originStorage = typeof window === 'undefined' ? undefined : window.localStorage;
  const legacyTabStorage = typeof window === 'undefined' ? undefined : window.sessionStorage;
  if (originStorage !== undefined) {
    webSessionToken = originStorage.getItem(WEB_SESSION_STORAGE_KEY);
  }
  if (webSessionToken === null && legacyTabStorage !== undefined) {
    // One-time migration from the earlier tab-scoped owner. Origin storage is
    // required so the stable bookmark works in a new tab without weakening
    // the explicit, port-scoped header boundary.
    webSessionToken = legacyTabStorage.getItem(WEB_SESSION_STORAGE_KEY);
    if (webSessionToken !== null && originStorage !== undefined) {
      originStorage.setItem(WEB_SESSION_STORAGE_KEY, webSessionToken);
      legacyTabStorage.removeItem(WEB_SESSION_STORAGE_KEY);
    }
  }
  return webSessionToken;
}

function storeWebSessionToken(token: string): void {
  webSessionToken = token;
  const originStorage = typeof window === 'undefined' ? undefined : window.localStorage;
  const legacyTabStorage = typeof window === 'undefined' ? undefined : window.sessionStorage;
  if (originStorage !== undefined) {
    originStorage.setItem(WEB_SESSION_STORAGE_KEY, token);
  }
  if (legacyTabStorage !== undefined) {
    legacyTabStorage.removeItem(WEB_SESSION_STORAGE_KEY);
  }
}

function takeBootstrapTicket(): string | null {
  const parameters = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const ticket = parameters.get('sapilume-bootstrap');
  if (ticket !== null) {
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  }
  return ticket;
}

async function errorOf(
  response: Response,
): Promise<{ code: string; details: Record<string, unknown> | undefined }> {
  const parsed = ControlCenterErrorSchema.safeParse(await response.json().catch(() => null));
  return parsed.success
    ? { code: parsed.data.error.code, details: parsed.data.error.details }
    : { code: 'COMMAND_FAILED', details: undefined };
}

export async function fetchSession(): Promise<SessionInfo> {
  const ticket = takeBootstrapTicket();
  const existingToken = loadWebSessionToken();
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
  if (!response.ok) {
    throw new Error(`session bootstrap failed: ${response.status}`);
  }
  const body: unknown = await response.json();
  const info =
    ticket === null
      ? ControlCenterSessionSchema.parse(body)
      : (() => {
          const bootstrapped = ControlCenterSessionBootstrapSchema.parse(body);
          storeWebSessionToken(bootstrapped.sessionToken);
          const { sessionToken: _sessionToken, ...session } = bootstrapped;
          return ControlCenterSessionSchema.parse(session);
        })();
  csrfToken = info.csrfToken;
  return info;
}

async function post(path: string, body?: unknown): Promise<Response> {
  const response = await fetch(path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [WEB_SESSION_HEADER]: loadWebSessionToken() ?? '',
      'x-sapilume-csrf': csrfToken ?? '',
    },
    body: body === undefined ? '{}' : JSON.stringify(body),
  });
  if (!response.ok) {
    const failure = await errorOf(response);
    throw new ApiCommandError(failure.code, response.status, failure.details);
  }
  return response;
}

async function postCommand(path: string, body?: unknown): Promise<UserControlCommandResponse> {
  const response = await post(path, body);
  return UserControlCommandResponseSchema.parse(await response.json());
}

async function postProjectCommand(path: string, body: unknown): Promise<ProjectCommandResponse> {
  const response = await post(path, body);
  return ProjectCommandResponseSchema.parse(await response.json());
}

export async function chooseLocale(locale: Locale): Promise<UserControlState> {
  return (await postCommand('/api/v1/user-control/locale', { locale })).userControl;
}

export async function acknowledgeBookmark(): Promise<UserControlState> {
  return (await postCommand('/api/v1/user-control/onboarding/bookmark')).userControl;
}

export async function completeOnboarding(locale: Locale): Promise<UserControlState> {
  return (await postCommand('/api/v1/user-control/onboarding/complete', { locale })).userControl;
}

export async function restartOnboarding(): Promise<UserControlState> {
  return (await postCommand('/api/v1/user-control/onboarding/restart')).userControl;
}

export async function createProject(name: string): Promise<ProjectCommandResponse> {
  return postProjectCommand('/api/v1/user-control/projects', { name });
}

export async function renameProject(
  projectId: string,
  name: string,
): Promise<ProjectCommandResponse> {
  return postProjectCommand('/api/v1/user-control/projects/rename', { projectId, name });
}

export async function selectProject(projectId: string): Promise<ProjectCommandResponse> {
  return postProjectCommand('/api/v1/user-control/projects/select', { projectId });
}

export async function setAgentConnectionPreference(
  agentRegistrationId: string,
  preference: AgentConnectionPreference,
): Promise<AgentsCommandResponse> {
  const response = await post('/api/v1/user-control/agents/preference', {
    agentRegistrationId,
    preference,
  });
  return AgentsCommandResponseSchema.parse(await response.json());
}

export async function dismissNeedsAttention(issueId: string): Promise<void> {
  await post('/api/v1/needs-attention/dismiss', { issueId });
}

export async function reprobeAgents(): Promise<AgentsCommandResponse> {
  const response = await post('/api/v1/agents/reprobe', {});
  return AgentsCommandResponseSchema.parse(await response.json());
}

export async function rebindAgent(agentRegistrationId: string): Promise<AgentsCommandResponse> {
  const response = await post('/api/v1/user-control/agents/rebind', { agentRegistrationId });
  return AgentsCommandResponseSchema.parse(await response.json());
}

export async function addAgentProjectMapping(
  agentRegistrationId: string,
  kind: 'cwd' | 'native_session',
  key: string,
  projectId: string,
): Promise<AgentsCommandResponse> {
  const response = await post('/api/v1/user-control/agents/project-mappings', {
    agentRegistrationId,
    connectorInstallationId: null,
    kind,
    key,
    projectId,
  });
  return AgentsCommandResponseSchema.parse(await response.json());
}

export async function removeAgentProjectMapping(
  mappingId: string,
): Promise<AgentsCommandResponse> {
  const response = await post('/api/v1/user-control/agents/project-mappings/remove', {
    mappingId,
  });
  return AgentsCommandResponseSchema.parse(await response.json());
}

export async function setAgentDefaultProject(
  agentRegistrationId: string,
  projectId: string | null,
): Promise<AgentsCommandResponse> {
  const response = await post('/api/v1/user-control/agents/default-project', {
    agentRegistrationId,
    projectId,
  });
  return AgentsCommandResponseSchema.parse(await response.json());
}

export async function createBackup(destinationPath?: string): Promise<BackupCreateResponse> {
  const response = await post(
    '/api/v1/backup/create',
    destinationPath === undefined ? {} : { destinationPath },
  );
  return BackupCreateResponseSchema.parse(await response.json());
}

export async function restoreBackup(
  path: string,
  confirmReintroduceOldData: boolean,
): Promise<BackupRestoreResponse> {
  const response = await post('/api/v1/backup/restore', { path, confirmReintroduceOldData });
  return BackupRestoreResponseSchema.parse(await response.json());
}

/** Extracts the backup preview from the old-data confirmation error, if present. */
export function backupPreviewOf(error: unknown): BackupPreview | null {
  if (error instanceof ApiCommandError && error.code === 'RESTORE_MAY_REINTRODUCE_OLD_DATA') {
    const parsed = BackupPreviewSchema.safeParse(error.details?.['backup']);
    return parsed.success ? parsed.data : null;
  }
  return null;
}
