import {
  AgentsCommandResponseSchema,
  ControlCenterErrorSchema,
  ControlCenterSessionSchema,
  type AgentsCommandResponse,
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

  constructor(code: string, status: number) {
    super(`command failed with ${status}: ${code}`);
    this.name = 'ApiCommandError';
    this.code = code;
  }
}

let csrfToken: string | null = null;

function takeBootstrapTicket(): string | null {
  const parameters = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const ticket = parameters.get('sapilume-bootstrap');
  if (ticket !== null) {
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  }
  return ticket;
}

async function errorCodeOf(response: Response): Promise<string> {
  const parsed = ControlCenterErrorSchema.safeParse(await response.json().catch(() => null));
  return parsed.success ? parsed.data.error.code : 'COMMAND_FAILED';
}

export async function fetchSession(): Promise<SessionInfo> {
  const ticket = takeBootstrapTicket();
  const response =
    ticket === null
      ? await fetch('/api/v1/session', { credentials: 'same-origin' })
      : await fetch('/api/v1/session/bootstrap', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ticket }),
        });
  if (!response.ok) {
    throw new Error(`session bootstrap failed: ${response.status}`);
  }
  const info = ControlCenterSessionSchema.parse(await response.json());
  csrfToken = info.csrfToken;
  return info;
}

async function post(path: string, body?: unknown): Promise<Response> {
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'content-type': 'application/json',
      'x-sapilume-csrf': csrfToken ?? '',
    },
    body: body === undefined ? '{}' : JSON.stringify(body),
  });
  if (!response.ok) {
    throw new ApiCommandError(await errorCodeOf(response), response.status);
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
