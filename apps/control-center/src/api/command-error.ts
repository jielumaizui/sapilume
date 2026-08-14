import type { Locale } from '@sapilume/core/user-control-contract';
import { translate as t } from '../i18n';
import { ApiCommandError, ApiRequestTimeout } from './transport';

const RETRYABLE_COMMAND_STATUS = new Set([401, 403, 404, 408, 425, 429]);

/** True only when the server response proves this command cannot be resumed. */
export function commandWasDefinitelyRejected(error: unknown): boolean {
  return error instanceof ApiCommandError
    && error.status >= 400
    && error.status < 500
    && !RETRYABLE_COMMAND_STATUS.has(error.status);
}

export function commandErrorText(error: unknown, locale: Locale): string {
  if (error instanceof ApiRequestTimeout) {
    return t(error.outcomeMayBeCommitted ? 'commandTimedOut' : 'queryTimedOut', locale);
  }
  // The COMPRESSED gate's structured rejections carry a user-actionable reason.
  if (
    error instanceof ApiCommandError &&
    error.code === 'HISTORY_IMPORT_PREVIEW_INVALID'
  ) {
    const reason = error.details?.['reason'];
    if (reason === 'EXPIRED') return t('historyPreviewExpired', locale);
    if (reason === 'DRIFTED') return t('historyPreviewDrifted', locale);
  }
  const message = t('commandFailed', locale);
  return error instanceof ApiCommandError
    ? `${message} ${t('commandErrorReference', locale)} ${error.code}`
    : message;
}
