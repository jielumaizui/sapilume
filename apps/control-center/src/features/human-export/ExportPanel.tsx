import type { ExportOperationStatusView, ExportPreviewView } from '@sapilume/core/control-center/exports-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { useLayoutEffect, useRef, useState } from 'react';
import { commandErrorText, commandWasDefinitelyRejected } from '../../api/command-error';
import { exportsClient } from '../../api/exports-client';
import { ApiCommandError } from '../../api/transport';
import management from '../../components/management-card.module.css';
import primitives from '../../components/primitives.module.css';
import { translate as t } from '../../i18n';
import { useDurableOperationObservation } from '../durable-operation-observation';
import styles from './export.module.css';

type ExportFailureKey =
  | 'exportFailedNotFound'
  | 'exportFailedDrifted'
  | 'exportFailedExpired'
  | 'exportFailedConsumed'
  | 'exportFailedRequestConflict'
  | 'exportFailedBusy'
  | 'exportFailedDestination'
  | 'exportFailedDiskSpace'
  | 'exportFailedTooLarge'
  | 'exportFailedStale'
  | 'exportFailedIntegrity'
  | 'exportFailedNotRunning'
  | 'exportFailedInterrupted';

const FAILURE_KEYS: Partial<Record<string, ExportFailureKey>> = {
  EXPORT_PREVIEW_NOT_FOUND: 'exportFailedNotFound',
  EXPORT_PREVIEW_DRIFTED: 'exportFailedDrifted',
  EXPORT_PREVIEW_EXPIRED: 'exportFailedExpired',
  EXPORT_PREVIEW_CONSUMED: 'exportFailedConsumed',
  EXPORT_PREVIEW_REQUEST_CONFLICT: 'exportFailedRequestConflict',
  EXPORT_OPERATION_IN_PROGRESS: 'exportFailedBusy',
  EXPORT_DESTINATION_INVALID: 'exportFailedDestination',
  EXPORT_DISK_SPACE_INSUFFICIENT: 'exportFailedDiskSpace',
  EXPORT_PREVIEW_TOO_LARGE: 'exportFailedTooLarge',
  EXPORT_CUT_STALE: 'exportFailedStale',
  EXPORT_INTEGRITY_VIOLATION: 'exportFailedIntegrity',
  EXPORT_NOT_RUNNING: 'exportFailedNotRunning',
  EXPORT_INTERRUPTED: 'exportFailedInterrupted',
};

function exportFailureText(error: unknown, locale: Locale): string {
  if (error instanceof ApiCommandError) {
    const key = FAILURE_KEYS[error.code];
    if (key !== undefined) return t(key, locale);
  }
  return commandErrorText(error, locale);
}

function terminalFailureKey(status: ExportOperationStatusView): ExportFailureKey | null {
  if (status.state !== 'FAILED') return null;
  return FAILURE_KEYS[status.code] ?? null;
}

/**
 * The human-readable export panel (P2-01E Part 2): content choice →
 * destination → preview (denominator, bytes, cut) → confirm with live
 * progress and cancel → published result. One preview binds one export.
 */
