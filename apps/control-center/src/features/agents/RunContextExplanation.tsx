import type { ContextPackExplanationResponse } from '@sapilume/core/control-center/context-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { useEffect, useRef, useState } from 'react';
import { pathForRoute } from '../../app/route-paths';
import { commandErrorText } from '../../api/command-error';
import { contextClient } from '../../api/context-client';
import inspector from '../../components/inspector-content.module.css';
import { useInspector } from '../../inspector/InspectorProvider';
import { ContextEvidenceLinks } from '../cognition-hive/ContextEvidenceLinks';

function text(locale: Locale, zh: string, en: string): string {
  return locale === 'zh' ? zh : en;
}

function dateTime(value: number, locale: Locale): string {
  return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en', { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(value));
}

export function RunContextExplanation({
  runId,
  packId,
  locale,
  actionLabel,
}: {
  readonly runId: string;
  readonly packId: string;
  readonly locale: Locale;
  readonly actionLabel: string;
}) {
  const { openInspector } = useInspector();
  const request = useRef<AbortController | null>(null);
  const activeRequestIdentity = useRef(`${runId}:${packId}`);
  const [explanation, setExplanation] = useState<ContextPackExplanationResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown | null>(null);

  useEffect(() => {
    activeRequestIdentity.current = `${runId}:${packId}`;
    request.current?.abort();
    setExplanation(null);
    setLoading(false);
    setError(null);
    return () => request.current?.abort();
  }, [packId, runId]);

  const load = () => {
    request.current?.abort();
    const controller = new AbortController();
    const requestedIdentity = `${runId}:${packId}`;
    request.current = controller;
    setLoading(true);
    setError(null);
    void contextClient
      .contextPackExplanation(packId, undefined, controller.signal)
      .then(
        (result) => {
          if (!controller.signal.aborted && activeRequestIdentity.current === requestedIdentity && result.runId === runId && result.packId === packId)
            setExplanation(result);
        },
        (failure) => {
          if (!controller.signal.aborted && activeRequestIdentity.current === requestedIdentity) setError(failure);
        },
      )
      .finally(() => {
        if (!controller.signal.aborted && activeRequestIdentity.current === requestedIdentity) setLoading(false);
      });
  };

  return (
    <div className={inspector.stack}>
      <button type="button" disabled={loading} onClick={load}>
        {actionLabel}
      </button>
      {loading ? <p role="status">{text(locale, '正在读取精确 Context 依据…', 'Loading exact Context basis…')}</p> : null}
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
      {explanation === null ? null : (
        <div className={inspector.stack}>
          <p>
            {text(locale, '冻结 Context', 'Frozen Context')} · {explanation.packIdentity} · {dateTime(explanation.evaluatedAtMs, locale)}
          </p>
          {explanation.status === 'HISTORICAL_DECISION_UNAVAILABLE' ? (
            <p>
              {text(
                locale,
                '此 Pack 中没有该认知的历史决策；未用当前认知替代。',
                'This Pack has no historical decision for that cognition; current cognition was not substituted.',
              )}
            </p>
          ) : null}
          {explanation.decisions.map((decision, index) => (
            <div key={`${decision.cognitiveRevisionId ?? 'query'}:${index}`}>
              <strong>
                {decision.outcome === 'INCLUDED'
                  ? text(locale, '已加入 Context', 'Included in Context')
                  : text(locale, '未加入 Context', 'Excluded from Context')}
              </strong>
              <p>{decision.reasonCodes.join(' · ')}</p>
              {decision.delivery === null || decision.delivery === undefined ? null : (
                <p>
                  {decision.delivery.renderedLine
                    ? text(locale, '原文已提供给 Agent', 'Original line provided to Agent')
                    : decision.delivery.usedForQa
                      ? text(locale, '用于回答依据；原文未逐字提供', 'Used as answer evidence; original line not provided verbatim')
                      : text(locale, '未用于回答', 'Not used for the answer')}
                </p>
              )}
              {decision.cognitiveRevisionId === null ? null : (
                <p>
                  {text(locale, '历史版本', 'Historical revision')} · {decision.cognitiveRevisionId}
                </p>
              )}
              {decision.cognitionId === null ? null : (
                <button
                  type="button"
                  onClick={(event) => openInspector({ kind: 'cognition', id: decision.cognitionId! }, event.currentTarget, pathForRoute('hive'))}
                >
                  {text(locale, '打开当前认知', 'Open current Cognition')}
                </button>
              )}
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
    </div>
  );
}
