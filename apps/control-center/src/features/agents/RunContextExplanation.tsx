import type { ContextPackExplanationResponse } from '@sapilume/core/control-center/context-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { useEffect, useRef, useState } from 'react';
import { pathForRoute } from '../../app/route-paths';
import { commandErrorText } from '../../api/command-error';
import { contextClient } from '../../api/context-client';
import inspector from '../../components/inspector-content.module.css';
import { translate as t } from '../../i18n';
import { CONTEXT_REASON_LABELS } from '../../i18n/context-evidence';
import { useInspector } from '../../inspector/InspectorProvider';
import { ContextEvidenceLinks } from '../cognition-hive/ContextEvidenceLinks';

function text(locale: Locale, zh: string, en: string): string {
  return locale === 'zh' ? zh : en;
}

function dateTime(value: number, locale: Locale): string {
  return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en', { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(value));
}

const decisionReasons: Record<NonNullable<ContextPackExplanationResponse['decisionSupport']>['frame']['reason'], readonly [string, string]> = {
  INCLUDED: ['结构化情境与标准适用范围匹配。', 'The structured situation matches the standard’s scope.'],
  INELIGIBLE_SITUATION: ['本次不是明确且唯一的选择、权衡或复核。', 'This was not a clear, single choice, trade-off, or review.'],
  NO_STRUCTURED_MATCH: ['当前没有适用的合资格结构化标准。', 'No eligible structured standard matches this situation.'],
  MATERIAL_CHALLENGE_UNAVAILABLE: ['重要反例缺少可用的精确证据，未展示标准。', 'Material challenge evidence is unavailable, so the standard was omitted.'],
  QUIET_NO_MATERIAL_NEED: ['安静节奏下，本次没有必须主动展示的判断支持。', 'Quiet cadence found no material need to present decision support.'],
  DECISION_SUPPORT_OUTPUT_BUDGET: [
    '输出预算不足以同时保留标准与必要反例或待补条件。',
    'The output budget cannot retain the standard with its required caveats.',
  ],
  DISABLED_BY_USER: ['判断支持尚未开启。', 'Decision support is off.'],
  P5_UNAVAILABLE: ['判断支持暂不可用；普通 Context 继续。', 'Decision support is unavailable; ordinary Context continues.'],
  POLICY_CHANGED: ['设置在交付前改变，本次未附加判断支持。', 'Settings changed before delivery, so the block was omitted.'],
  STANDARD_STALE: ['标准或其依据在交付前变化，本次未附加。', 'The standard or its evidence changed before delivery.'],
  BUDGET_EXHAUSTED: ['本会话或近期的干预额度已用完。', 'The session or recent intervention budget is exhausted.'],
};

type DecisionFrame = NonNullable<ContextPackExplanationResponse['decisionSupport']>['frame'];

const situationKinds: Record<DecisionFrame['situation']['kind'], readonly [string, string]> = {
  NONE: ['非决策情境', 'Not a decision'],
  DECISION: ['选择与权衡', 'Choice or trade-off'],
  REVIEW: ['复核', 'Review'],
};

const situationGates: Record<DecisionFrame['situation']['gateResult'], readonly [string, string]> = {
  INELIGIBLE: ['未满足判断支持条件', 'Not eligible for decision support'],
  ELIGIBLE_EXPLICIT: ['明确决策情境', 'Explicit decision situation'],
};

const maturityLabels: Record<DecisionFrame['standards'][number]['baseMaturity'], readonly [string, string]> = {
  ESTABLISHED: ['已建立', 'Established'],
  TENTATIVE: ['暂定', 'Tentative'],
};

