import type { BackupOperationProgress, ControlCenterSession } from '@sapilume/core/control-center/system-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { commandErrorText } from '../../api/command-error';
import { systemClient } from '../../api/system-client';
import { ApiCommandError, type RestoreCompletedNotice } from '../../api/transport';
import { Dialog } from '../../components/Dialog';
import management from '../../components/management-card.module.css';
import primitives from '../../components/primitives.module.css';
import { translate as t } from '../../i18n';
import { platformCopy } from '../../i18n/platform-copy';
import { useDurableOperationObservation } from '../durable-operation-observation';
import styles from './backup-restore.module.css';

type BackupFailureKey =
  | 'backupFailedKeyMissing'
  | 'backupFailedKeyInvalid'
  | 'backupFailedArchiveInvalid'
  | 'backupFailedIncompatible'
  | 'backupFailedResourceLimit'
  | 'backupFailedReconciliation'
  | 'backupFailedPath'
  | 'backupRestoredCompletionFailed'
  | 'backupBusy';

type BackupFailure = { kind: 'command'; error: unknown } | { kind: 'reload' };
type BackupCommand = 'CREATE' | 'RESTORE';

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
    RESTORE_COMMITTED_COMPLETION_FAILED: 'backupRestoredCompletionFailed',
  };
  return mapped[error.code] ?? null;
}

function backupFailureText(error: unknown, locale: Locale, platform: ControlCenterSession['platform']): string {
  const key = backupFailureKeyOf(error);
  if (key === null) return commandErrorText(error, locale);
  return key === 'backupFailedKeyMissing' || key === 'backupFailedKeyInvalid' ? platformCopy(key, locale, platform) : t(key, locale);
}

export function BackupRestorePanel({ locale, platform }: { locale: Locale; platform: ControlCenterSession['platform'] }) {
  const [pending, setPending] = useState<BackupCommand | null>(null);
  const pendingCommand = useRef<BackupCommand | null>(null);
  const [progress, setProgress] = useState<BackupOperationProgress>({ state: 'IDLE' });
  const [observationError, setObservationError] = useState<unknown>(null);
  const [createdPath, setCreatedPath] = useState<string | null>(null);
  const [createSupportWarning, setCreateSupportWarning] = useState(false);
  const [restorePath, setRestorePath] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [failure, setFailure] = useState<BackupFailure | null>(null);
  const [restoreNotice, setRestoreNotice] = useState<RestoreCompletedNotice>('none');
  const lifetime = useRef<AbortController | null>(null);
  const commandEpoch = useRef(0);
  const busy = pending !== null || progress.state === 'RUNNING';

  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => {
      controller.abort();
      lifetime.current = null;
      commandEpoch.current += 1;
    };
  }, []);

  useEffect(() => {
    setRestoreNotice(systemClient.consumeRestoreCompleted());
  }, []);

  const { observation, resume, stop } = useDurableOperationObservation({
    identity: 'backup-current',
    backoffOnProcessing: false,
    readReceipt: async (signal) => {
      const next = await systemClient.backupProgress(signal);
      // IDLE only ends observation; this process-local progress cannot prove a command outcome.
      const observing = next.state === 'RUNNING' || pendingCommand.current !== null;
      return { progress: next, outcome: observing ? ('PROCESSING' as const) : ('FINAL' as const) };
    },
    onReceipt: ({ progress: next }) => {
      setProgress(next);
      setObservationError(null);
    },
    rejectWhen: (error) =>
      error instanceof ApiCommandError && [401, 403, 404].includes(error.status) && !(error.status === 401 && pendingCommand.current === 'RESTORE'),
    onTransientError: setObservationError,
    onRejected: setObservationError,
  });
  const observationState = useRef(observation);
  useLayoutEffect(() => {
    observationState.current = observation;
  }, [observation]);

  const beginCommand = (action: BackupCommand) => {
    const signal = lifetime.current?.signal;
    if (signal === undefined || signal.aborted || pendingCommand.current !== null || progress.state === 'RUNNING') return null;
    pendingCommand.current = action;
    const epoch = ++commandEpoch.current;
    setPending(action);
    setFailure(null);
    setObservationError(null);
    resume();
    return () => !signal.aborted && epoch === commandEpoch.current;
  };
  const finishCommand = (completed: boolean) => {
    pendingCommand.current = null;
    setPending(null);
    const exhausted = observationState.current.kind === 'PAUSED' && observationState.current.reason === 'AUTOMATIC_WINDOW_EXHAUSTED';
    if (completed && !exhausted) resume();
  };

  const closeConfirmation = () => {
    setConfirming(false);
  };

  const runCreate = async () => {
    const current = beginCommand('CREATE');
    if (current === null) return;
    setCreateSupportWarning(false);
    let completed = false;
    try {
      const result = await systemClient.createBackup();
      if (!current()) return;
      completed = true;
      stop();
      setProgress({ state: 'IDLE' });
      setCreatedPath(result.path);
      setCreateSupportWarning(result.supportWarning === 'ACTIVITY_LOG_WRITE_FAILED');
    } catch (error) {
      if (!current()) return;
      setFailure({ kind: 'command', error });
    } finally {
      if (current()) finishCommand(completed);
    }
  };

  const runRestore = async () => {
    const current = beginCommand('RESTORE');
    if (current === null) return;
    try {
      const result = await systemClient.restoreBackup(restorePath.trim());
      if (current()) {
        stop();
        setProgress({ state: 'IDLE' });
        setRestoreNotice(result.cleanupPending ? 'cleanup-pending' : 'verified');
      }
    } catch (error) {
      if (!current()) return;
      setFailure({ kind: 'command', error });
      setConfirming(false);
      finishCommand(false);
      return;
    }
    // A committed restore replaces the whole Core session even if this panel
    // was left. SystemClient has adopted that session before resolving.
    try {
      window.location.reload();
    } catch {
      if (!current()) return;
      setFailure({ kind: 'reload' });
      setConfirming(false);
      finishCommand(true);
    }
  };

  return (
    <section className={management.card} aria-labelledby="backup-heading" data-testid="backup-restore-panel">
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
      {observation.kind === 'PAUSED' ? <p role="status">{t('backupObservationPaused', locale)}</p> : null}
      <button type="button" disabled={observation.kind === 'POLLING'} onClick={resume}>
        {t('backupCheckProgress', locale)}
      </button>
      {observationError === null ? null : pending === 'RESTORE' && observationError instanceof ApiCommandError && observationError.status === 401 ? (
        <p role="status">{t('backupRestoreResponsePending', locale)}</p>
      ) : (
        <p role="alert">
          {t(observationError instanceof ApiCommandError && observationError.status === 401 ? 'sessionReopenRequired' : 'requestFailed', locale)}
        </p>
      )}
      {restoreNotice === 'verified' ? <p className={styles.success}>{t('backupRestored', locale)}</p> : null}
      {restoreNotice === 'cleanup-pending' ? <p role="status">{t('backupRestoredCleanupPending', locale)}</p> : null}

      <form
        className={styles.restoreForm}
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && pendingCommand.current === null && restorePath.trim().length > 0) {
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
          <button type="button" onClick={closeConfirmation}>
            {t('backupRestoreCancel', locale)}
          </button>
        </div>
      </Dialog>
    </section>
  );
}
