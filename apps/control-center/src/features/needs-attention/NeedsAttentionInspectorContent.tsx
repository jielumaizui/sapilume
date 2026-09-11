import { useLayoutEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { NEEDS_ATTENTION_REGISTRY, type NeedsAttentionReasonEntry } from '@sapilume/core/needs-attention-contract';
import type { NeedsAttentionIssue } from '@sapilume/core/control-center/system-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { ApiCommandError } from '../../api/transport';
import { systemClient } from '../../api/system-client';
import { commandErrorText } from '../../api/command-error';
import inspector from '../../components/inspector-content.module.css';
import primitives from '../../components/primitives.module.css';
import { translate as t } from '../../i18n';
import { QUALITY_FINDING_LABELS, QUALITY_OBJECT_LABELS } from '../../i18n/cognition-quality';
import { pathForRoute } from '../../app/route-paths';
import { useInspector } from '../../inspector/InspectorProvider';
import { useSession } from '../../session/SessionProvider';
import styles from './needs-attention.module.css';

export function NeedsAttentionInspectorContent({ issue, locale, onDismissed }: { issue: NeedsAttentionIssue; locale: Locale; onDismissed: () => void }) {
  const { refresh } = useSession();
  const { openInspector } = useInspector();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown | null>(null);
  const lifetime = useRef<object | null>(null);
  useLayoutEffect(() => {
    void issue.issueId;
    lifetime.current = {};
    setBusy(false);
    setFailure(null);
    return () => {
      lifetime.current = null;
    };
  }, [issue.issueId]);
  const entry = (NEEDS_ATTENTION_REGISTRY as Record<string, NeedsAttentionReasonEntry>)[issue.code]?.[locale];
  const quality = issue.target?.kind === 'COGNITION_QUALITY_FINDING' ? issue.target : null;
  const qualityReason =
    quality === null
      ? null
      : `${QUALITY_FINDING_LABELS[quality.findingKind][locale]} · ${QUALITY_OBJECT_LABELS[quality.objectKind][locale]} ${quality.objectId}`;

  const openQualityTarget = (target: HTMLButtonElement) => {
    const cognitionId = quality?.cognitionIds[0];
    if (cognitionId !== undefined) {
      openInspector({ kind: 'cognition', id: cognitionId }, target, pathForRoute('hive'));
      return;
    }
    void navigate(pathForRoute('workshop'));
  };

  const dismiss = async () => {
    const owner = lifetime.current;
    if (owner === null) return;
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
      if (lifetime.current !== owner) return;
      await refresh();
      if (lifetime.current !== owner) return;
      onDismissed();
    } catch (error) {
      if (lifetime.current === owner) setFailure(() => error);
    } finally {
      if (lifetime.current === owner) setBusy(false);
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
        <p>{qualityReason ?? issue.detail}</p>
      </section>
      <section>
        <p className={primitives.eyebrow}>{t('issuePreferredActionTitle', locale)}</p>
        <p>{entry?.action ?? t('issueActionUnknown', locale)}</p>
        {quality === null ? null : (
          <button type="button" onClick={(event) => openQualityTarget(event.currentTarget)}>
            {t(quality.cognitionIds.length > 0 ? 'qualityOpenCognition' : 'qualityOpenWorkshop', locale)}
          </button>
        )}
      </section>
      <section>
        <p className={primitives.eyebrow}>{t('technicalDetailsTitle', locale)}</p>
        <dl className={inspector.factList}>
          <div>
            <dt>{t('issueCodeLabel', locale)}</dt>
            <dd>
              <code>{issue.code}</code>
            </dd>
          </div>
          <div>
            <dt>{t('issueObjectLabel', locale)}</dt>
            <dd>
              <code>{issue.objectKey}</code>
            </dd>
          </div>
          <div>
            <dt>{t('issueUpdatedLabel', locale)}</dt>
            <dd>{new Date(issue.updatedAtMs).toLocaleString(locale)}</dd>
          </div>
          {quality === null ? null : (
            <div>
              <dt>{t('qualityFindingVersionLabel', locale)}</dt>
              <dd>{quality.findingVersion}</dd>
            </div>
          )}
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