function DecisionSupportPanel({
  packId,
  support,
  locale,
}: {
  readonly packId: string;
  readonly support: NonNullable<ContextPackExplanationResponse['decisionSupport']>;
  readonly locale: Locale;
}) {
  const { openInspector } = useInspector();
  const mounted = useRef<HTMLElement | null>(null);
  const [renderConfirmed, setRenderConfirmed] = useState(support.presentation.renderConfirmed);
  const block = support.block;
  const blockId = block?.blockId;

  useEffect(() => {
    setRenderConfirmed(support.presentation.renderConfirmed);
    if (blockId === undefined || support.presentation.renderConfirmed) return;
    let live = true;
    const controller = new AbortController();
    const frame = requestAnimationFrame(() => {
      if (!live || !mounted.current?.isConnected) return;
      void contextClient
        .recordDecisionRender(
          packId,
          {
            blockId,
            rendererGeneration: Math.max(1, Date.now()),
          },
          controller.signal,
        )
        .then(() => {
          if (live && mounted.current?.isConnected) setRenderConfirmed(true);
        })
        .catch(() => {
          // The visible block is not proof that its receipt reached Core.
        });
    });
    return () => {
      live = false;
      cancelAnimationFrame(frame);
      controller.abort();
    };
  }, [blockId, packId, support.presentation.renderConfirmed]);

  return (
    <section ref={mounted} className={inspector.stack} aria-label={text(locale, '判断支持', 'Decision support')}>
      <h3>{text(locale, '判断支持', 'Decision support')}</h3>
      <p>
        {text(locale, '情境', 'Situation')} · {text(locale, ...situationKinds[support.frame.situation.kind])} ·{' '}
        {text(locale, ...situationGates[support.frame.situation.gateResult])}
      </p>
      <p>
        {text(locale, '结果', 'Result')} · {text(locale, ...decisionReasons[support.frame.reason])}
      </p>
      <p>
        {text(locale, 'Pack已纳入', 'Pack included')}: {support.presentation.packIncluded ? '✓' : '—'} ·{' '}
        {text(locale, 'Agent交付已报告', 'Agent handoff reported')}: {support.presentation.handoffReported ? '✓' : '—'} ·{' '}
        {text(locale, '本界面已确认渲染', 'Inspector render confirmed')}: {renderConfirmed ? '✓' : '—'}
      </p>
      {block === null ? (
        <p>{text(locale, '本次未附加判断支持；普通 Context 仍可交付。', 'No decision block was added; ordinary Context remains available.')}</p>
      ) : (
        <>
          <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{block.content}</pre>
          {support.frame.challengeTruncation ? (
            <p role="status">
              {text(
                locale,
                `另有 ${support.frame.challengeTruncation.remainingCount} 条反例未在此展示；可打开标准查看详情。`,
                `${support.frame.challengeTruncation.remainingCount} more challenges are not shown here; open the standard for details.`,
              )}
            </p>
          ) : null}
          {support.frame.standards.map((standard) => (
            <div key={standard.revisionId}>
              <p>
                {text(locale, ...maturityLabels[standard.baseMaturity])} · {standard.revisionId}
                {standard.contested ? ` · ${text(locale, '有争议', 'Contested')}` : ''}
                {standard.reviewDue ? ` · ${text(locale, '待复核', 'Review due')}` : ''}
              </p>
              <button
                type="button"
                onClick={(event) => openInspector({ kind: 'cognition', id: standard.cognitionId }, event.currentTarget, pathForRoute('hive'))}
              >
                {text(locale, '查看标准与原始依据', 'Open standard and original basis')}
              </button>
            </div>
          ))}
          {[...support.frame.challengeItems, ...support.frame.supportItems].map((item) => (
            <button
              key={'signalId' in item ? item.signalId : item.relationId}
              type="button"
              onClick={(event) =>
                openInspector({ kind: 'source', id: item.sourceId, evidenceSpanId: item.evidenceSpanId }, event.currentTarget, pathForRoute('sources'))
              }
            >
              {item.kind === 'CHALLENGE' ? text(locale, '反例', 'Challenge') : text(locale, '支持', 'Support')} · {item.evidenceSpanId}
            </button>
          ))}
          {support.frame.missingConditions.map((gap) => (
            <p key={gap.evidenceGapId}>
              {text(locale, '待补条件', 'Missing condition')} · {gap.evidenceGapId} · #{gap.requirementOrdinal + 1}
            </p>
          ))}
        </>
      )}
    </section>
  );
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
          {explanation.decisionSupport === undefined ? null : (
            <DecisionSupportPanel
              key={`${explanation.packId}:${explanation.decisionSupport.block?.blockId ?? 'omitted'}`}
              packId={explanation.packId}
              support={explanation.decisionSupport}
              locale={locale}
            />
          )}
          {explanation.decisions.map((decision, index) => (
            <div key={`${decision.cognitiveRevisionId ?? 'query'}:${index}`}>
              <strong>
                {decision.outcome === 'INCLUDED'
                  ? text(locale, '已加入 Context', 'Included in Context')
                  : text(locale, '未加入 Context', 'Excluded from Context')}
              </strong>
              <p>{decision.reasonCodes.map((code) => t(CONTEXT_REASON_LABELS[code], locale)).join(' · ')}</p>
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
