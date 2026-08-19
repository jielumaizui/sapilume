import { PageHeader } from '../components/PageHeader';
import primitives from '../components/primitives.module.css';
import { BackupRestorePanel } from '../features/backup-restore/BackupRestorePanel';
import { DataUsePanel } from '../features/data-use/DataUsePanel';
import { FileImportPanel } from '../features/file-import/FileImportPanel';
import { ExportPanel } from '../features/human-export/ExportPanel';
import { PortableArchivePanel } from '../features/portable-archive/PortableArchivePanel';
import { translate as t } from '../i18n';
import { useSession } from '../session/SessionProvider';
import type { PageEntryProps } from './page-entry';

export default function DataPrivacyPage({ eyebrow, title, displayTitle }: PageEntryProps) {
  const { session } = useSession();
  if (session === null) return null;
  const locale = session.userControl.locale ?? 'en';
  return (
    <div className={primitives.pageStack} data-page-stack>
      <PageHeader
        eyebrow={eyebrow}
        title={title}
        displayTitle={displayTitle}
        description={t('dataPrivacyDescription', locale)}
      />
      <DataUsePanel dataUses={session.dataUses} locale={locale} />
      <FileImportPanel locale={locale} />
      <BackupRestorePanel locale={locale} />
      <ExportPanel locale={locale} />
      <PortableArchivePanel locale={locale} />
    </div>
  );
}
