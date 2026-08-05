import { useState } from 'react';
import {
  NEEDS_ATTENTION_REGISTRY,
  type AgentConnectionReasonEntry,
} from '@sapilume/core/agent-connection-contract';
import type {
  NeedsAttentionIssue,
  ControlCenterSession,
} from '@sapilume/core/control-center-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { ApiCommandError } from '../../api/authenticated-client';
import { translate as t } from '../../i18n';
import { useSession } from '../../session/SessionProvider';
import { dismissNeedsAttention } from './api';
import styles from './system.module.css';

export function NeedsAttentionInspectorContent({
  issue,
  locale,
  onDismissed,
}: {
  issue: NeedsAttentionIssue;
  locale: Locale;
  onDismissed: () => void;
}) {
  const { refresh } = useSession();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const entry = (NEEDS_ATTENTION_REGISTRY as Record<string, AgentConnectionReasonEntry>)[issue.code]?.[
    locale
  ];

  const dismiss = async () => {
    setBusy(true);
    setFailed(false);
    try {
      try {
        await dismissNeedsAttention(issue.issueId);
      } catch (error) {
        if (!(error instanceof ApiCommandError && error.code === 'NEEDS_ATTENTION_NOT_FOUND')) {
          throw error;
        }
      }
      await refresh();
      onDismissed();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.inspectorStack}>
      <section>
        <p className="eyebrow">{t('issueImpactTitle', locale)}</p>
        <p>{entry?.impact ?? t('issueImpactUnknown', locale)}</p>
      </section>
      <section>
        <p className="eyebrow">{t('issueReasonTitle', locale)}</p>
        <p>{issue.detail}</p>
      </section>
      <section>
        <p className="eyebrow">{t('issuePreferredActionTitle', locale)}</p>
        <p>{entry?.action ?? t('issueActionUnknown', locale)}</p>
      </section>
      <section>
        <p className="eyebrow">{t('technicalDetailsTitle', locale)}</p>
        <dl className={styles.factList}>
          <div><dt>{t('issueCodeLabel', locale)}</dt><dd><code>{issue.code}</code></dd></div>
          <div><dt>{t('issueObjectLabel', locale)}</dt><dd><code>{issue.objectKey}</code></dd></div>
          <div><dt>{t('issueUpdatedLabel', locale)}</dt><dd>{new Date(issue.updatedAtMs).toLocaleString(locale)}</dd></div>
        </dl>
      </section>
      <section className={styles.dismissSection}>
        <p>{t('needsAttentionDismissHint', locale)}</p>
        <button type="button" disabled={busy} onClick={() => void dismiss()}>
          {t('needsAttentionDismiss', locale)}
        </button>
        {failed ? <p role="alert">{t('commandFailed', locale)}</p> : null}
      </section>
    </div>
  );
}

type DiagnosticActivity = ControlCenterSession['diagnostics']['recentActivity'][number];

export function DiagnosticActivityInspectorContent({
  activity,
  locale,
}: {
  activity: DiagnosticActivity;
  locale: Locale;
}) {
  return (
    <div className={styles.inspectorStack}>
      <section>
        <p className="eyebrow">{t('activitySummaryTitle', locale)}</p>
        <p>{activity.summary}</p>
      </section>
      <section>
        <p className="eyebrow">{t('technicalDetailsTitle', locale)}</p>
        <dl className={styles.factList}>
          <div><dt>{t('activityKindLabel', locale)}</dt><dd><code>{activity.kind}</code></dd></div>
          <div><dt>{t('activityTimeLabel', locale)}</dt><dd>{new Date(activity.createdAtMs).toLocaleString(locale)}</dd></div>
          <div><dt>ID</dt><dd><code>{activity.entryId}</code></dd></div>
        </dl>
      </section>
    </div>
  );
}
