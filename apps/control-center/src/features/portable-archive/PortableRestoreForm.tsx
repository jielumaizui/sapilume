import { useState } from 'react';
import type { PortableRestorePreview } from '@sapilume/core/control-center/portable-restore-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { commandErrorText } from '../../api/command-error';
import { portableArchiveClient } from '../../api/portable-archive-client';
import { ApiCommandError } from '../../api/transport';
import { translate as t } from '../../i18n';
import styles from './portable-archive.module.css';

function restoreFailureText(error: unknown, locale: Locale): string {
  if (error instanceof ApiCommandError) {
    if (error.code === 'PORTABLE_RESTORE_TARGET_NOT_EMPTY') return t('portableRestoreTargetNotEmpty', locale);
    if (error.code === 'PORTABLE_RESTORE_ARCHIVE_INVALID') return t('portableRestoreArchiveInvalid', locale);
    if (error.code === 'PORTABLE_RESTORE_LIFECYCLE_REQUIRED') return t('portableRestoreLifecycleRequired', locale);
  }
  return commandErrorText(error, locale);
}

function RestoreFacts({ preview, locale }: { readonly preview: PortableRestorePreview; readonly locale: Locale }) {
  return (
    <div className={styles.restoreFacts} data-testid="portable-restore-facts">
      <p>
        {preview.format} v{preview.formatVersion} · {t('portableRestoreSource', locale)}: {preview.source.platform}/{preview.source.arch}
      </p>
      <p>
        {t('portableRestoreCompatibility', locale)} · DB v{preview.databaseSchemaVersion} → v{preview.compatibility.targetDatabaseSchemaVersion}
      </p>
      <p>{t('portableRestoreArchiveSize', locale).replace('{bytes}', String(preview.resources.archiveBytes))}</p>
      <p>{t('portableRestoreLogicalSize', locale).replace('{bytes}', String(preview.resources.authenticatedLogicalBytes))}</p>
      <p>
        {preview.ownerRecordCount} owner records · {preview.contentCount} content files · {preview.contentBytes} content bytes
      </p>
      <ul>
        <li>{t('portableRestoreBootstrapReplacement', locale)}</li>
        <li>{t('portableRestoreDiscardedRows', locale).replace('{count}', String(preview.target.discardedRows))}</li>
        <li>{t('portableRestoreRebuildRows', locale).replace('{count}', String(preview.target.rebuildableRows))}</li>
        <li>{t('portableRestoreVectorDeferred', locale)}</li>
        <li>{t('portableArchiveExclusionAgentNativeState', locale)}</li>
        <li>{t('portableArchiveExclusionCredentials', locale)}</li>
        <li>{t('portableArchiveExclusionDeviceLocalState', locale)}</li>
      </ul>
    </div>
  );
}

/** The sole Control Center consumer for the durable empty-install restore operation. */
export function PortableRestoreForm({ locale }: { readonly locale: Locale }) {
  const [archivePath, setArchivePath] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [preview, setPreview] = useState<PortableRestorePreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);

  const reset = async (): Promise<void> => {
    if (preview !== null) {
      setBusy(true);
      setFailure(null);
      try {
        await portableArchiveClient.cancelRestore(preview.operationId);
      } catch (error) {
        setFailure(error);
        setBusy(false);
        return;
      }
    }
    setArchivePath('');
    setPassphrase('');
    setPreview(null);
    setAccepted(false);
    setFailure(null);
    setBusy(false);
  };

  const authenticate = async (): Promise<void> => {
    const submitted = passphrase;
    setPassphrase('');
    setBusy(true);
    setFailure(null);
    try {
      setPreview((await portableArchiveClient.previewRestore({ archivePath, passphrase: submitted })).preview);
    } catch (error) {
      setFailure(error);
    } finally {
      setBusy(false);
    }
  };

  const confirm = async (): Promise<void> => {
    if (preview === null) return;
    const submitted = passphrase;
    setPassphrase('');
    setBusy(true);
    setFailure(null);
    try {
      await portableArchiveClient.confirmRestore({
        operationId: preview.operationId,
        previewBindingDigest: preview.previewBindingDigest,
        archivePath,
        passphrase: submitted,
      });
      setAccepted(true);
    } catch (error) {
      setFailure(error);
      setBusy(false);
    }
  };

  return (
    <div className={styles.restore} aria-labelledby="portable-restore-heading" data-testid="portable-restore-form">
      <h3 id="portable-restore-heading">{t('portableRestoreTitle', locale)}</h3>
      <p className={styles.summary}>{t('portableRestoreDescription', locale)}</p>
      {accepted ? (
        <div className={styles.resultSuccess} role="status" data-testid="portable-restore-accepted">
          <p>{t('portableRestoreAccepted', locale)}</p>
        </div>
      ) : (
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault();
            void (preview === null ? authenticate() : confirm());
          }}
        >
          <label>
            <span>{t('portableRestorePath', locale)}</span>
            <input
              required
              type="text"
              value={archivePath}
              placeholder={t('portableRestorePathPlaceholder', locale)}
              onChange={(event) => setArchivePath(event.target.value)}
            />
          </label>
          {preview === null ? null : <RestoreFacts preview={preview} locale={locale} />}
          <label htmlFor="portable-restore-passphrase">
            <span>{t(preview === null ? 'portableRestorePassphrase' : 'portableRestoreSecondPassphrase', locale)}</span>
          </label>
          <input
            id="portable-restore-passphrase"
            required
            minLength={12}
            type="password"
            autoComplete="off"
            aria-describedby="portable-restore-passphrase-hint"
            value={passphrase}
            onChange={(event) => setPassphrase(event.target.value)}
          />
          <span id="portable-restore-passphrase-hint" className={styles.hint}>
            {preview === null ? t('portableArchivePassphraseHint', locale) : t('portableRestoreSecondPassphraseHint', locale)}
          </span>
          <button type="submit" className="primary" disabled={busy}>
            {busy
              ? t(preview === null ? 'portableRestorePreviewing' : 'portableRestoreConfirming', locale)
              : t(preview === null ? 'portableRestorePreview' : 'portableRestoreConfirm', locale)}
          </button>
          {preview === null ? null : (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                void reset();
              }}
            >
              {t('portableRestoreReset', locale)}
            </button>
          )}
        </form>
      )}
      {failure === null ? null : <p role="alert">{restoreFailureText(failure, locale)}</p>}
    </div>
  );
}
