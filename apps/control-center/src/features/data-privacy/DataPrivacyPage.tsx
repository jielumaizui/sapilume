import { useState } from 'react';
import type { BackupPreview } from '@sapilume/core/control-center-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { ApiCommandError } from '../../api/authenticated-client';
import { routeForId } from '../../app/route-registry';
import { Dialog } from '../../components/Dialog';
import { PageHeader } from '../../components/PageHeader';
import { StatusBadge } from '../../components/StatusBadge';
import { translate as t, type StringKey } from '../../i18n';
import { useSession } from '../../session/SessionProvider';
import { backupPreviewOf, createBackup, restoreBackup } from './api';
import styles from './data-privacy.module.css';

const RESTORE_COMPLETE_KEY = 'sapilume.restore-complete.v1';

const DATA_USE_PRESENTATION = {
  NEW_CONVERSATION_CAPTURE: {
    label: 'dataUseCapture',
    description: 'dataUseCaptureDescription',
  },
  CONTEXT_DELIVERY: {
    label: 'dataUseContext',
    description: 'dataUseContextDescription',
  },
} as const;

type BackupFailureKey =
  | 'commandFailed'
  | 'backupFailedKeyMissing'
  | 'backupFailedKeyInvalid'
  | 'backupFailedArchiveInvalid'
  | 'backupFailedIncompatible'
  | 'backupFailedPath'
  | 'backupBusy';

function backupFailureKeyOf(error: unknown): BackupFailureKey {
  if (error instanceof ApiCommandError) {
    const mapped: Partial<Record<string, BackupFailureKey>> = {
      BACKUP_KEY_MISSING: 'backupFailedKeyMissing',
      BACKUP_KEY_INVALID: 'backupFailedKeyInvalid',
      BACKUP_OPERATION_IN_PROGRESS: 'backupBusy',
      BACKUP_ARCHIVE_INVALID: 'backupFailedArchiveInvalid',
      BACKUP_ARCHIVE_INCOMPATIBLE: 'backupFailedIncompatible',
      BACKUP_PATH_INVALID: 'backupFailedPath',
    };
    return mapped[error.code] ?? 'commandFailed';
  }
  return 'commandFailed';
}