export function ExportPanel({ locale }: { locale: Locale }) {
  const [includeEvidence, setIncludeEvidence] = useState(false);
  const [destinationPath, setDestinationPath] = useState('');
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [preview, setPreview] = useState<ExportPreviewView | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [starting, setStarting] = useState(false);
  const startPending = useRef(false);
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState<ExportOperationStatusView | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const [observationError, setObservationError] = useState<unknown>(null);
  const lifetime = useRef<object | null>(null);
  const commandEpoch = useRef(0);
  useLayoutEffect(() => {
    lifetime.current = {};
    return () => {
      lifetime.current = null;
      commandEpoch.current += 1;
    };
  }, []);
  const { observation, resume, stop } = useDurableOperationObservation({
    identity: 'human-readable-export',
    readReceipt: async (signal) => {
      const next = (await exportsClient.exportStatus(signal)).status;
      return { outcome: next.state === 'RUNNING' ? ('PROCESSING' as const) : ('FINAL' as const), status: next };
    },
    onReceipt: ({ status: next }) => {
      if ((preview !== null || previewing) && !running && next.state !== 'RUNNING') {
        setObservationError(null);
        return;
      }
      setStatus(next);
      setObservationError(null);
      setRunning(next.state === 'RUNNING');
      if (next.state === 'IDLE' && running) {
        // A missing receipt cannot prove whether a previously accepted export published.
        setFailure(new ApiCommandError('EXPORT_INTERRUPTED', 0, undefined));
      }
    },
    rejectWhen: (error) => error instanceof ApiCommandError && [401, 403, 404].includes(error.status),
    onTransientError: setObservationError,
    onRejected: (error) => {
      setStatus(null);
      setRunning(false);
      setFailure(error);
    },
  });

  const checkStatus = () => {
    setFailure(null);
    setObservationError(null);
    resume();
  };

  const resetForNewAttempt = () => {
    if (startPending.current || running || previewing) return;
    setPreview(null);
    setStatus(null);
    setFailure(null);
    setObservationError(null);
    setRequestId(crypto.randomUUID());
  };

  const selectContent = (nextIncludeEvidence: boolean) => {
    if (startPending.current || running || previewing) return;
    if (nextIncludeEvidence === includeEvidence) return;
    setIncludeEvidence(nextIncludeEvidence);
    setPreview(null);
    setStatus(null);
    setFailure(null);
    setObservationError(null);
    setRequestId(crypto.randomUUID());
  };

  const runPreview = async () => {
    if (startPending.current || running || previewing) return;
    const owner = lifetime.current;
    if (owner === null) return;
    const epoch = ++commandEpoch.current;
    const current = () => lifetime.current === owner && commandEpoch.current === epoch;
    setPreviewing(true);
    setFailure(null);
    setObservationError(null);
    setStatus(null);
    try {
      const response = await exportsClient.previewExport({ requestId, includeEvidence });
      if (!current()) return;
      setPreview(response.preview);
    } catch (error) {
      if (!current()) return;
      setPreview(null);
      setFailure(error);
    } finally {
      if (current()) setPreviewing(false);
    }
  };

  const runStart = async () => {
    if (preview === null || startPending.current || running || previewing) return;
    const owner = lifetime.current;
    if (owner === null) return;
    const epoch = ++commandEpoch.current;
    const current = () => lifetime.current === owner && commandEpoch.current === epoch;
    stop();
    startPending.current = true;
    setStarting(true);
    setFailure(null);
    setObservationError(null);
    setStatus(null);
    try {
      const response = await exportsClient.startExport({
        previewRequestId: preview.requestId,
        ...(destinationPath.trim().length === 0 ? {} : { destinationPath: destinationPath.trim() }),
      });
      if (!current()) return;
      setStatus(response.status);
      setRunning(response.status.state === 'RUNNING');
    } catch (error) {
      if (!current()) return;
      if (commandWasDefinitelyRejected(error)) {
        setFailure(error);
      } else {
        setObservationError(error);
        setRunning(true);
      }
    } finally {
      if (current()) {
        setPreview(null);
        setRequestId(crypto.randomUUID());
        startPending.current = false;
        setStarting(false);
        resume();
      }
    }
  };

  const runCancel = async () => {
    const owner = lifetime.current;
    if (owner === null) return;
    const epoch = ++commandEpoch.current;
    const current = () => lifetime.current === owner && commandEpoch.current === epoch;
    stop();
    try {
      const response = await exportsClient.cancelExport();
      if (!current()) return;
      setStatus(response.status);
      setObservationError(null);
      setRunning(response.status.state === 'RUNNING');
    } catch (error) {
      if (!current()) return;
      if (error instanceof ApiCommandError && error.code === 'EXPORT_NOT_RUNNING') {
        setFailure(error);
        setRunning(false);
      } else {
        setObservationError(error);
        setRunning(true);
      }
    } finally {
      if (current()) resume();
    }
  };

  const terminalKey = status === null ? null : terminalFailureKey(status);

  return (
    <section className={management.card} aria-labelledby="export-heading" data-testid="export-panel">
      <div className={styles.sectionHeading}>
        <div>
          <p className={primitives.eyebrow}>P2</p>
          <h2 id="export-heading">{t('exportTitle', locale)}</h2>
          <p>{t('exportDescription', locale)}</p>
        </div>
      </div>

      <fieldset className={styles.contentChoice} disabled={starting || running || previewing}>
        <legend>{t('exportContentLabel', locale)}</legend>
        <label>
          <input type="radio" name="export-content" checked={!includeEvidence} onChange={() => selectContent(false)} />
          <span>{t('exportContentCognitionsOnly', locale)}</span>
        </label>
        <label>
          <input type="radio" name="export-content" checked={includeEvidence} onChange={() => selectContent(true)} />
          <span>{t('exportContentWithEvidence', locale)}</span>
        </label>
        {includeEvidence ? <p className={styles.evidenceWarning}>{t('exportEvidenceWarning', locale)}</p> : null}
      </fieldset>

      <form
        className={styles.destinationForm}
        onSubmit={(event) => {
          event.preventDefault();
          void runPreview();
        }}
      >
        <label>
          <span>{t('exportDestinationLabel', locale)}</span>
          <input
            type="text"
            value={destinationPath}
            disabled={starting || running || previewing}
            placeholder={t('exportDestinationPlaceholder', locale)}
            aria-label={t('exportDestinationLabel', locale)}
            onChange={(event) => {
              if (startPending.current || running || previewing) return;
              setDestinationPath(event.target.value);
              setPreview(null);
            }}
          />
        </label>
        <button type="submit" disabled={starting || running || previewing}>
          {t('exportPreviewButton', locale)}
        </button>
      </form>

      {preview === null ? null : (
        <div className={styles.preview} data-testid="export-preview-summary">
          <p>
            {t('exportPreviewCognitions', locale).replace('{count}', String(preview.cognitionCount))}
            {' · '}
            {t('exportPreviewEvidenceSpans', locale).replace('{count}', String(preview.evidenceSpanCount))}
            {' · '}
            {t('exportPreviewBytes', locale).replace('{bytes}', String(preview.estimatedBytes))}
          </p>
          <button type="button" className="primary" disabled={starting || running || previewing} onClick={() => void runStart()}>
            {t('exportConfirmButton', locale)}
          </button>
        </div>
      )}

      {running || observation.kind === 'PAUSED' ? (
        <div className={styles.progress} role="status" aria-live="polite" data-testid="export-progress">
          <span>{observation.kind === 'PAUSED' ? t('exportObservationPaused', locale) : t('exportWorking', locale)}</span>
          {observation.kind === 'POLLING' ? <progress /> : null}
          {observation.kind === 'PAUSED' ? (
            <button type="button" onClick={checkStatus}>
              {t('exportCheckStatus', locale)}
            </button>
          ) : null}
          {running ? (
            <button type="button" onClick={() => void runCancel()}>
              {t('exportCancel', locale)}
            </button>
          ) : null}
        </div>
      ) : null}

      {observationError === null ? null : (
        <p role="alert" data-testid="export-observation-error">
          {commandErrorText(observationError, locale)} {t('exportObservationContinues', locale)}
        </p>
      )}

      {status?.state === 'COMPLETED' ? (
        <div className={styles.result} data-testid="export-result">
          <p>
            <strong>{t('exportCompleted', locale)}</strong>
            {' · '}
            {t('exportPreviewCognitions', locale).replace('{count}', String(status.cognitionCount))}
            {' · '}
            {t('exportPreviewEvidenceSpans', locale).replace('{count}', String(status.evidenceSpanCount))}
          </p>
          <p>
            <span>{t('exportPublishedAt', locale)}</span> <code data-testid="export-published-path">{status.path}</code>
          </p>
          <button type="button" onClick={resetForNewAttempt}>
            {t('exportAgain', locale)}
          </button>
        </div>
      ) : null}

      {status?.state === 'CANCELLED' ? (
        <div data-testid="export-cancelled">
          <p role="status">{t('exportCancelled', locale)}</p>
          <button type="button" onClick={resetForNewAttempt}>
            {t('exportAgain', locale)}
          </button>
        </div>
      ) : null}

      {status?.state === 'FAILED' ? (
        <div data-testid="export-failed">
          <p role="alert">{terminalKey === null ? status.code : t(terminalKey, locale)}</p>
          <button type="button" onClick={resetForNewAttempt}>
            {t('exportAgain', locale)}
          </button>
        </div>
      ) : null}

      {failure === null ? null : (
        <div data-testid="export-error">
          <p role="alert">{exportFailureText(failure, locale)}</p>
          <button type="button" onClick={resetForNewAttempt}>
            {t('exportAgain', locale)}
          </button>
        </div>
      )}
    </section>
  );
}
