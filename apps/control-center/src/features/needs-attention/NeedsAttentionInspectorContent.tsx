import { useState } from 'react';
import {
  NEEDS_ATTENTION_REGISTRY,
  type AgentConnectionReasonEntry,
} from '@sapilume/core/agent-connection-contract';
import type { NeedsAttentionIssue } from '@sapilume/core/control-center/system-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { ApiCommandError } from '../../api/transport';
import { systemClient } from '../../api/system-client';
import { commandErrorText } from '../../api/command-error';
import inspector from '../../components/inspector-content.module.css';
import primitives from '../../components/primitives.module.css';
import { translate as t } from '../../i18n';
import { useSession } from '../../session/SessionProvider';
import styles from './needs-attention.module.css';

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
  const [failure, setFailure] = useState<unknown | null>(null);
  const entry = (NEEDS_ATTENTION_REGISTRY as Record<string, AgentConnectionReasonEntry>)[issue.code]?.[
    locale
  ];

  const dismiss = async () => {
    setBusy(true);
    setFailure(null);
    try {
      try {
        await systemClient.dismissNeedsAttention(issue.issueId);
      } catch (error) {
        if (!(error instanceof ApiCommandError && error.code === 'NEEDS_ATTENTION_NOT_FOUND')) {
          throw error;
        }
      }
      await refresh();
      onDismissed();
    } catch (error) {
      setFailure(() => error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={inspector.stack}>
      <section>
        <p className={primitives.eyebrow}>{t('issueImpactTitle', locale)}</p>
        <p>{entry?.impact ?? t('issueImpactUnknown', locale)}</p>
      </section>
      <section>
        <p className={primitives.eyebrow}>{t('issueReasonTitle', locale)}</p>
        <p>{issue.detail}</p>
      </section>
      <section>
        <p className={primitives.eyebrow}>{t('issuePreferredActionTitle', locale)}</p>
        <p>{entry?.action ?? t('issueActionUnknown', locale)}</p>
      </section>
      <section>
        <p className={primitives.eyebrow}>{t('technicalDetailsTitle', locale)}</p>
        <dl className={inspector.factList}>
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
        {failure === null ? null : <p role="alert">{commandErrorText(failure, locale)}</p>}
      </section>
    </div>
  );
}
