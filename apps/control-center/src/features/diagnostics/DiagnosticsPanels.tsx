import type { ControlCenterSession } from '@sapilume/core/control-center/system-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import primitives from '../../components/primitives.module.css';
import { useInspector } from '../../inspector/InspectorProvider';
import { translate as t, type StringKey } from '../../i18n';
import { deriveSystemHealth, SYSTEM_HEALTH_TONES, type SystemHealth } from '../../session/system-health';
import styles from './diagnostics.module.css';

const HEALTH_DESCRIPTIONS: Readonly<Record<SystemHealth, StringKey>> = {
  failed: 'healthFailedDescription',
  'needs-attention': 'healthAttentionDescription',
  limited: 'healthLimitedDescription',
  'in-progress': 'healthProgressDescription',
  healthy: 'healthHealthyDescription',
};

const HEALTH_CANONICAL_LABELS: Readonly<Record<SystemHealth, StringKey>> = {
  failed: 'diagnosticsStatusFailed',
  'needs-attention': 'diagnosticsStatusAttention',
  limited: 'diagnosticsStatusLimited',
  'in-progress': 'diagnosticsStatusProgress',
  healthy: 'diagnosticsStatusHealthy',
};

const OWNER_DESCRIPTIONS: Readonly<Record<SystemHealth, StringKey>> = {
  failed: 'diagnosticsOwnerFailedDetail',
  'needs-attention': 'diagnosticsOwnerAttentionDetail',
  limited: 'diagnosticsOwnerLimitedDetail',
  'in-progress': 'diagnosticsOwnerProgressDetail',
  healthy: 'diagnosticsOwnerHealthyDetail',
};

