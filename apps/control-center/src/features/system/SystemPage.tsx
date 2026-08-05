import { Link } from 'react-router';
import {
  NEEDS_ATTENTION_REGISTRY,
  type AgentConnectionReasonEntry,
} from '@sapilume/core/agent-connection-contract';
import { useInspector } from '../../app/inspector/InspectorProvider';
import { routeForId } from '../../app/route-registry';
import { PageHeader } from '../../components/PageHeader';
import { StatusBadge, type StatusTone } from '../../components/StatusBadge';
import { translate as t, type StringKey } from '../../i18n';
import { useSession } from '../../session/SessionProvider';
import { deriveSystemHealth, type SystemHealth } from './system-health';
import styles from './system.module.css';

const HEALTH_PRESENTATION: Record<
  SystemHealth,
  { label: StringKey; description: StringKey; tone: StatusTone }
> = {
  failed: { label: 'statusFailed', description: 'healthFailedDescription', tone: 'failed' },
  'needs-attention': {
    label: 'statusNeedsAttention',
    description: 'healthAttentionDescription',
    tone: 'attention',
  },
  limited: { label: 'statusLimited', description: 'healthLimitedDescription', tone: 'limited' },
  'in-progress': {
    label: 'statusInProgress',
    description: 'healthProgressDescription',
    tone: 'progress',
  },
  healthy: { label: 'statusHealthy', description: 'healthHealthyDescription', tone: 'healthy' },
};

export default function SystemPage() {
  const { openInspector } = useInspector();
  const { session, refreshFailed } = useSession();
  const locale = session?.userControl.locale ?? 'en';
  const route = routeForId('system');

  if (session === null) return null;

  const health = deriveSystemHealth(session);
  const presentation = HEALTH_PRESENTATION[health];

  return (
    <div className="page-stack">
      <PageHeader
        eyebrow={route.label[locale]}
        title={route.title[locale]}
        description={t('systemDescription', locale)}
        action={<Link className="button-link" to="/data-privacy">{t('systemBackupLink', locale)}</Link>}
      />
      {refreshFailed ? <p role="alert">{t('refreshFailed', locale)}</p> : null}

      <section className={styles.healthHero} aria-labelledby="system-health-heading">
        <div>
          <p className="eyebrow">{t('systemHealthSummary', locale)}</p>
          <h2 id="system-health-heading">{t(presentation.label, locale)}</h2>
          <p>{t(presentation.description, locale)}</p>
        </div>
        <StatusBadge tone={presentation.tone}>{t(presentation.label, locale)}</StatusBadge>
      </section>

      <section className={styles.metricGrid} aria-labelledby="diagnostics-heading">
        <h2 id="diagnostics-heading">{t('diagnosticsTitle', locale)}</h2>
        <div>
          <article><span>{t('diagnosticsVersion', locale)}</span><strong>{session.diagnostics.coreVersion}</strong></article>
          <article><span>{t('diagnosticsPendingJobs', locale)}</span><strong>{session.diagnostics.pendingJobs}</strong></article>
          <article><span>{t('diagnosticsFailedJobs', locale)}</span><strong>{session.diagnostics.failedJobs}</strong></article>
        </div>
      </section>

      <section className={styles.sectionCard} aria-labelledby="needs-attention-heading">
        <header>
          <div>
            <p className="eyebrow">{t('systemHealthSummary', locale)}</p>
            <h2 id="needs-attention-heading">{t('needsAttentionTitle', locale)}</h2>
          </div>
          <StatusBadge tone={session.needsAttention.length === 0 ? 'healthy' : 'attention'}>
            {session.needsAttention.length}
          </StatusBadge>
        </header>
        {session.needsAttention.length === 0 ? (
          <p className={styles.empty}>{t('needsAttentionEmpty', locale)}</p>
        ) : (
          <ul className={styles.issueList}>
            {session.needsAttention.map((issue) => {
              const entry = (NEEDS_ATTENTION_REGISTRY as Record<string, AgentConnectionReasonEntry>)[
                issue.code
              ]?.[locale];
              return (
                <li key={issue.issueId}>
                  <div>
                    <strong>{entry?.title ?? issue.code}</strong>
                    <span>{new Date(issue.updatedAtMs).toLocaleString(locale)}</span>
                  </div>
                  <button
                    type="button"
                    onClick={(event) =>
                      openInspector(
                        { kind: 'needs-attention', id: issue.issueId },
                        event.currentTarget,
                      )
                    }
                  >
                    {t('viewDetails', locale)}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className={styles.sectionCard} aria-labelledby="recent-activity-heading">
        <header>
          <div>
            <p className="eyebrow">{t('diagnosticsJobsTitle', locale)}</p>
            <h2 id="recent-activity-heading">{t('recentActivityTitle', locale)}</h2>
          </div>
        </header>
        {session.diagnostics.recentActivity.length === 0 ? (
          <p className={styles.empty}>{t('recentActivityEmpty', locale)}</p>
        ) : (
          <ol className={styles.activityList}>
            {session.diagnostics.recentActivity.map((entry) => (
              <li key={entry.entryId}>
                <div>
                  <strong>{entry.summary}</strong>
                  <span>{entry.kind} · {new Date(entry.createdAtMs).toLocaleString(locale)}</span>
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
    </div>
  );
}
