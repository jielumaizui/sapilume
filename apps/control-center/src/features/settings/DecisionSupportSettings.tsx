import type { Locale } from '@sapilume/core/user-control-contract';
import type { P5SettingsResponse } from '@sapilume/core/control-center/judgment-contract';
import { useEffect, useState } from 'react';
import { commandErrorText } from '../../api/command-error';
import { judgmentClient } from '../../api/judgment-client';
import styles from './settings.module.css';

export function DecisionSupportSettings({ locale }: { readonly locale: Locale }) {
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

  const toggle = async () => {
    if (settings === null || busy) return;
    setBusy(true);
    setError(null);
    try {
      setSettings(
        await judgmentClient.configure({
          p5Enabled: settings.decisionSupportEnabled ? settings.p5Enabled : true,
          judgmentStandardFormationEnabled: settings.judgmentStandardFormationEnabled,
          decisionSupportEnabled: !settings.decisionSupportEnabled,
          expectedP5Revision: settings.p5Revision,
          expectedJudgmentStandardFormationRevision: settings.judgmentStandardFormationRevision,
          expectedDecisionSupportRevision: settings.decisionSupportRevision,
        }),
      );
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={styles.languageCard} aria-labelledby="decision-support-heading">
      <div>
        <h2 id="decision-support-heading">{locale === 'zh' ? '判断支持' : 'Decision support'}</h2>
        <p>
          {locale === 'zh'
            ? '仅在明确选择、权衡或复核时，向正常 Context 附加有界标准与反例/待补条件。默认安静、紧凑；同会话、24 小时及滚动 7 天各最多 1 次。'
            : 'For choices, trade-offs or reviews, show bounded standards, challenges and gaps. Quiet and compact; once per session, day and week.'}
        </p>
      </div>
      <button type="button" disabled={settings === null || busy} onClick={() => void toggle()}>
        {settings?.decisionSupportEnabled
          ? locale === 'zh'
            ? '关闭判断支持'
            : 'Disable decision support'
          : locale === 'zh'
            ? '启用判断支持'
            : 'Enable decision support'}
      </button>
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
    </section>
  );
}
