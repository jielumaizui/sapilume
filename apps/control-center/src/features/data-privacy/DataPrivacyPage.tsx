import { useState } from 'react';
import type { BackupPreview } from '@sapilume/core/control-center-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { ApiCommandError } from '../../api/authenticated-client';
import { routeForId } from '../../app/route-registry';
import { translate as t, type StringKey } from '../../i18n';
import { useSession } from '../../session/SessionProvider';
import { backupPreviewOf, createBackup, restoreBackup } from './api';

const DATA_USE_LABELS = {
  NEW_CONVERSATION_CAPTURE: 'dataUseCapture',
  CONTEXT_DELIVERY: 'dataUseContext',
} as const;

type BackupFailureKey =
  | 'commandFailed'
  | 'backupFailedKeyMissing'
  | 'backupFailedKeyInvalid'
  | 'backupFailedArchiveInvalid'
  | 'backupFailedIncompatible'
  | 'backupFailedPath'
  | 'backupBusy'
  | 'backupRestoredReloadFailed';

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
  const { refresh } = useSession();
  const [busy, setBusy] = useState(false);
  const [createdPath, setCreatedPath] = useState<string | null>(null);
  const [createSupportWarning, setCreateSupportWarning] = useState(false);
  const [restorePath, setRestorePath] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [oldDataPreview, setOldDataPreview] = useState<BackupPreview | null>(null);
  const [failure, setFailure] = useState<BackupFailureKey | null>(null);
  const [restored, setRestored] = useState(false);

  const runCreate = async () => {
    setBusy(true);
    setFailure(null);
    setRestored(false);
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
    let restoreCommitted = false;
    try {
      await restoreBackup(restorePath.trim(), confirmOldData);
      restoreCommitted = true;
      await refresh();
      setConfirming(false);
      setOldDataPreview(null);
      setCreatedPath(null);
      setRestored(true);
    } catch (error) {
      if (restoreCommitted) {
        setConfirming(false);
        setOldDataPreview(null);
        setFailure('backupRestoredReloadFailed');
      } else {
        const preview = backupPreviewOf(error);
        if (preview !== null && !confirmOldData) {
          setOldDataPreview(preview);
        } else {
          setFailure(backupFailureKeyOf(error));
        }
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="surface-card" aria-labelledby="backup-heading">
      <h2 id="backup-heading">{t('backupTitle', locale)}</h2>
      <button type="button" disabled={busy} onClick={() => void runCreate()}>
        {t('backupCreate', locale)}
      </button>
      {createdPath !== null ? (
        <p className="hint">
          {t('backupCreated', locale)}
          <code>{createdPath}</code>
        </p>
      ) : null}
      {createSupportWarning ? <p role="alert">{t('backupActivityLogWarning', locale)}</p> : null}
      <form
        className="mapping-create"
        onSubmit={(event) => {
          event.preventDefault();
          if (restorePath.trim().length > 0) {
            setConfirming(true);
            setFailure(null);
            setRestored(false);
          }
        }}
      >
        <input
          type="text"
          value={restorePath}
          disabled={busy}
          placeholder={t('backupPathPlaceholder', locale)}
          aria-label={t('backupPathPlaceholder', locale)}
          onChange={(event) => setRestorePath(event.target.value)}
        />
        <button type="submit" disabled={busy || restorePath.trim().length === 0}>
          {t('backupRestore', locale)}
        </button>
      </form>
      {confirming && oldDataPreview === null ? (
        <div className="confirm-row">
          <p role="alert">{t('backupRestoreConfirm', locale)}</p>
          <button type="button" disabled={busy} onClick={() => void runRestore(false)}>
            {t('backupRestoreConfirmButton', locale)}
          </button>
          <button type="button" disabled={busy} onClick={() => setConfirming(false)}>
            {t('backupRestoreCancel', locale)}
          </button>
        </div>
      ) : null}
      {oldDataPreview !== null ? (
        <div className="confirm-row">
          <p role="alert">
            {t('backupRestoreOldDataWarning', locale)}{' '}
            {new Date(oldDataPreview.createdAtMs).toLocaleString()}
          </p>
          <button type="button" disabled={busy} onClick={() => void runRestore(true)}>
            {t('backupRestoreOldDataButton', locale)}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setOldDataPreview(null);
              setConfirming(false);
            }}
          >
            {t('backupRestoreCancel', locale)}
          </button>
        </div>
      ) : null}
      {restored ? <p className="status-healthy">{t('backupRestored', locale)}</p> : null}
      {failure !== null ? <p role="alert">{t(failure as StringKey, locale)}</p> : null}
      <p className="hint">{t('backupHint', locale)}</p>
    </section>
  );
}

export default function DataPrivacyPage() {
  const { session } = useSession();
  const locale = session?.userControl.locale ?? 'en';
  const route = routeForId('dataPrivacy');

  if (session === null) {
    return null;
  }

  return (
    <div className="page-stack">
      <header className="page-header">
        <div>
          <p className="eyebrow">{route.label[locale]}</p>
          <h1>{route.title[locale]}</h1>
        </div>
      </header>
      <section className="surface-card" aria-labelledby="data-uses-heading">
        <h2 id="data-uses-heading">{t('dataPrivacyTitle', locale)}</h2>
        <ul className="data-use-list">
          {session.dataUses.map((permission) => (
            <li key={permission.useKind} className="data-use-row">
              <span>{t(DATA_USE_LABELS[permission.useKind], locale)}</span>
              <span className={permission.state === 'granted' ? 'data-use-on' : 'data-use-off'}>
                {permission.state === 'granted'
                  ? t('dataUseOn', locale)
                  : t('dataUseOff', locale)}
              </span>
            </li>
          ))}
        </ul>
        <p className="hint">{t('dataUseHint', locale)}</p>
      </section>
      <BackupPanel locale={locale} />
    </div>
  );
}
