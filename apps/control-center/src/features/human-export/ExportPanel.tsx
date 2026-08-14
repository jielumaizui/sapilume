import { useEffect, useState } from 'react';
import type { Locale } from '@sapilume/core/user-control-contract';
import type {
  ExportOperationStatusView,
  ExportPreviewView,
} from '@sapilume/core/control-center/exports-contract';
import { ApiCommandError } from '../../api/transport';
import { exportsClient } from '../../api/exports-client';
import { commandErrorText } from '../../api/command-error';
import management from '../../components/management-card.module.css';
import primitives from '../../components/primitives.module.css';
import { translate as t } from '../../i18n';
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
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState<ExportOperationStatusView | null>(null);
  const [failure, setFailure] = useState<unknown>(null);

  useEffect(() => {
    if (!running) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async (): Promise<void> => {
      try {
        const next = (await exportsClient.exportStatus(controller.signal)).status;
        setStatus(next);
        if (next.state === 'IDLE') {
          // A Core restart forgets the in-flight run; surface an honest
          // terminal state with a retry path instead of polling forever.
          setRunning(false);
          setFailure(new ApiCommandError('EXPORT_INTERRUPTED', 0, undefined));
          return;
        }
        if (next.state !== 'RUNNING') {
          setRunning(false);
          return;
        }
      } catch {
        // A transient poll failure is retried; the command path reports errors.
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 250);
    };
    void poll();
    return () => {
      controller.abort();
      if (timer !== null) clearTimeout(timer);
    };
  }, [running]);

  const resetForNewAttempt = () => {
    setPreview(null);
    setStatus(null);
    setFailure(null);
    setRequestId(crypto.randomUUID());
  };

  const runPreview = async () => {
    setPreviewing(true);
    setFailure(null);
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
    if (preview === null) return;
    setFailure(null);
    setStatus(null);
    try {
      const response = await exportsClient.startExport({
        previewRequestId: preview.requestId,
        ...(destinationPath.trim().length === 0 ? {} : { destinationPath: destinationPath.trim() }),
      });
      setStatus(response.status);
      setRunning(true);
    } catch (error) {
      setFailure(error);
    }
  };

  const runCancel = async () => {
    try {
      const response = await exportsClient.cancelExport();
      setStatus(response.status);
      setRunning(response.status.state === 'RUNNING');
    } catch (error) {
      setFailure(error);
      setRunning(false);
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

      <fieldset className={styles.contentChoice} disabled={running || previewing}>
        <legend>{t('exportContentLabel', locale)}</legend>
        <label>
          <input
            type="radio"
            name="export-content"
            checked={!includeEvidence}
            onChange={() => {
              setIncludeEvidence(false);
              setPreview(null);
            }}
          />
          <span>{t('exportContentCognitionsOnly', locale)}</span>
        </label>
        <label>
          <input
            type="radio"
            name="export-content"
            checked={includeEvidence}
            onChange={() => {
              setIncludeEvidence(true);
              setPreview(null);
            }}
          />
          <span>{t('exportContentWithEvidence', locale)}</span>
        </label>
        {includeEvidence ? (
          <p className={styles.evidenceWarning}>{t('exportEvidenceWarning', locale)}</p>
        ) : null}
      </fieldset>

      <form
        className={styles.destinationForm}
        onSubmit={(event) => {
          event.preventDefault();
          if (!running && !previewing) void runPreview();
        }}
      >
        <label>
          <span>{t('exportDestinationLabel', locale)}</span>
          <input
            type="text"
            value={destinationPath}
            disabled={running || previewing}
            placeholder={t('exportDestinationPlaceholder', locale)}
            aria-label={t('exportDestinationLabel', locale)}
            onChange={(event) => {
              setDestinationPath(event.target.value);
              setPreview(null);
            }}
          />
        </label>
        <button type="submit" disabled={running || previewing}>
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
          <button
            type="button"
            className="primary"
            disabled={running}
            onClick={() => void runStart()}
          >
            {t('exportConfirmButton', locale)}
          </button>
        </div>
      )}

      {running ? (
        <div className={styles.progress} role="status" aria-live="polite" data-testid="export-progress">
          <span>{t('exportWorking', locale)}</span>
          <progress />
          <button type="button" onClick={() => void runCancel()}>
            {t('exportCancel', locale)}
          </button>
        </div>
      ) : null}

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
            <span>{t('exportPublishedAt', locale)}</span>{' '}
            <code data-testid="export-published-path">{status.path}</code>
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
          <p role="alert">
            {terminalKey === null ? status.code : t(terminalKey, locale)}
          </p>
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
