import { useState } from 'react';
import { Link } from 'react-router';
import linkStyles from '../components/link-button.module.css';
import { PageHeader } from '../components/PageHeader';
import primitives from '../components/primitives.module.css';
import { DiagnosticsSummary, RecentActivityPanel } from '../features/diagnostics/DiagnosticsPanels';
import { NeedsAttentionPanel } from '../features/needs-attention/NeedsAttentionPanel';
import { translate as t } from '../i18n';
import { useSession } from '../session/SessionProvider';
import type { PageEntryProps } from './page-entry';
import styles from './system-page.module.css';

export default function SystemPage({ eyebrow, displayTitle, dataPrivacyPath }: PageEntryProps) {
  const {
    session,
    runDiagnosticsChecks,
    loadMoreNeedsAttention,
    refreshFailed,
    cacheMaintenanceFailed,
    refreshedAtMs,
  } = useSession();
  const [checking, setChecking] = useState(false);
  const [loadingAttention, setLoadingAttention] = useState(false);
  const [attentionLoadFailed, setAttentionLoadFailed] = useState(false);
  const [checkOutcome, setCheckOutcome] = useState<'idle' | 'complete' | 'failed'>('idle');
  if (session === null) return null;
  const locale = session.userControl.locale ?? 'en';
  const runChecks = async () => {
    setChecking(true);
    setCheckOutcome('idle');
    try {
      await runDiagnosticsChecks();
      setCheckOutcome('complete');
    } catch {
      setCheckOutcome('failed');
    } finally {
      setChecking(false);
    }
  };
  const loadAttention = async () => {
    setLoadingAttention(true);
    setAttentionLoadFailed(false);
    try {
      await loadMoreNeedsAttention();
    } catch {
      setAttentionLoadFailed(true);
    } finally {
      setLoadingAttention(false);
    }
  };
  return (
    <div className={primitives.pageStack} data-page-stack>
      <PageHeader
        eyebrow={eyebrow}
        title={displayTitle}
        displayTitle={displayTitle}
        description={t('systemDescription', locale)}
        action={
          <div className={styles.actions}>
            <button type="button" className="primary" disabled={checking} onClick={() => void runChecks()}>
              {t(checking ? 'diagnosticsRunningChecks' : 'diagnosticsRunChecks', locale)}
            </button>
            <Link className={linkStyles.linkButton} to={dataPrivacyPath}>
              {t('systemBackupLink', locale)}
            </Link>
          </div>
        }
      />
      {checkOutcome === 'idle' ? null : (
        <p aria-live="polite" className={primitives.hint}>
          {t(checkOutcome === 'complete' ? 'diagnosticsChecksComplete' : 'diagnosticsChecksFailed', locale)}
        </p>
      )}
      {refreshFailed ? <p role="alert">{t('refreshFailed', locale)}</p> : null}
      {cacheMaintenanceFailed
        ? <p role="alert">{t('displayCacheCleanupFailed', locale)}</p>
        : null}
      <DiagnosticsSummary session={session} locale={locale} observedAtMs={refreshedAtMs} />
      <NeedsAttentionPanel
        issues={session.needsAttention.issues}
        totalCount={session.needsAttention.totalCount}
        hasMore={session.needsAttention.nextCursor !== null}
        loadingMore={loadingAttention}
        onLoadMore={() => void loadAttention()}
        locale={locale}
      />
      {attentionLoadFailed ? <p role="alert">{t('needsAttentionLoadFailed', locale)}</p> : null}
      <RecentActivityPanel activity={session.diagnostics.recentActivity} locale={locale} />
    </div>
  );
}
