import { useEffect, useState } from 'react';
import type { BackupPreview } from '@sapilume/core/control-center/system-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { ApiCommandError } from '../../api/transport';
import { systemClient } from '../../api/system-client';
import { commandErrorText } from '../../api/command-error';
import { Dialog } from '../../components/Dialog';
import management from '../../components/management-card.module.css';
import primitives from '../../components/primitives.module.css';
import { translate as t, type StringKey } from '../../i18n';
import styles from './backup-restore.module.css';

const BACKUP_INVENTORY_LABELS = {
  projects: 'backupInventoryProjects',
  sources: 'backupInventorySources',
  sourceRevisions: 'backupInventorySourceRevisions',
  pendingInboxEvents: 'backupInventoryPendingInboxEvents',
  deletionTombstones: 'backupInventoryDeletionTombstones',
  dataUseGrants: 'backupInventoryDataUseGrants',
} as const satisfies Record<keyof BackupPreview['inventory'], StringKey>;

// Archives written before F1-02 carry no grant count; it is shown only when
// the manifest recorded one.
const BACKUP_INVENTORY_KEYS = (
  Object.keys(BACKUP_INVENTORY_LABELS) as Array<keyof BackupPreview['inventory']>
).filter((key) => key !== 'dataUseGrants');

type BackupFailureKey =
  | 'backupFailedKeyMissing'
  | 'backupFailedKeyInvalid'
  | 'backupFailedArchiveInvalid'
  | 'backupFailedIncompatible'
  | 'backupFailedPath'
  | 'backupBusy';

type BackupFailure = { kind: 'command'; error: unknown } | { kind: 'reload' };

function backupFailureKeyOf(error: unknown): BackupFailureKey | null {
  if (!(error instanceof ApiCommandError)) return null;
  const mapped: Partial<Record<string, BackupFailureKey>> = {
    BACKUP_KEY_MISSING: 'backupFailedKeyMissing',
    BACKUP_KEY_INVALID: 'backupFailedKeyInvalid',
    BACKUP_OPERATION_IN_PROGRESS: 'backupBusy',
    BACKUP_ARCHIVE_INVALID: 'backupFailedArchiveInvalid',
    BACKUP_ARCHIVE_INCOMPATIBLE: 'backupFailedIncompatible',
    BACKUP_PATH_INVALID: 'backupFailedPath',
  };
  return mapped[error.code] ?? null;
}

function backupFailureText(error: unknown, locale: Locale): string {
  const key = backupFailureKeyOf(error);
  return key === null ? commandErrorText(error, locale) : t(key, locale);
}

export function BackupRestorePanel({ locale }: { locale: Locale }) {
  const [busy, setBusy] = useState(false);
  const [createdPath, setCreatedPath] = useState<string | null>(null);
  const [createSupportWarning, setCreateSupportWarning] = useState(false);
  const [restorePath, setRestorePath] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [oldDataPreview, setOldDataPreview] = useState<BackupPreview | null>(null);
  const [failure, setFailure] = useState<BackupFailure | null>(null);
  const [restoreNotice, setRestoreNotice] = useState<'none' | 'verified' | 'unverified'>('none');

  useEffect(() => {
    let active = true;
    void systemClient.consumePendingRestoreReceipt().then(
      (result) => {
        if (active && result !== 'none') setRestoreNotice(result);
      },
      () => {
        if (active) setRestoreNotice('unverified');
      },
    );
    return () => {
      active = false;
    };
  }, []);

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
      const result = await systemClient.createBackup();
      setCreatedPath(result.path);
      setCreateSupportWarning(result.supportWarning === 'ACTIVITY_LOG_WRITE_FAILED');
    } catch (error) {
      setFailure({ kind: 'command', error });
    } finally {
      setBusy(false);
    }
  };

  const runRestore = async (confirmOldData: boolean) => {
    setBusy(true);
    setFailure(null);
    try {
      await systemClient.restoreBackup(restorePath.trim(), confirmOldData);
    } catch (error) {
      const preview = systemClient.backupPreviewOf(error);
      if (preview !== null && !confirmOldData) {
        setOldDataPreview(preview);
      } else {
        setFailure({ kind: 'command', error });
        setConfirming(false);
        setOldDataPreview(null);
      }
      setBusy(false);
      return;
    }
    try {
      window.location.reload();
    } catch {
      setFailure({ kind: 'reload' });
      setConfirming(false);
      setOldDataPreview(null);
      setBusy(false);
    }
  };

  return (
    <section className={management.card} aria-labelledby="backup-heading">
      <div className={styles.sectionHeading}>
        <div>
          <p className={primitives.eyebrow}>F0</p>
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
      {restoreNotice === 'verified' ? (
        <p className={styles.success}>{t('backupRestored', locale)}</p>
      ) : null}
      {restoreNotice === 'unverified' ? (
        <p role="alert">{t('backupRestoreReceiptUnverified', locale)}</p>
      ) : null}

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
      {failure === null ? null : (
        <p role="alert">
          {failure.kind === 'reload'
            ? t('backupRestoredReloadFailed', locale)
            : backupFailureText(failure.error, locale)}
        </p>
      )}
      <p className={primitives.hint}>{t('backupHint', locale)}</p>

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
              {BACKUP_INVENTORY_KEYS.map((key) => (
                <div key={key}>
                  <dt>{t(BACKUP_INVENTORY_LABELS[key], locale)}</dt>
                  <dd>{oldDataPreview.inventory[key]}</dd>
                </div>
              ))}
              {oldDataPreview.inventory.dataUseGrants === null ? null : (
                <div>
                  <dt>{t('backupInventoryDataUseGrants', locale)}</dt>
                  <dd>{oldDataPreview.inventory.dataUseGrants}</dd>
                </div>
              )}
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
