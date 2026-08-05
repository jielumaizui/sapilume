import { UserControlCommandResponseSchema, type Locale } from '@sapilume/core/user-control-contract';
import { authenticatedClient } from '../../api/authenticated-client';

async function userControlCommand(path: string, body?: unknown) {
  return UserControlCommandResponseSchema.parse(
    await authenticatedClient.postJson(path, body),
  ).userControl;
}

export function chooseLocale(locale: Locale) {
  return userControlCommand('/api/v1/user-control/locale', { locale });
}

export function acknowledgeBookmark() {
  return userControlCommand('/api/v1/user-control/onboarding/bookmark');
}

export function completeOnboarding(locale: Locale) {
  return userControlCommand('/api/v1/user-control/onboarding/complete', { locale });
}

export function restartOnboarding() {
  return userControlCommand('/api/v1/user-control/onboarding/restart');
}
