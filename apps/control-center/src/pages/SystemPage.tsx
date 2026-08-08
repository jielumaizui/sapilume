import { Link } from 'react-router';
import linkStyles from '../components/link-button.module.css';
import { PageHeader } from '../components/PageHeader';
import primitives from '../components/primitives.module.css';
import { DiagnosticsSummary, RecentActivityPanel } from '../features/diagnostics/DiagnosticsPanels';
import { NeedsAttentionPanel } from '../features/needs-attention/NeedsAttentionPanel';
import { translate as t } from '../i18n';
import { useSession } from '../session/SessionProvider';
import type { PageEntryProps } from './page-entry';

export default function SystemPage({ eyebrow, title, displayTitle, dataPrivacyPath }: PageEntryProps) {
  const { session, refreshFailed } = useSession();
  if (session === null) return null;
  const locale = session.userControl.locale ?? 'en';
  return (
    <div className={primitives.pageStack} data-page-stack>
      <PageHeader
        eyebrow={eyebrow}
        title={title}
        displayTitle={displayTitle}
        description={t('systemDescription', locale)}
        action={
          <Link className={linkStyles.linkButton} to={dataPrivacyPath}>
            {t('systemBackupLink', locale)}
          </Link>
        }
      />
      {refreshFailed ? <p role="alert">{t('refreshFailed', locale)}</p> : null}
      <DiagnosticsSummary session={session} locale={locale} />
      <NeedsAttentionPanel issues={session.needsAttention} locale={locale} />
      <RecentActivityPanel activity={session.diagnostics.recentActivity} locale={locale} />
    </div>
  );
}