function BackupPanel({ locale }: { locale: Locale }) {
  const [busy, setBusy] = useState(false);
  const [createdPath, setCreatedPath] = useState<string | null>(null);
  const [createSupportWarning, setCreateSupportWarning] = useState(false);
  const [restorePath, setRestorePath] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [oldDataPreview, setOldDataPreview] = useState<BackupPreview | null>(null);
  const [failure, setFailure] = useState<BackupFailureKey | null>(null);
  const [restored] = useState(() => {
    if (typeof window === 'undefined') return false;
    const completed = window.sessionStorage.getItem(RESTORE_COMPLETE_KEY) === 'yes';
    window.sessionStorage.removeItem(RESTORE_COMPLETE_KEY);
    return completed;
  });

  const closeConfirmation = () => {
    if (busy) return;
    setConfirming(false);
    setOldDataPreview(null);
  };

  const runCreate = async () => {
    setBusy(true);
    setFailure(null);
    setCreateSupportWarning(false);
    try {
      const result = await createBackup();
      setCreatedPath(result.path);
      setCreateSupportWarning(result.supportWarning === 'ACTIVITY_LOG_WRITE_FAILED');
    } catch (error) {
      setFailure(backupFailureKeyOf(error));
    } finally {
      setBusy(false);
    }
  };

  const runRestore = async (confirmOldData: boolean) => {
    setBusy(true);
    setFailure(null);
    try {
      await restoreBackup(restorePath.trim(), confirmOldData);
      window.sessionStorage.setItem(RESTORE_COMPLETE_KEY, 'yes');
      window.location.reload();
    } catch (error) {
      const preview = backupPreviewOf(error);
      if (preview !== null && !confirmOldData) {
        setOldDataPreview(preview);
      } else {
        setFailure(backupFailureKeyOf(error));
        setConfirming(false);
        setOldDataPreview(null);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={styles.backupCard} aria-labelledby="backup-heading">
      <div className={styles.sectionHeading}>
        <div>
          <p className="eyebrow">F0</p>
          <h2 id="backup-heading">{t('backupTitle', locale)}</h2>
          <p>{t('backupDescription', locale)}</p>
        </div>
        <button type="button" disabled={busy} onClick={() => void runCreate()}>
          {t('backupCreate', locale)}
        </button>
      </div>

      {createdPath === null ? null : (
        <p className={styles.createdPath}>
          <span>{t('backupCreated', locale)}</span><code>{createdPath}</code>
        </p>
      )}
      {createSupportWarning ? <p role="alert">{t('backupActivityLogWarning', locale)}</p> : null}
      {restored ? <p className={styles.success}>{t('backupRestored', locale)}</p> : null}

      <form
        className={styles.restoreForm}
        onSubmit={(event) => {
          event.preventDefault();
          if (restorePath.trim().length > 0) {
            setConfirming(true);
            setFailure(null);
          }
        }}
      >
        <label>
          <span>{t('backupPathPlaceholder', locale)}</span>
          <input
            type="text"
            value={restorePath}
            disabled={busy}
            placeholder={t('backupPathPlaceholder', locale)}
            aria-label={t('backupPathPlaceholder', locale)}
            onChange={(event) => setRestorePath(event.target.value)}
          />
        </label>
        <button type="submit" disabled={busy || restorePath.trim().length === 0}>
          {t('backupRestore', locale)}
        </button>
      </form>
      {failure === null ? null : <p role="alert">{t(failure as StringKey, locale)}</p>}
      <p className="hint">{t('backupHint', locale)}</p>

      <Dialog
        open={confirming}
        title={t('backupRestoreDialogTitle', locale)}
        closeLabel={t('dialogClose', locale)}
        onClose={closeConfirmation}
      >
        {oldDataPreview === null ? (
          <p role="alert">{t('backupRestoreConfirm', locale)}</p>
        ) : (
          <div className={styles.oldDataWarning}>
            <p role="alert">{t('backupRestoreOldDataWarning', locale)}</p>
            <p>{new Date(oldDataPreview.createdAtMs).toLocaleString(locale)}</p>
            <dl>
              {Object.entries(oldDataPreview.inventory).map(([key, value]) => (
                <div key={key}><dt>{key}</dt><dd>{value}</dd></div>
              ))}
            </dl>
          </div>
        )}
        <div className={styles.dialogActions}>
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => void runRestore(oldDataPreview !== null)}
          >
            {oldDataPreview === null
              ? t('backupRestoreConfirmButton', locale)
              : t('backupRestoreOldDataButton', locale)}
          </button>
          <button type="button" disabled={busy} onClick={closeConfirmation}>
            {t('backupRestoreCancel', locale)}
          </button>
        </div>
      </Dialog>
    </section>
  );
}

const BOUNDARIES = [
  ['boundaryAgentTitle', 'boundaryAgentBody'],
  ['boundaryDataTitle', 'boundaryDataBody'],
  ['boundaryRunTitle', 'boundaryRunBody'],
  ['boundaryDeleteTitle', 'boundaryDeleteBody'],
] as const;

export default function DataPrivacyPage() {
  const { session } = useSession();
  const locale = session?.userControl.locale ?? 'en';
  const route = routeForId('dataPrivacy');

  if (session === null) return null;

  return (
    <div className="page-stack">
      <PageHeader
        eyebrow={route.label[locale]}
        title={route.title[locale]}
        description={t('dataPrivacyDescription', locale)}
      />
      <section className={styles.permissionSection} aria-labelledby="data-uses-heading">
        <div className={styles.sectionHeading}>
          <div><p className="eyebrow">F0</p><h2 id="data-uses-heading">{t('dataUsesSectionTitle', locale)}</h2></div>
          <StatusBadge tone="neutral">{t('dataUseReadOnly', locale)}</StatusBadge>
        </div>
        <ul className={styles.permissionGrid}>
          {session.dataUses.map((permission) => {
            const presentation = DATA_USE_PRESENTATION[permission.useKind];
            return (
              <li key={permission.useKind}>
                <div className={styles.permissionTitle}>
                  <h3>{t(presentation.label, locale)}</h3>
                  <StatusBadge tone={permission.state === 'granted' ? 'healthy' : 'neutral'}>
                    {permission.state === 'granted' ? t('dataUseOn', locale) : t('dataUseOff', locale)}
                  </StatusBadge>
                </div>
                <p>{t(presentation.description, locale)}</p>
                <small>{t('dataUseGeneration', locale)} · {permission.generation}</small>
              </li>
            );
          })}
        </ul>
        <p className={styles.permissionHint}>{t('dataUseHint', locale)}</p>
      </section>

      <section className={styles.boundarySection} aria-labelledby="boundaries-heading">
        <h2 id="boundaries-heading">{t('dataBoundariesTitle', locale)}</h2>
        <div>
          {BOUNDARIES.map(([title, body], index) => (
            <article key={title}>
              <span>0{index + 1}</span>
              <h3>{t(title, locale)}</h3>
              <p>{t(body, locale)}</p>
            </article>
          ))}
        </div>
      </section>
      <BackupPanel locale={locale} />
    </div>
  );
}
