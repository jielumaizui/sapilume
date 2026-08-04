import type { Locale } from './i18n';

export interface SessionInfo {
  csrfToken: string;
  preferences: {
    locale: Locale | null;
    onboardingCompleted: boolean;
    onboardingStep: 'bookmark' | 'language' | 'done';
  };
  controlCenterAddress: string;
}

let csrfToken: string | null = null;

export async function fetchSession(): Promise<SessionInfo> {
  const response = await fetch('/api/v1/session', { credentials: 'same-origin' });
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

export function saveOnboardingStep(step: 'bookmark' | 'language'): Promise<void> {
  return postCommand('/api/v1/user-control/onboarding/step', { step });
}
