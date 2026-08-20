import { useState } from 'react';
import { Link } from 'react-router';
import linkStyles from '../components/link-button.module.css';
import { PageHeader } from '../components/PageHeader';
import primitives from '../components/primitives.module.css';
import { DiagnosticsSummary, RecentActivityPanel } from '../features/diagnostics/DiagnosticsPanels';
import { SupportBundlePanel } from '../features/diagnostics/SupportBundlePanel';
import { NeedsAttentionPanel } from '../features/needs-attention/NeedsAttentionPanel';
import { translate as t } from '../i18n';
import { useSession } from '../session/SessionProvider';
import type { PageEntryProps } from './page-entry';
import styles from './system-page.module.css';
import { diagnosticsClient } from '../api/diagnostics-client';
import type { DiagnosticsFullResponse } from '@sapilume/core/control-center/diagnostics-contract';

export default function SystemPage({ eyebrow, displayTitle, dataPrivacyPath }: PageEntryProps) {
  const {
    session,
    loadMoreNeedsAttention,
    refreshFailed,
    cacheMaintenanceFailed,
    refreshedAtMs,
  } = useSession();
  const [checking, setChecking] = useState(false);
  const [loadingAttention, setLoadingAttention] = useState(false);
  const [attentionLoadFailed, setAttentionLoadFailed] = useState(false);
  const [checkReceipt, setCheckReceipt] = useState<DiagnosticsFullResponse | null>(null);
  const [checkRequestFailed, setCheckRequestFailed] = useState(false);
  if (session === null) return null;
  const locale = session.userControl.locale ?? 'en';
  const runChecks = async () => {
    setChecking(true);
    setCheckReceipt(null);
    setCheckRequestFailed(false);
    try {
      const receipt = await diagnosticsClient.recheck();
      setCheckReceipt(receipt);
    } catch {
      setCheckRequestFailed(true);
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
      {checkReceipt === null && !checkRequestFailed ? null : (
        <p aria-live="polite" className={primitives.hint}>
          {t(checkRequestFailed || checkReceipt?.status === 'FAIL'
            ? 'diagnosticsChecksFailed' : 'diagnosticsChecksComplete', locale)}
        </p>
      )}
      {checkReceipt === null ? null : (
        <section className={styles.checkResults} aria-labelledby="diagnostic-check-results-heading">
          <h2 id="diagnostic-check-results-heading">{locale === 'zh' ? '检查结果' : 'Check results'}</h2>
          <ul>
            {checkReceipt.checks.map((check) => (
              <li key={check.checkId} data-diagnostic-status={check.status}>
                <strong>{check.checkId}</strong>
                <span>{check.status} · {check.reasonCode} · {check.recoveryAction}</span>
              </li>
            ))}
          </ul>
        </section>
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
      <SupportBundlePanel locale={locale} />
    </div>
  );
}
