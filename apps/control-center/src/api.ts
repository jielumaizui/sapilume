import type {
  ControlCenterSession,
  Locale,
  OnboardingStep,
} from '@sapilume/contracts';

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
  const info = (await response.json()) as SessionInfo;
  csrfToken = info.csrfToken;
  return info;
}

async function postCommand(path: string, body?: unknown): Promise<void> {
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
}

export function setLocale(locale: Locale): Promise<void> {
  return postCommand('/api/v1/user-control/locale', { locale });
}

export function completeOnboarding(): Promise<void> {
  return postCommand('/api/v1/user-control/onboarding/complete');
}

export function saveOnboardingStep(step: Exclude<OnboardingStep, 'done'>): Promise<void> {
  return postCommand('/api/v1/user-control/onboarding/step', { step });
}
