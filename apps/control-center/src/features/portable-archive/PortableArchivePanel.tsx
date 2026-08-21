import { useCallback, useEffect, useState } from 'react';
import type { PortableArchivePreview, PortableArchiveStatus } from '@sapilume/core/control-center/portable-archive-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { commandErrorText } from '../../api/command-error';
import { portableArchiveClient } from '../../api/portable-archive-client';
import { ApiCommandError, ApiRequestTimeout } from '../../api/transport';
import management from '../../components/management-card.module.css';
import primitives from '../../components/primitives.module.css';
import { translate as t } from '../../i18n';
import styles from './portable-archive.module.css';
import { PortableRestoreForm } from './PortableRestoreForm';

const ACTIVE_STATES = new Set<PortableArchiveStatus['state']>(['ENCRYPTING', 'VERIFYING', 'PUBLISH_INTENT', 'PUBLISHING']);
const RETRIEVAL_ATTEMPTS = 3;

function active(state: PortableArchiveStatus['state']): boolean {
  return ACTIVE_STATES.has(state);
}

function activeStateText(status: PortableArchiveStatus, locale: Locale): string {
  if (status.state === 'ENCRYPTING') return t('portableArchiveStateEncrypting', locale);
  if (status.state === 'VERIFYING') return t('portableArchiveStateVerifying', locale);
  return t('portableArchiveStatePublishing', locale);
}

function timestampView(epochMs: number): { readonly dateTime: string | null; readonly text: string } {
  const date = new Date(epochMs);
  if (Number.isNaN(date.valueOf())) return { dateTime: null, text: `${epochMs} ms` };
  const iso = date.toISOString();
  return { dateTime: iso, text: iso };
}

function terminalMessage(status: PortableArchiveStatus, locale: Locale): string {
  if (status.state === 'COMPLETED') return t('portableArchiveCompleted', locale);
  if (status.state === 'CANCELLED') return t('portableArchiveCancelled', locale);
  if (status.state === 'EXPIRED') return t('portableArchiveExpired', locale);
  if (status.state === 'CLEANUP_PENDING') return t('portableArchiveCleanupPending', locale);
  return t('portableArchiveFailed', locale);
}

function terminalIsSuccess(status: PortableArchiveStatus): boolean {
  return status.state === 'COMPLETED';
}

function ArchiveFacts({
  preview,
  locale,
  receipt = false,
  completedAtMs = null,
}: {
  readonly preview: PortableArchivePreview;
  readonly locale: Locale;
  readonly receipt?: boolean | undefined;
  readonly completedAtMs?: number | null | undefined;
}) {
  const expiry = timestampView(preview.expiresAtMs);
  const completion = completedAtMs === null ? null : timestampView(completedAtMs);
  const exclusions = [
    [t('portableArchiveExclusionAgentNativeState', locale), preview.exclusions.agentNativeState],
    [t('portableArchiveExclusionCredentials', locale), preview.exclusions.credentials],
    [t('portableArchiveExclusionDerivedState', locale), preview.exclusions.derivedState],
    [t('portableArchiveExclusionDeviceLocalState', locale), preview.exclusions.deviceLocalState],
    [t('portableArchiveExclusionLocalModelArtifacts', locale), preview.exclusions.localModelArtifacts],
  ] as const;
  return (
    <div className={receipt ? styles.receiptFacts : undefined} data-testid={receipt ? 'portable-archive-receipt-facts' : undefined}>
      <p>
        {t('portableArchiveFormat', locale)}: {preview.format} v{preview.formatVersion}
      </p>
      <p>
        {t('portableArchiveItems', locale).replace('{count}', String(preview.totalItems))} ·{' '}
        {t('portableArchiveBytes', locale).replace('{bytes}', String(preview.totalBytes))}
      </p>
      <p>{t('portableArchiveContentFiles', locale).replace('{count}', String(preview.contentFileCount))}</p>
      <p>
        {t('portableArchiveCut', locale)}: <code>{preview.cutDigest}</code>
      </p>
      {receipt ? null : (
        <p>
          {t('portableArchiveExpiresAt', locale)}: {expiry.dateTime === null ? expiry.text : <time dateTime={expiry.dateTime}>{expiry.text}</time>}
        </p>
      )}
      {receipt && completion !== null ? (
        <p>
          {t('portableArchiveCompletedAt', locale)}:{' '}
          {completion.dateTime === null ? completion.text : <time dateTime={completion.dateTime}>{completion.text}</time>}
        </p>
      ) : null}
      <strong>{t('portableArchiveOwners', locale)}</strong>
      <ul>
        {preview.owners.map((owner) => (
          <li key={owner.ownerId}>
            {t('portableArchiveOwnerSummary', locale).replace('{owner}', owner.ownerId).replace('{count}', String(owner.recordCount))}
            {' · '}
            {t('portableArchiveBytes', locale).replace('{bytes}', String(owner.logicalBytes))}
          </li>
        ))}
      </ul>
      <strong>{t('portableArchiveExclusions', locale)}</strong>
      <ul>
        {exclusions.map(([label, value]) => (
          <li key={label}>
            {label} <code>{value}</code>
          </li>
        ))}
      </ul>
      {receipt ? null : <p>{t('portableArchiveLimits', locale)}</p>}
    </div>
  );
}

