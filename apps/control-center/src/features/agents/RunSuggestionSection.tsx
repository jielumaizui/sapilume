import type { AgentRunDetailResponse } from '@sapilume/core/control-center/agent-runtime-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { useEffect, useRef, useState } from 'react';
import { commandErrorText } from '../../api/command-error';
import { contextClient } from '../../api/context-client';
import inspector from '../../components/inspector-content.module.css';
import primitives from '../../components/primitives.module.css';
import { translateAgent as t } from '../../i18n/agents';
import { ContextEvidenceLinks } from '../cognition-hive/ContextEvidenceLinks';

type RunSuggestion = NonNullable<AgentRunDetailResponse['suggestion']>;
type ContextExplanation = Awaited<ReturnType<typeof contextClient.contextPackExplanation>>;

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

function dateTime(value: number, locale: Locale): string {
  return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en', { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(value));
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
  const request = useRef<AbortController | null>(null);
  const [explanation, setExplanation] = useState<ContextExplanation | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown | null>(null);

  useEffect(
    () => () => {
      request.current?.abort();
    },
    [],
  );

  const loadEvidence = (packId: string) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError(null);
    void contextClient
      .contextPackExplanation(packId, undefined, controller.signal)
      .then(
        (result) => {
          if (!controller.signal.aborted && result.runId === runId && result.packId === packId) setExplanation(result);
        },
        (failure) => {
          if (!controller.signal.aborted) setError(failure);
        },
      )
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
  };

  return (
    <section>
      <p className={primitives.eyebrow}>{t('agentRunSuggestion', locale)}</p>
      <p>{suggestionCopy(suggestion.reason, locale)}</p>
      <p>
        {suggestion.reason === 'EVIDENCE_GAP_OR_CONFLICT' && suggestion.targetPackId !== null ? (
          <button type="button" disabled={loading} onClick={() => loadEvidence(suggestion.targetPackId!)}>
            {t('agentRunSuggestionAction', locale)}
          </button>
        ) : (
          <a href={suggestionLink(suggestion.reason)}>{t('agentRunSuggestionAction', locale)}</a>
        )}{' '}
        · {suggestion.detailCode}
      </p>
      {loading ? <p role="status">{locale === 'zh' ? '正在读取精确 Context 依据…' : 'Loading exact Context basis…'}</p> : null}
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
      {explanation === null ? null : (
        <div className={inspector.stack}>
          <p>
            {locale === 'zh' ? '冻结 Context' : 'Frozen Context'} · {explanation.packIdentity} · {dateTime(explanation.evaluatedAtMs, locale)}
          </p>
          {explanation.decisions.map((decision, index) => (
            <div key={`${decision.cognitiveRevisionId ?? 'query'}:${index}`}>
              <strong>
                {decision.outcome === 'INCLUDED'
                  ? locale === 'zh'
                    ? '已加入 Context'
                    : 'Included in Context'
                  : locale === 'zh'
                    ? '未加入 Context'
                    : 'Excluded from Context'}
              </strong>
              <p>{decision.reasonCodes.join(' · ')}</p>
              {decision.item === null ? null : (
                <>
                  <p>{decision.item.statement}</p>
                  <p>{decision.item.applicabilitySummary}</p>
                  <ContextEvidenceLinks item={decision.item} locale={locale} />
                </>
              )}
            </div>
          ))}
        </div>
      )}
      {suggestion.canRequestExplicitContext ? <p>{t('agentRunSuggestionCodexRefresh', locale)}</p> : null}
      <button type="button" disabled={dismissing} onClick={onDismiss}>
        {t(dismissing ? 'agentRunSuggestionDismissing' : 'agentRunSuggestionDismiss', locale)}
      </button>
      {dismissalError === null ? null : <p role="alert">{commandErrorText(dismissalError, locale)}</p>}
    </section>
  );
}