export function DiagnosticsSummary({ session, locale, observedAtMs }: { session: ControlCenterSession; locale: Locale; observedAtMs: number | null }) {
  const health = deriveSystemHealth(session);
  const cognition = session.diagnostics.cognition;
  const indexHealth: SystemHealth =
    cognition.technical.lexicalFailedReceipts > 0
      ? 'failed'
      : cognition.technical.lexicalPendingReceipts > 0 || cognition.technical.holeSegments > 0
        ? 'in-progress'
        : 'healthy';
  const indexDetail: StringKey =
    indexHealth === 'failed'
      ? 'diagnosticsIndexFailedDetail'
      : indexHealth === 'in-progress'
        ? 'diagnosticsIndexProgressDetail'
        : 'diagnosticsIndexHealthyDetail';
  const timestamp = observedAtMs === null ? '--:--:--' : new Date(observedAtMs).toLocaleTimeString(locale, { hour12: false });

  return (
    <section className={styles.diagnostics} aria-label={t('diagnosticsTitle', locale)} data-diagnostics-layout="refined">
      <div className={styles.healthGrid} data-health-grid>
        <article className={styles.healthCard} data-health-tone="healthy">
          <span className={styles.healthDot} aria-hidden="true" />
          <div>
            <strong>{t('diagnosticsCoreTitle', locale)}</strong>
            <small>
              {t('diagnosticsStatusHealthy', locale)} · {t('diagnosticsCoreDetail', locale)} {session.diagnostics.coreVersion}
            </small>
          </div>
        </article>
        <article className={styles.healthCard} data-health-tone="healthy">
          <span className={styles.healthDot} aria-hidden="true" />
          <div>
            <strong>{t('diagnosticsDatabaseTitle', locale)}</strong>
            <small>
              {t('diagnosticsStatusHealthy', locale)} · {t('diagnosticsDatabaseDetail', locale)}
            </small>
          </div>
        </article>
        <article className={styles.healthCard} data-health-tone={SYSTEM_HEALTH_TONES[indexHealth]}>
          <span className={styles.healthDot} aria-hidden="true" />
          <div>
            <strong>{t('diagnosticsIndexTitle', locale)}</strong>
            <small>
              {t(HEALTH_CANONICAL_LABELS[indexHealth], locale)} · {t(indexDetail, locale)}
            </small>
          </div>
        </article>
        <article className={styles.healthCard} data-health-tone={SYSTEM_HEALTH_TONES[health]}>
          <span className={styles.healthDot} aria-hidden="true" />
          <div>
            <strong>{t('diagnosticsOwnerTitle', locale)}</strong>
            <small>
              {t(HEALTH_CANONICAL_LABELS[health], locale)} · {t(OWNER_DESCRIPTIONS[health], locale)}
            </small>
          </div>
        </article>
      </div>

      <div className={styles.log} aria-label={t('diagnosticsLogTitle', locale)} data-diagnostic-log>
        <div>
          <time>{timestamp}</time> <span>core.health</span> status={health} version={session.diagnostics.coreVersion}
        </div>
        <div>
          <time>{timestamp}</time> <span>cognition.index</span> watermark={cognition.technical.lexicalWatermarkSeq} pending=
          {cognition.technical.lexicalPendingReceipts} failed={cognition.technical.lexicalFailedReceipts} holes=
          {cognition.technical.holeSegments}
        </div>
        <div>
          <time>{timestamp}</time> <span>background.work</span> pending={session.diagnostics.pendingJobs} failed=
          {session.diagnostics.failedJobs}
        </div>
        <div>
          <time>{timestamp}</time> <span>attention.owner</span> open={session.needsAttention.totalCount}
        </div>
      </div>

      <aside className={styles.futureNote} data-future-note>
        <strong>{t('diagnosticsFutureTitle', locale)}</strong>
        <span>{t('diagnosticsFutureBody', locale)}</span>
      </aside>

      <section className={styles.compactSection} aria-labelledby="cognition-diagnostics-heading">
        <header className={styles.sectionHeader}>
          <div>
            <p className={primitives.eyebrow}>{t('diagnosticsJobsTitle', locale)}</p>
            <h2 id="cognition-diagnostics-heading">{t('diagnosticsCognitionTitle', locale)}</h2>
          </div>
          <span className={styles.sectionStatus}>{t(HEALTH_DESCRIPTIONS[health], locale)}</span>
        </header>
        <dl className={styles.counterList}>
          <div>
            <dt>{t('diagnosticsCognitionPending', locale)}</dt>
            <dd>{cognition.pendingOperations}</dd>
          </div>
          <div>
            <dt>{t('diagnosticsCognitionProcessing', locale)}</dt>
            <dd>{cognition.processingOperations}</dd>
          </div>
          <div>
            <dt>{t('diagnosticsCognitionFailed', locale)}</dt>
            <dd>{cognition.failedOperations}</dd>
          </div>
          <div>
            <dt>{t('diagnosticsCognitionOpenTails', locale)}</dt>
            <dd>{cognition.openTails}</dd>
          </div>
          <div>
            <dt>{t('diagnosticsCognitionConflicts', locale)}</dt>
            <dd>{cognition.conflictOperations}</dd>
          </div>
        </dl>
        <details>
          <summary>{t('diagnosticsCognitionTechnical', locale)}</summary>
          <dl>
            <dt>processor</dt>
            <dd>{cognition.technical.processorVersion}</dd>
            <dt>coverage / holes</dt>
            <dd>
              {cognition.technical.coveredSegments} / {cognition.technical.holeSegments}
            </dd>
            <dt>lexical watermark</dt>
            <dd>
              {cognition.technical.lexicalWatermarkSeq} (+{cognition.technical.lexicalPendingReceipts} pending, {cognition.technical.lexicalFailedReceipts}{' '}
              failed)
            </dd>
            <dt>semantic relations</dt>
            <dd>{cognition.technical.semanticRelations}</dd>
          </dl>
        </details>
      </section>
    </section>
  );
}

export function RecentActivityPanel({ activity, locale }: { activity: ControlCenterSession['diagnostics']['recentActivity']; locale: Locale }) {
  const { openInspector } = useInspector();
  return (
    <section className={styles.compactSection} aria-labelledby="recent-activity-heading">
      <header className={styles.sectionHeader}>
        <div>
          <p className={primitives.eyebrow}>{t('diagnosticsJobsTitle', locale)}</p>
          <h2 id="recent-activity-heading">{t('recentActivityTitle', locale)}</h2>
        </div>
      </header>
      {activity.length === 0 ? (
        <p className={styles.empty}>{t('recentActivityEmpty', locale)}</p>
      ) : (
        <ol className={styles.timeline}>
          {activity.map((entry) => (
            <li key={entry.entryId}>
              <div>
                <strong>{entry.summary}</strong>
                <span>{new Date(entry.createdAtMs).toLocaleString(locale)}</span>
              </div>
              <button type="button" onClick={(event) => openInspector({ kind: 'diagnostic-activity', id: entry.entryId }, event.currentTarget)}>
                {t('viewActivityDetails', locale)}
              </button>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
