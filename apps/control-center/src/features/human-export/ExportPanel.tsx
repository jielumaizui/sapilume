import type { ExportOperationStatusView, ExportPreviewView } from '@sapilume/core/control-center/exports-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { useEffect, useRef, useState } from 'react';
import { commandErrorText } from '../../api/command-error';
import { exportsClient } from '../../api/exports-client';
import { ApiCommandError } from '../../api/transport';
import { commandWasDefinitelyRejected } from '../../api/command-error';
import management from '../../components/management-card.module.css';
import primitives from '../../components/primitives.module.css';
import { translate as t } from '../../i18n';
import { observeDurableOperation } from '../durable-operation-observation';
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

type ExportObservation = { readonly kind: 'POLLING' } | { readonly kind: 'PAUSED'; readonly reason: 'PAGE_HIDDEN' | 'AUTOMATIC_WINDOW_EXHAUSTED' };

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
  const [observation, setObservation] = useState<ExportObservation>({ kind: 'POLLING' });
  const [observationCycle, setObservationCycle] = useState(0);

  useEffect(() => {
    if (!running) return undefined;
    void observationCycle;
    const controller = new AbortController();
    let mounted = true;
    setObservation({ kind: 'POLLING' });
    void observeDurableOperation({
      signal: controller.signal,
      readReceipt: async (signal) => {
        const next = (await exportsClient.exportStatus(signal)).status;
        if (mounted && !signal.aborted) {
          setStatus(next);
          setObservationError(null);
        }
        return { outcome: next.state === 'RUNNING' ? ('PROCESSING' as const) : ('FINAL' as const), status: next };
      },
      onTransientError: (error) => {
        if (mounted) setObservationError(error);
      },
    }).then((result) => {
      if (!mounted) return;
      if (result.kind === 'FINAL') {
        const next = result.receipt.status;
        setStatus(next);
        setObservationError(null);
        setRunning(false);
        if (next.state === 'IDLE') {
          // IDLE provides no publication receipt; it does not prove that
          // an earlier command left no file at the destination.
          setFailure(new ApiCommandError('EXPORT_INTERRUPTED', 0, undefined));
        }
      } else if (result.kind === 'PAUSED') {
        setObservation(result);
      } else if (result.kind === 'REJECTED') {
        setFailure(result.error);
        setRunning(false);
      }
    });
    return () => {
      mounted = false;
      controller.abort();
    };
  }, [observationCycle, running]);

  const checkStatus = () => {
    setFailure(null);
    setObservationError(null);
    setObservation({ kind: 'POLLING' });
    setObservationCycle((value) => value + 1);
  };

  const resetForNewAttempt = () => {
    if (startPending.current || running || previewing) return;
    setPreview(null);
    setStatus(null);
    setFailure(null);
    setObservationError(null);
    setObservation({ kind: 'POLLING' });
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
    setPreviewing(true);
    setFailure(null);
    setObservationError(null);
    setStatus(null);
    try {
      const response = await exportsClient.previewExport({ requestId, includeEvidence });
      setPreview(response.preview);
    } catch (error) {
      setPreview(null);
      setFailure(error);
    } finally {
      setPreviewing(false);
    }
  };

  const runStart = async () => {
    if (preview === null || startPending.current || running || previewing) return;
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
      setStatus(response.status);
      setRunning(response.status.state === 'RUNNING');
    } catch (error) {
      if (commandWasDefinitelyRejected(error)) {
        setFailure(error);
      } else {
        setObservationError(error);
        setObservation({ kind: 'POLLING' });
        setRunning(true);
      }
    } finally {
      setPreview(null);
      setRequestId(crypto.randomUUID());
      startPending.current = false;
      setStarting(false);
    }
  };

  const runCancel = async () => {
    try {
      const response = await exportsClient.cancelExport();
      setStatus(response.status);
      setObservationError(null);
      setRunning(response.status.state === 'RUNNING');
    } catch (error) {
      if (error instanceof ApiCommandError && error.code === 'EXPORT_NOT_RUNNING') {
        setFailure(error);
        setRunning(false);
      } else {
        setObservationError(error);
        setObservation({ kind: 'POLLING' });
        setRunning(true);
      }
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

      {running ? (
        <div className={styles.progress} role="status" aria-live="polite" data-testid="export-progress">
          <span>{observation.kind === 'PAUSED' ? t('exportObservationPaused', locale) : t('exportWorking', locale)}</span>
          {observation.kind === 'POLLING' ? <progress /> : null}
          {observation.kind === 'PAUSED' ? (
            <button type="button" onClick={checkStatus}>
              {t('exportCheckStatus', locale)}
            </button>
          ) : null}
          <button type="button" onClick={() => void runCancel()}>
            {t('exportCancel', locale)}
          </button>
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
