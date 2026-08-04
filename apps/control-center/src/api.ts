import {
  ControlCenterSessionSchema,
  type ControlCenterSession,
} from '@sapilume/core/control-center-contract';
import {
  UserControlCommandResponseSchema,
  type Locale,
  type UserControlCommandResponse,
  type UserControlState,
} from '@sapilume/core/user-control-contract';

export type SessionInfo = ControlCenterSession;

let csrfToken: string | null = null;

function takeBootstrapTicket(): string | null {
  const parameters = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const ticket = parameters.get('sapilume-bootstrap');
  if (ticket !== null) {
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  }
  return ticket;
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

async function postCommand(path: string, body?: unknown): Promise<UserControlCommandResponse> {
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
    throw new Error(`command failed: ${path} -> ${response.status}`);
  }
  return UserControlCommandResponseSchema.parse(await response.json());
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
