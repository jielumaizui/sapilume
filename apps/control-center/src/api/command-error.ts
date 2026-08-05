import type { Locale } from '@sapilume/core/user-control-contract';
import { translate as t } from '../i18n';
import { ApiCommandError } from './control-center-client';

export function commandErrorText(error: unknown, locale: Locale): string {
  const message = t('commandFailed', locale);
  return error instanceof ApiCommandError
    ? `${message} ${t('commandErrorReference', locale)} ${error.code}`
    : message;
}
