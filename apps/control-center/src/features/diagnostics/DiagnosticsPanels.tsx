import type { ControlCenterSession } from '@sapilume/core/control-center-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import actionList from '../../components/action-list.module.css';
import management from '../../components/management-card.module.css';
import primitives from '../../components/primitives.module.css';
import { StatusBadge } from '../../components/StatusBadge';
import { useInspector } from '../../inspector/InspectorProvider';
import { translate as t, type StringKey } from '../../i18n';
import {
  deriveSystemHealth,
  SYSTEM_HEALTH_LABELS,
  SYSTEM_HEALTH_TONES,
  type SystemHealth,
} from '../../session/system-health';
import styles from './diagnostics.module.css';

const HEALTH_DESCRIPTIONS: Readonly<Record<SystemHealth, StringKey>> = {
  failed: 'healthFailedDescription',
  'needs-attention': 'healthAttentionDescription',
  limited: 'healthLimitedDescription',
  'in-progress': 'healthProgressDescription',
  healthy: 'healthHealthyDescription',
};

export function DiagnosticsSummary({
  session,
  locale,
}: {
  session: ControlCenterSession;
  locale: Locale;
}) {
  const health = deriveSystemHealth(session);
  return (
    <>
      <section className={styles.healthHero} aria-labelledby="system-health-heading">
        <div>
          <p className={primitives.eyebrow}>{t('systemHealthSummary', locale)}</p>
          <h2 id="system-health-heading">{t(SYSTEM_HEALTH_LABELS[health], locale)}</h2>
          <p>{t(HEALTH_DESCRIPTIONS[health], locale)}</p>
        </div>
        <StatusBadge tone={SYSTEM_HEALTH_TONES[health]}>
          {t(SYSTEM_HEALTH_LABELS[health], locale)}
        </StatusBadge>
      </section>

      <section className={styles.metricGrid} aria-labelledby="diagnostics-heading">
        <h2 id="diagnostics-heading">{t('diagnosticsTitle', locale)}</h2>
        <div>
          <article><span>{t('diagnosticsVersion', locale)}</span><strong>{session.diagnostics.coreVersion}</strong></article>
          <article><span>{t('diagnosticsPendingJobs', locale)}</span><strong>{session.diagnostics.pendingJobs}</strong></article>
          <article><span>{t('diagnosticsFailedJobs', locale)}</span><strong>{session.diagnostics.failedJobs}</strong></article>
        </div>
      </section>

      <section className={styles.metricGrid} aria-labelledby="cognition-diagnostics-heading">
        <h2 id="cognition-diagnostics-heading">{t('diagnosticsCognitionTitle', locale)}</h2>
        <div>
          <article>
            <span>{t('diagnosticsCognitionPending', locale)}</span>
            <strong>{session.diagnostics.cognition.pendingOperations}</strong>
          </article>
          <article>
            <span>{t('diagnosticsCognitionProcessing', locale)}</span>
            <strong>{session.diagnostics.cognition.processingOperations}</strong>
          </article>
          <article>
            <span>{t('diagnosticsCognitionFailed', locale)}</span>
            <strong>{session.diagnostics.cognition.failedOperations}</strong>
          </article>
          <article>
            <span>{t('diagnosticsCognitionOpenTails', locale)}</span>
            <strong>{session.diagnostics.cognition.openTails}</strong>
          </article>
          <article>
            <span>{t('diagnosticsCognitionConflicts', locale)}</span>
            <strong>{session.diagnostics.cognition.conflictOperations}</strong>
          </article>
        </div>
        <details>
          <summary>{t('diagnosticsCognitionTechnical', locale)}</summary>
          <dl>
            <dt>processor</dt>
            <dd>{session.diagnostics.cognition.technical.processorVersion}</dd>
            <dt>coverage / holes</dt>
            <dd>
              {session.diagnostics.cognition.technical.coveredSegments} /{' '}
              {session.diagnostics.cognition.technical.holeSegments}
            </dd>
            <dt>lexical watermark</dt>
            <dd>
              {session.diagnostics.cognition.technical.lexicalWatermarkSeq} (+
              {session.diagnostics.cognition.technical.lexicalPendingReceipts} pending,{' '}
              {session.diagnostics.cognition.technical.lexicalFailedReceipts} failed)
            </dd>
            <dt>semantic relations</dt>
            <dd>{session.diagnostics.cognition.technical.semanticRelations}</dd>
          </dl>
        </details>
      </section>
    </>
  );
}

export function RecentActivityPanel({
  activity,
  locale,
}: {
  activity: ControlCenterSession['diagnostics']['recentActivity'];
  locale: Locale;
}) {
  const { openInspector } = useInspector();
  return (
    <section className={management.card} aria-labelledby="recent-activity-heading">
      <header className={management.header}>
        <div>
          <p className={primitives.eyebrow}>{t('diagnosticsJobsTitle', locale)}</p>
          <h2 id="recent-activity-heading">{t('recentActivityTitle', locale)}</h2>
        </div>
      </header>
      {activity.length === 0 ? (
        <p className={actionList.empty}>{t('recentActivityEmpty', locale)}</p>
      ) : (
        <ol className={actionList.list}>
          {activity.map((entry) => (
            <li key={entry.entryId}>
              <div>
                <strong>{entry.summary}</strong>
                <span>{new Date(entry.createdAtMs).toLocaleString(locale)}</span>
              </div>
              <button
                type="button"
                onClick={(event) =>
                  openInspector(
                    { kind: 'diagnostic-activity', id: entry.entryId },
                    event.currentTarget,
                  )
                }
              >
                {t('viewActivityDetails', locale)}
              </button>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
