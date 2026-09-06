import type { BackupOperationProgress, ControlCenterSession } from '@sapilume/core/control-center/system-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { useEffect, useState } from 'react';
import { commandErrorText } from '../../api/command-error';
import { systemClient } from '../../api/system-client';
import { ApiCommandError } from '../../api/transport';
import { Dialog } from '../../components/Dialog';
import management from '../../components/management-card.module.css';
import primitives from '../../components/primitives.module.css';
import { translate as t } from '../../i18n';
import { platformCopy } from '../../i18n/platform-copy';
import styles from './backup-restore.module.css';

type BackupFailureKey =
  | 'backupFailedKeyMissing'
  | 'backupFailedKeyInvalid'
  | 'backupFailedArchiveInvalid'
  | 'backupFailedIncompatible'
  | 'backupFailedResourceLimit'
  | 'backupFailedReconciliation'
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
    BACKUP_AUTHENTICATION_FAILED: 'backupFailedArchiveInvalid',
    BACKUP_SCHEMA_FAMILY_UNSUPPORTED: 'backupFailedIncompatible',
    BACKUP_SCHEMA_VERSION_UNSUPPORTED: 'backupFailedIncompatible',
    BACKUP_RESOURCE_LIMIT_EXCEEDED: 'backupFailedResourceLimit',
    BACKUP_SECURITY_RECONCILIATION_FAILED: 'backupFailedReconciliation',
    BACKUP_PATH_INVALID: 'backupFailedPath',
  };
  return mapped[error.code] ?? null;
}

function backupFailureText(error: unknown, locale: Locale, platform: ControlCenterSession['platform']): string {
  const key = backupFailureKeyOf(error);
  if (key === null) return commandErrorText(error, locale);
  return key === 'backupFailedKeyMissing' || key === 'backupFailedKeyInvalid' ? platformCopy(key, locale, platform) : t(key, locale);
}

export function BackupRestorePanel({ locale, platform }: { locale: Locale; platform: ControlCenterSession['platform'] }) {
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<BackupOperationProgress>({ state: 'IDLE' });
  const [createdPath, setCreatedPath] = useState<string | null>(null);
  const [createSupportWarning, setCreateSupportWarning] = useState(false);
  const [restorePath, setRestorePath] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [failure, setFailure] = useState<BackupFailure | null>(null);
  const [restoreNotice, setRestoreNotice] = useState<'none' | 'verified'>('none');

  useEffect(() => {
    setRestoreNotice(systemClient.consumeRestoreCompleted());
  }, []);

  useEffect(() => {
    if (!busy) {
      setProgress({ state: 'IDLE' });
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async (): Promise<void> => {
      try {
        setProgress(await systemClient.backupProgress(controller.signal));
      } catch {
        // Restore publication rotates the browser session. The command
        // response remains authoritative and the page reload adopts it.
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 250);
    };
    void poll();
    return () => {
      controller.abort();
      if (timer !== null) clearTimeout(timer);
    };
  }, [busy]);

  const closeConfirmation = () => {
    if (busy) return;
    setConfirming(false);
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

  const runRestore = async () => {
    setBusy(true);
    setFailure(null);
    try {
      await systemClient.restoreBackup(restorePath.trim());
    } catch (error) {
      setFailure({ kind: 'command', error });
      setConfirming(false);
      setBusy(false);
      return;
    }
    try {
      window.location.reload();
    } catch {
      setFailure({ kind: 'reload' });
      setConfirming(false);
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
          <span>{t('backupCreated', locale)}</span>
          <code>{createdPath}</code>
        </p>
      )}
      {createSupportWarning ? <p role="alert">{t('backupActivityLogWarning', locale)}</p> : null}
      {busy ? (
        <div className={styles.progress} role="status" aria-live="polite">
          <span>{t('backupWorking', locale)}</span>
          <progress
            max={progress.state === 'RUNNING' && progress.totalBytes !== null ? progress.totalBytes : undefined}
            value={progress.state === 'RUNNING' && progress.totalBytes !== null ? progress.processedBytes : undefined}
          />
        </div>
      ) : null}
      {restoreNotice === 'verified' ? <p className={styles.success}>{t('backupRestored', locale)}</p> : null}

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
        <p role="alert">{failure.kind === 'reload' ? t('backupRestoredReloadFailed', locale) : backupFailureText(failure.error, locale, platform)}</p>
      )}
      <p className={primitives.hint}>{platformCopy('backupHint', locale, platform)}</p>

      <Dialog open={confirming} title={t('backupRestoreDialogTitle', locale)} closeLabel={t('dialogClose', locale)} onClose={closeConfirmation}>
        <p role="alert">{t('backupRestoreConfirm', locale)}</p>
        <div className={styles.dialogActions}>
          <button type="button" className="primary" disabled={busy} onClick={() => void runRestore()}>
            {t('backupRestoreConfirmButton', locale)}
          </button>
          <button type="button" disabled={busy} onClick={closeConfirmation}>
            {t('backupRestoreCancel', locale)}
          </button>
        </div>
      </Dialog>
    </section>
  );
}
