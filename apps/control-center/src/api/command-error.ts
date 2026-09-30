import type { Locale } from '@sapilume/core/user-control-contract';
import { translate as t } from '../i18n';
import { ApiCommandError, ApiCommandOutcomeUnknown, ApiRequestTimeout } from './transport';

export interface CommandErrorPresentation {
  readonly recovery?: 'IDEMPOTENT_RECEIPT';
}

/** True only when the server response proves this command cannot be resumed. */
export function commandWasDefinitelyRejected(error: unknown): boolean {
  return error instanceof ApiCommandError && error.status >= 400 && error.status < 500;
}

function unknownOutcomeText(locale: Locale, presentation: CommandErrorPresentation): string {
  return t(presentation.recovery === 'IDEMPOTENT_RECEIPT' ? 'commandOutcomeRecovering' : 'commandOutcomeUnknown', locale);
}

export function commandErrorText(error: unknown, locale: Locale, presentation: CommandErrorPresentation = {}): string {
  if (error instanceof ApiRequestTimeout) {
    return error.outcomeMayBeCommitted ? unknownOutcomeText(locale, presentation) : t('queryTimedOut', locale);
  }
  // The COMPRESSED gate's structured rejections carry a user-actionable reason.
  if (error instanceof ApiCommandError && error.code === 'HISTORY_IMPORT_PREVIEW_INVALID') {
    const reason = error.details?.['reason'];
    if (reason === 'EXPIRED') return t('historyPreviewExpired', locale);
    if (reason === 'DRIFTED') return t('historyPreviewDrifted', locale);
  }
  if (error instanceof ApiCommandError && error.code === 'CONVERSATION_HISTORY_READER_DRIFT') {
    return t('historyReaderDrift', locale);
  }
  if (error instanceof ApiCommandOutcomeUnknown) return unknownOutcomeText(locale, presentation);
  if (error instanceof ApiCommandError) {
    const message = commandWasDefinitelyRejected(error) ? t('commandRejected', locale) : unknownOutcomeText(locale, presentation);
    return `${message} ${t('commandErrorReference', locale)} ${error.code}`;
  }
  return t('requestFailed', locale);
}