/** Data & Privacy consumer for one durable SAPPA01 operation. */
export function PortableArchivePanel({ locale }: { locale: Locale }) {
  const [destinationPath, setDestinationPath] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [preview, setPreview] = useState<PortableArchivePreview | null>(null);
  const [status, setStatus] = useState<PortableArchiveStatus | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [reconciliationNeeded, setReconciliationNeeded] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const running = status !== null && active(status.state) && !reconciliationNeeded;

  const reconcileStatus = useCallback(async (operationId: string, signal?: AbortSignal): Promise<PortableArchiveStatus | null> => {
    if (signal?.aborted) return null;
    setReconciling(true);
    setFailure(null);
    let lastFailure: unknown = null;
    try {
      for (let attempt = 0; attempt < RETRIEVAL_ATTEMPTS; attempt += 1) {
        try {
          const response = signal === undefined ? await portableArchiveClient.status(operationId) : await portableArchiveClient.status(operationId, signal);
          const next = response.status;
          if (signal?.aborted) return null;
          setStatus(next);
          setReconciliationNeeded(false);
          return next;
        } catch (error) {
          if (signal?.aborted) return null;
          lastFailure = error;
        }
      }
      setFailure(lastFailure);
      setReconciliationNeeded(true);
      return null;
    } finally {
      if (!signal?.aborted) setReconciling(false);
    }
  }, []);

  useEffect(() => {
    if (!running || preview === null) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async (): Promise<void> => {
      try {
        const next = (await portableArchiveClient.status(preview.operationId, controller.signal)).status;
        setStatus(next);
        if (active(next.state) && !controller.signal.aborted) timer = setTimeout(() => void poll(), 250);
      } catch {
        if (!controller.signal.aborted) {
          const recovered = await reconcileStatus(preview.operationId, controller.signal);
          if (recovered !== null && active(recovered.state) && !controller.signal.aborted) {
            timer = setTimeout(() => void poll(), 250);
          }
        }
      }
    };
    void poll();
    return () => {
      controller.abort();
      if (timer !== null) clearTimeout(timer);
    };
  }, [preview, reconcileStatus, running]);

  const reset = (): void => {
    setDestinationPath('');
    setPassphrase('');
    setPreview(null);
    setStatus(null);
    setFailure(null);
    setReconciling(false);
    setReconciliationNeeded(false);
  };

  const createPreview = async (): Promise<void> => {
    setPreviewing(true);
    setFailure(null);
    setStatus(null);
    setReconciliationNeeded(false);
    try {
      const next = (await portableArchiveClient.preview()).preview;
      setPreview(next);
    } catch (error) {
      setPreview(null);
      setFailure(error);
    } finally {
      setPreviewing(false);
    }
  };

  const start = async (): Promise<void> => {
    if (preview === null) return;
    setFailure(null);
    const submittedPassphrase = passphrase;
    setPassphrase('');
    try {
      setStatus(
        (
          await portableArchiveClient.start({
            operationId: preview.operationId,
            passphrase: submittedPassphrase,
            destinationPath,
          })
        ).status,
      );
    } catch (error) {
      if (error instanceof ApiRequestTimeout && error.outcomeMayBeCommitted) {
        await reconcileStatus(preview.operationId);
        return;
      }
      setFailure(error);
    }
  };

  const cancel = async (): Promise<void> => {
    if (preview === null) return;
    setPassphrase('');
    try {
      setStatus((await portableArchiveClient.cancel(preview.operationId)).status);
    } catch (error) {
      if (error instanceof ApiCommandError && error.code === 'PORTABLE_ARCHIVE_NOT_CANCELLABLE') {
        await reconcileStatus(preview.operationId);
        return;
      }
      setFailure(error);
    }
  };

  const terminal =
    status?.state === 'COMPLETED' ||
    status?.state === 'CANCELLED' ||
    status?.state === 'EXPIRED' ||
    status?.state === 'FAILED' ||
    status?.state === 'CLEANUP_PENDING';

  return (
    <section className={management.card} aria-labelledby="portable-archive-heading" data-testid="portable-archive-panel">
      <div>
        <p className={primitives.eyebrow}>P2</p>
        <h2 id="portable-archive-heading">{t('portableArchiveTitle', locale)}</h2>
        <p className={styles.summary}>{t('portableArchiveDescription', locale)}</p>
      </div>

      {preview === null ? (
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault();
            void createPreview();
          }}
        >
          <label>
            <span>{t('portableArchiveDestination', locale)}</span>
            <input
              required
              type="text"
              value={destinationPath}
              placeholder={t('portableArchiveDestinationPlaceholder', locale)}
              onChange={(event) => setDestinationPath(event.target.value)}
            />
          </label>
          <button type="submit" className="primary" disabled={previewing}>
            {t('portableArchivePreview', locale)}
          </button>
        </form>
      ) : null}

      {preview !== null && status === null && !reconciliationNeeded ? (
        <form
          className={styles.preview}
          data-testid="portable-archive-preview"
          onSubmit={(event) => {
            event.preventDefault();
            void start();
          }}
        >
          <ArchiveFacts preview={preview} locale={locale} />
          <label htmlFor="portable-archive-passphrase">
            <span>{t('portableArchivePassphrase', locale)}</span>
          </label>
          <input
            id="portable-archive-passphrase"
            required
            minLength={12}
            type="password"
            autoComplete="new-password"
            aria-describedby="portable-archive-passphrase-hint"
            value={passphrase}
            onChange={(event) => setPassphrase(event.target.value)}
          />
          <span id="portable-archive-passphrase-hint" className={styles.hint}>
            {t('portableArchivePassphraseHint', locale)}
          </span>
          <button type="submit" className="primary">
            {t('portableArchiveConfirm', locale)}
          </button>
          <button type="button" onClick={() => void cancel()}>
            {t('portableArchiveCancel', locale)}
          </button>
        </form>
      ) : null}

      {preview !== null && reconciliationNeeded ? (
        <div className={styles.reconciliation} role="alert" data-testid="portable-archive-reconciliation">
          <p>{t('portableArchiveStatusUncertain', locale)}</p>
          <button type="button" onClick={() => void reconcileStatus(preview.operationId)} disabled={reconciling}>
            {reconciling ? t('portableArchiveCheckingStatus', locale) : t('portableArchiveCheckStatus', locale)}
          </button>
        </div>
      ) : null}

      {running && status !== null ? (
        <div className={styles.progress} role="status" aria-live="polite" data-testid="portable-archive-progress">
          <span id="portable-archive-progress-label">
            {t('portableArchiveWorking', locale)} · {activeStateText(status, locale)}
          </span>
          <progress aria-labelledby="portable-archive-progress-label" max={Math.max(1, status.totalItems)} value={status.completedItems} />
          {status.state === 'ENCRYPTING' ? (
            <button type="button" onClick={() => void cancel()}>
              {t('portableArchiveCancel', locale)}
            </button>
          ) : null}
        </div>
      ) : null}

      {terminal && status !== null ? (
        <div className={`${styles.result} ${terminalIsSuccess(status) ? styles.resultSuccess : styles.resultAttention}`} data-testid="portable-archive-result">
          <p role="status">{terminalMessage(status, locale)}</p>
          {status.archive === null ? null : (
            <p>
              <code>{status.archive.sha256}</code> · {t('portableArchiveBytes', locale).replace('{bytes}', String(status.archive.bytes))}
            </p>
          )}
          {preview?.operationId === status.operationId ? <ArchiveFacts preview={preview} locale={locale} receipt completedAtMs={status.completedAtMs} /> : null}
          {status.state !== 'CLEANUP_PENDING' && status.cleanupState === 'CLEANUP_PENDING' ? (
            <p className={styles.cleanupRepair}>{t('portableArchiveCleanupRepair', locale)}</p>
          ) : null}
          <button type="button" onClick={reset}>
            {t('portableArchiveAgain', locale)}
          </button>
        </div>
      ) : null}

      {failure === null ? null : <p role="alert">{commandErrorText(failure, locale)}</p>}
      <PortableRestoreForm locale={locale} />
    </section>
  );
}
