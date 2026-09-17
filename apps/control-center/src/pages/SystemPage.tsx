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
import { HelpPanel } from '../features/help/HelpPanel';
import { StoragePanel } from '../features/diagnostics/StoragePanel';
import { sessionIdentity } from '../session/session-state';

const diagnosticArea: Record<DiagnosticsFullResponse['checks'][number]['area'], { en: string; zh: string }> = {
  INSTALLATION: { en: 'Installation', zh: '安装' },
  STORAGE: { en: 'Storage', zh: '存储' },
  PROJECTIONS: { en: 'Reading views', zh: '阅读视图' },
  PORTABLE: { en: 'Portable archives', zh: '便携归档' },
  RUNTIME: { en: 'Runtime', zh: '运行环境' },
  BRIDGE: { en: 'Agent connections', zh: 'Agent 接入' },
  BUILD: { en: 'Build', zh: '版本构建' },
};

export default function SystemPage({ eyebrow, displayTitle, dataPrivacyPath }: PageEntryProps) {
  const { session, loadMoreNeedsAttention, refreshFailed, cacheMaintenanceFailed, refreshedAtMs } = useSession();
  const [checking, setChecking] = useState(false);
  const [loadingAttention, setLoadingAttention] = useState(false);
  const [attentionLoadFailed, setAttentionLoadFailed] = useState(false);
  const [checkReceipt, setCheckReceipt] = useState<DiagnosticsFullResponse | null>(null);
  const [checkRequestFailed, setCheckRequestFailed] = useState(false);
  if (session === null) return null;
  const locale = session.userControl.locale ?? 'en';
  const runChecks = async () => {
    setChecking(true);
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
          {t(checkRequestFailed || checkReceipt?.status === 'FAIL' ? 'diagnosticsChecksFailed' : 'diagnosticsChecksComplete', locale)}
        </p>
      )}
      {checkReceipt === null ? null : (
        <section className={styles.checkResults} aria-labelledby="diagnostic-check-results-heading">
          <h2 id="diagnostic-check-results-heading">{locale === 'zh' ? '检查结果' : 'Check results'}</h2>
          <ul>
            {checkReceipt.checks.map((check) => (
              <li key={check.checkId} data-diagnostic-status={check.status}>
                <strong>
                  {locale === 'zh' ? '系统检查' : 'System check'} · {diagnosticArea[check.area][locale]}
                </strong>
                <div>
                  {check.status === 'PASS'
                    ? locale === 'zh'
                      ? '检查通过，暂无影响。'
                      : 'Passed; no impact found.'
                    : check.status === 'SKIPPED'
                      ? locale === 'zh'
                        ? '此检查未运行；当前状态尚未确认。'
                        : 'This check did not run; current status is unconfirmed.'
                      : locale === 'zh'
                        ? '检查发现问题，相关功能可能暂不可用。'
                        : 'The check found an issue; related features may be unavailable.'}{' '}
                  {check.recoveryAction === 'RETRY'
                    ? locale === 'zh'
                      ? '下一步：修复原因后重试。'
                      : 'Next: fix the cause and retry.'
                    : check.recoveryAction === 'CONTACT_SUPPORT'
                      ? locale === 'zh'
                        ? '下一步：保存诊断包并寻求支持。'
                        : 'Next: save a support bundle and seek help.'
                      : check.recoveryAction === 'OPEN_SYSTEM_DIAGNOSTICS'
                        ? locale === 'zh'
                          ? '下一步：查看系统诊断详情。'
                          : 'Next: inspect System diagnostics.'
                        : ''}
                  <details>
                    <summary>{locale === 'zh' ? '技术详情' : 'Technical details'}</summary>
                    <code>
                      {check.checkId} · {check.reasonCode}
                    </code>
                  </details>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
      {refreshFailed ? <p role="alert">{t('refreshFailed', locale)}</p> : null}
      {cacheMaintenanceFailed ? <p role="alert">{t('displayCacheCleanupFailed', locale)}</p> : null}
      <StoragePanel key={sessionIdentity(session)} locale={locale} />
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
      <HelpPanel locale={locale} platform={session.platform.kind} />
    </div>
  );
}
