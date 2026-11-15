import type { P5SettingsResponse } from '@sapilume/core/control-center/judgment-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { useEffect, useState } from 'react';
import { commandErrorText } from '../../api/command-error';
import { judgmentClient } from '../../api/judgment-client';
import { DecisionSupportEnvelopeSettings } from './DecisionSupportEnvelopeSettings';
import { ExternalSearchSettings } from './ExternalSearchSettings';
import styles from './settings.module.css';

export function P5InterventionSettings({ locale }: { readonly locale: Locale }) {
  const [settings, setSettings] = useState<P5SettingsResponse | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void judgmentClient.settings(controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setSettings(value);
      },
      (failure) => {
        if (!controller.signal.aborted) setError(failure);
      },
    );
    return () => controller.abort();
  }, []);

  const toggle = async (kind: 'support' | 'review' | 'search') => {
    if (settings === null || busy) return;
    setBusy(true);
    setError(null);
    try {
      setSettings(
        await judgmentClient.configure({
          p5Enabled:
            kind === 'support'
              ? settings.decisionSupportEnabled
                ? settings.p5Enabled
                : true
              : kind === 'review'
                ? settings.proactiveReviewEnabled
                  ? settings.p5Enabled
                  : true
                : settings.automaticSearchEnabled
                  ? settings.p5Enabled
                  : true,
          judgmentStandardFormationEnabled: settings.judgmentStandardFormationEnabled,
          ...(kind === 'support'
            ? { decisionSupportEnabled: !settings.decisionSupportEnabled }
            : kind === 'review'
              ? { proactiveReviewEnabled: !settings.proactiveReviewEnabled }
              : { automaticSearchEnabled: !settings.automaticSearchEnabled }),
          expectedP5Revision: settings.p5Revision,
          expectedJudgmentStandardFormationRevision: settings.judgmentStandardFormationRevision,
          ...(kind === 'support'
            ? { expectedDecisionSupportRevision: settings.decisionSupportRevision }
            : kind === 'review'
              ? { expectedProactiveReviewRevision: settings.proactiveReviewRevision }
              : { expectedAutomaticSearchRevision: settings.automaticSearchRevision }),
        }),
      );
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const toggleReviewKind = async (kind: 'OUTCOME' | 'CONTESTED' | 'TEMPORAL') => {
    if (settings === null || busy) return;
    setBusy(true);
    setError(null);
    try {
      const disabledReviewKinds = settings.disabledReviewKinds.includes(kind)
        ? settings.disabledReviewKinds.filter((item) => item !== kind)
        : [...settings.disabledReviewKinds, kind];
      setSettings(
        await judgmentClient.configure({
          p5Enabled: settings.p5Enabled,
          judgmentStandardFormationEnabled: settings.judgmentStandardFormationEnabled,
          expectedP5Revision: settings.p5Revision,
          expectedJudgmentStandardFormationRevision: settings.judgmentStandardFormationRevision,
          disabledReviewKinds,
          expectedDisabledReviewKindsRevision: settings.disabledReviewKindsRevision,
        }),
      );
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <section className={`${styles.languageCard} ${styles.interventionCard}`} aria-labelledby="decision-support-heading">
        <div>
          <h2 id="decision-support-heading">{locale === 'zh' ? '判断支持' : 'Decision support'}</h2>
          <p>
            {locale === 'zh'
              ? '仅在明确选择、权衡或复核时，向正常 Context 附加有界标准与反例/待补条件。默认安静、紧凑；同会话、24 小时及滚动 7 天各最多 1 次。'
              : 'For choices, trade-offs or reviews, show bounded standards, challenges and gaps. Quiet and compact; once per session, day and week.'}
          </p>
        </div>
        <button type="button" disabled={settings === null || busy} onClick={() => void toggle('support')}>
          {settings?.decisionSupportEnabled
            ? locale === 'zh'
              ? '关闭判断支持'
              : 'Disable decision support'
            : locale === 'zh'
              ? '启用判断支持'
              : 'Enable decision support'}
        </button>
        <div>
          <h2>{locale === 'zh' ? '主动复盘' : 'Proactive review'}</h2>
          <p>
            {locale === 'zh'
              ? '仅在明确挑战、任务结果或判断到期后的安全断点提出可忽略的问题；回答会先保存。与判断支持共用打扰上限。'
              : 'Ask after an explicit challenge, outcome, or review date. Answers are saved first; reviews share the interruption limit.'}
          </p>
        </div>
        <button type="button" disabled={settings === null || busy} onClick={() => void toggle('review')}>
          {settings?.proactiveReviewEnabled
            ? locale === 'zh'
              ? '关闭主动复盘'
              : 'Disable proactive review'
            : locale === 'zh'
              ? '启用主动复盘'
              : 'Enable proactive review'}
        </button>
        {(['CONTESTED', 'OUTCOME', 'TEMPORAL'] as const).map((kind) => (
          <label key={kind} className={styles.reviewKindToggle}>
            <input
              type="checkbox"
              disabled={settings === null || busy}
              checked={settings !== null && !settings.disabledReviewKinds.includes(kind)}
              onChange={() => void toggleReviewKind(kind)}
            />
            {kind === 'CONTESTED'
              ? locale === 'zh'
                ? '标准受到挑战时复盘'
                : 'Review challenged judgments'
              : kind === 'OUTCOME'
                ? locale === 'zh'
                  ? '明确任务结果后复盘'
                  : 'Review explicit task outcomes'
                : locale === 'zh'
                  ? '判断到期时复盘'
                  : 'Review judgments at their due date'}
          </label>
        ))}
        <div>
          <h2>{locale === 'zh' ? '外部证据搜索' : 'External evidence search'}</h2>
          <p>
            {locale === 'zh'
              ? '仅对合资格证据缺口查询；启用开关不等于外发授权。发送前仍需单独配置 Tavily、批准用途与范围，并通过预算和安全检查。'
              : 'Only eligible gaps can be queried. This switch does not authorize disclosure; Tavily setup, grants, budget and safety checks are separate.'}
          </p>
        </div>
        <button type="button" disabled={settings === null || busy} onClick={() => void toggle('search')}>
          {settings?.automaticSearchEnabled
            ? locale === 'zh'
              ? '关闭自动搜索'
              : 'Disable automatic search'
            : locale === 'zh'
              ? '启用自动搜索'
              : 'Enable automatic search'}
        </button>
        {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
      </section>
      <DecisionSupportEnvelopeSettings locale={locale} settings={settings} />
      <ExternalSearchSettings locale={locale} settings={settings} />
    </>
  );
}
