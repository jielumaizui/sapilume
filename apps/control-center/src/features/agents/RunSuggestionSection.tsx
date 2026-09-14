import type { AgentRunDetailResponse } from '@sapilume/core/control-center/agent-runtime-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { Link } from 'react-router';
import { commandErrorText } from '../../api/command-error';
import linkStyles from '../../components/link-button.module.css';
import primitives from '../../components/primitives.module.css';
import { translateAgent as t } from '../../i18n/agents';
import { RunContextExplanation } from './RunContextExplanation';

type RunSuggestion = NonNullable<AgentRunDetailResponse['suggestion']>;

function suggestionCopy(reason: RunSuggestion['reason'], locale: Locale): string {
  return t(
    reason === 'DELIVERY_ACCESS_UNAVAILABLE'
      ? 'agentRunSuggestionDelivery'
      : reason === 'CONTEXT_ATTEMPT_FAILED'
        ? 'agentRunSuggestionContext'
        : 'agentRunSuggestionEvidence',
    locale,
  );
}

function suggestionLink(reason: RunSuggestion['reason']): string {
  return reason === 'DELIVERY_ACCESS_UNAVAILABLE' ? '/data-privacy' : '/system';
}

export function RunSuggestionSection({
  runId,
  suggestion,
  locale,
  dismissing,
  dismissalError,
  onDismiss,
}: {
  readonly runId: string;
  readonly suggestion: RunSuggestion;
  readonly locale: Locale;
  readonly dismissing: boolean;
  readonly dismissalError: unknown | null;
  readonly onDismiss: () => void;
}) {
  return (
    <section>
      <p className={primitives.eyebrow}>{t('agentRunSuggestion', locale)}</p>
      <p>{suggestionCopy(suggestion.reason, locale)}</p>
      {suggestion.reason === 'EVIDENCE_GAP_OR_CONFLICT' && suggestion.targetPackId !== null ? (
        <RunContextExplanation runId={runId} packId={suggestion.targetPackId} locale={locale} actionLabel={t('agentRunSuggestionAction', locale)} />
      ) : (
        <p>
          <Link className={linkStyles.linkButton} to={suggestionLink(suggestion.reason)}>
            {t('agentRunSuggestionAction', locale)}
          </Link>
          {' · '}
          {suggestion.detailCode}
        </p>
      )}
      {suggestion.reason === 'EVIDENCE_GAP_OR_CONFLICT' && suggestion.targetPackId !== null ? <p>{suggestion.detailCode}</p> : null}
      {suggestion.canRequestExplicitContext ? <p>{t('agentRunSuggestionCodexRefresh', locale)}</p> : null}
      <button type="button" disabled={dismissing} onClick={onDismiss}>
        {t(dismissing ? 'agentRunSuggestionDismissing' : 'agentRunSuggestionDismiss', locale)}
      </button>
      {dismissalError === null ? null : <p role="alert">{commandErrorText(dismissalError, locale)}</p>}
    </section>
  );
}
