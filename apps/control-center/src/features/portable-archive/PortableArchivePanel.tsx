import type { PortableArchivePreview, PortableArchiveStatus } from '@sapilume/core/control-center/portable-archive-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { useLayoutEffect, useRef, useState } from 'react';
import { commandErrorText, commandWasDefinitelyRejected } from '../../api/command-error';
import { portableArchiveClient } from '../../api/portable-archive-client';
import { ApiCommandError } from '../../api/transport';
import management from '../../components/management-card.module.css';
import primitives from '../../components/primitives.module.css';
import { translate as t } from '../../i18n';
import { useDurableOperationObservation } from '../durable-operation-observation';
import { PortableRestoreForm } from './PortableRestoreForm';
import styles from './portable-archive.module.css';

type ArchiveSelection = { readonly kind: 'CURRENT' | 'DRAFT' } | { readonly kind: 'OPERATION'; readonly operationId: string };
type ArchiveCommand = 'PREVIEW' | 'START' | 'CANCEL';

type WaitingState = 'REQUESTED' | 'PREPARING_CUT' | 'CUT_READY';
type ActiveState = 'ENCRYPTING' | 'VERIFYING' | 'PUBLISH_INTENT' | 'PUBLISHING';
type ArchivePresentation =
  | { readonly kind: 'PREVIEW' }
  | { readonly kind: 'WAITING'; readonly state: WaitingState }
  | { readonly kind: 'ACTIVE'; readonly state: ActiveState }
  | { readonly kind: 'TERMINAL' };

function archivePresentation(status: PortableArchiveStatus | null, startUnknown: boolean): ArchivePresentation {
  if (status === null) return { kind: 'PREVIEW' };
  switch (status.state) {
    case 'REQUESTED':
    case 'PREPARING_CUT':
      return { kind: 'WAITING', state: status.state };
    case 'CUT_READY':
      return startUnknown ? { kind: 'WAITING', state: status.state } : { kind: 'PREVIEW' };
    case 'ENCRYPTING':
    case 'VERIFYING':
    case 'PUBLISH_INTENT':
    case 'PUBLISHING':
      return { kind: 'ACTIVE', state: status.state };
    case 'COMPLETED':
    case 'CANCELLED':
    case 'FAILED':
    case 'EXPIRED':
    case 'CLEANUP_PENDING':
      return { kind: 'TERMINAL' };
    default: {
      const exhaustive: never = status.state;
      return exhaustive;
    }
  }
}

function observationStateText(state: WaitingState | ActiveState, locale: Locale): string {
  switch (state) {
    case 'REQUESTED':
      return t('portableArchiveStateRequested', locale);
    case 'PREPARING_CUT':
      return t('portableArchiveStatePreparingCut', locale);
    case 'CUT_READY':
      return t('portableArchiveStateCutReady', locale);
    case 'ENCRYPTING':
      return t('portableArchiveStateEncrypting', locale);
    case 'VERIFYING':
      return t('portableArchiveStateVerifying', locale);
    case 'PUBLISH_INTENT':
    case 'PUBLISHING':
      return t('portableArchiveStatePublishing', locale);
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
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

function RecoveredArchiveFacts({ status, locale }: { readonly status: PortableArchiveStatus; readonly locale: Locale }) {
  const expiry = timestampView(status.expiresAtMs);
  const completion = status.completedAtMs === null ? null : timestampView(status.completedAtMs);
  return (
    <div data-testid="portable-archive-recovered-facts">
      <p>{t('portableArchiveRecovered', locale)}</p>
      <p>
        <code>{status.operationId}</code>
      </p>
      <p>
        {t('portableArchiveItems', locale).replace('{count}', String(status.totalItems))} ·{' '}
        {t('portableArchiveBytes', locale).replace('{bytes}', String(status.totalBytes))}
      </p>
      {status.cutDigest === null ? null : (
        <p>
          {t('portableArchiveCut', locale)}: <code>{status.cutDigest}</code>
        </p>
      )}
      {status.state === 'CUT_READY' ? (
        <p>
          {t('portableArchiveExpiresAt', locale)}: {expiry.dateTime === null ? expiry.text : <time dateTime={expiry.dateTime}>{expiry.text}</time>}
        </p>
      ) : null}
      {completion === null ? null : (
        <p>
          {t('portableArchiveCompletedAt', locale)}:{' '}
          {completion.dateTime === null ? completion.text : <time dateTime={completion.dateTime}>{completion.text}</time>}
        </p>
      )}
    </div>
  );
}

/** Data & Privacy consumer for one durable SAPPA01 operation. */
export function PortableArchivePanel({ locale }: { locale: Locale }) {
  const [destinationPath, setDestinationPath] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [preview, setPreview] = useState<PortableArchivePreview | null>(null);
  const [status, setStatus] = useState<PortableArchiveStatus | null>(null);
  const [selection, setSelection] = useState<ArchiveSelection>({ kind: 'CURRENT' });
  const [pending, setPending] = useState<ArchiveCommand | null>(null);
  const pendingCommand = useRef(false);
  const [uncertainCommand, setUncertainCommand] = useState<ArchiveCommand | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const [observationError, setObservationError] = useState<unknown>(null);
  const presentation = archivePresentation(status, uncertainCommand === 'START');
  const operationId = selection.kind === 'OPERATION' ? selection.operationId : null;
  const readOperationId = uncertainCommand === 'PREVIEW' ? null : operationId;
  const lifetime = useRef<AbortController | null>(null);
  const commandEpoch = useRef(0);
  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => {
      controller.abort();
      lifetime.current = null;
      commandEpoch.current += 1;
    };
  }, []);

  const { observation, resume, stop } = useDurableOperationObservation({
    identity: selection.kind === 'DRAFT' ? null : `portable-archive:${readOperationId ?? 'current'}`,
    backoffOnProcessing: false,
    readReceipt: async (signal) => {
      const next = (readOperationId === null ? await portableArchiveClient.current(signal) : await portableArchiveClient.status(readOperationId, signal))
        .status;
      const view = archivePresentation(next, false);
      return { status: next, outcome: view.kind === 'ACTIVE' || view.kind === 'WAITING' ? ('PROCESSING' as const) : ('FINAL' as const) };
    },
    onReceipt: ({ status: next }) => {
      setStatus(next);
      if (next?.state !== 'CUT_READY' || next?.operationId !== operationId) setPassphrase('');
      setObservationError(null);
      if (next !== null && readOperationId === null && next.operationId !== operationId) setSelection({ kind: 'OPERATION', operationId: next.operationId });
      if (next !== null && next.state !== 'CUT_READY' && uncertainCommand !== null && uncertainCommand !== 'PREVIEW') {
        setUncertainCommand(null);
        setFailure(null);
      }
    },
    rejectWhen: (error) => error instanceof ApiCommandError && [401, 403, 404].includes(error.status),
    onTransientError: setObservationError,
    onRejected: (error) => {
      setStatus(null);
      setPreview(null);
      setPassphrase('');
      setObservationError(error);
    },
  });

  const beginCommand = (action: ArchiveCommand) => {
    const signal = lifetime.current?.signal;
    if (signal === undefined || signal.aborted || pendingCommand.current) return null;
    pendingCommand.current = true;
    const epoch = ++commandEpoch.current;
    stop();
    setPending(action);
    setFailure(null);
    setObservationError(null);
    return () => !signal.aborted && epoch === commandEpoch.current;
  };
  const finishCommand = () => {
    pendingCommand.current = false;
    setPending(null);
    resume();
  };
  const reset = (): void => {
    if (pendingCommand.current) return;
    commandEpoch.current += 1;
    stop();
    setSelection({ kind: 'DRAFT' });
    setDestinationPath('');
    setPassphrase('');
    setPreview(null);
    setStatus(null);
    setFailure(null);
    setObservationError(null);
    setUncertainCommand(null);
  };

  const createPreview = async (): Promise<void> => {
    const current = beginCommand('PREVIEW');
    if (current === null) return;
    setSelection({ kind: 'DRAFT' });
    setPreview(null);
    setStatus(null);
    setUncertainCommand(null);
    try {
      const next = (await portableArchiveClient.preview()).preview;
      if (!current()) return;
      setPreview(next);
      setSelection({ kind: 'OPERATION', operationId: next.operationId });
    } catch (error) {
      if (!current()) return;
      setFailure(error);
      if (!commandWasDefinitelyRejected(error)) {
        setUncertainCommand('PREVIEW');
        setSelection({ kind: 'CURRENT' });
      }
    } finally {
      if (current()) finishCommand();
    }
  };

  const start = async (): Promise<void> => {
    if (operationId === null || presentation.kind !== 'PREVIEW' || uncertainCommand === 'START') return;
    const current = beginCommand('START');
    if (current === null) return;
    const submittedPassphrase = passphrase;
    setPassphrase('');
    try {
      const response = await portableArchiveClient.start({ operationId, passphrase: submittedPassphrase, destinationPath });
      if (!current()) return;
      setStatus(response.status);
      setUncertainCommand(null);
    } catch (error) {
      if (!current()) return;
      setFailure(error);
      if (!commandWasDefinitelyRejected(error)) setUncertainCommand('START');
    } finally {
      if (current()) finishCommand();
    }
  };

  const cancel = async (): Promise<void> => {
    if (operationId === null) return;
    const current = beginCommand('CANCEL');
    if (current === null) return;
    setPassphrase('');
    try {
      const response = await portableArchiveClient.cancel(operationId);
      if (!current()) return;
      setStatus(response.status);
      setUncertainCommand(null);
    } catch (error) {
      if (!current()) return;
      // A completed/publishing operation can outlive the displayed cancellable state.
      // The ensuing owner read reports that state, or its own explicit read error.
      setFailure(error instanceof ApiCommandError && error.code === 'PORTABLE_ARCHIVE_NOT_CANCELLABLE' ? null : error);
      if (!commandWasDefinitelyRejected(error)) setUncertainCommand('CANCEL');
    } finally {
      if (current()) finishCommand();
    }
  };

  return (
    <section className={management.card} aria-labelledby="portable-archive-heading" data-testid="portable-archive-panel">
      <div>
        <p className={primitives.eyebrow}>P2</p>
        <h2 id="portable-archive-heading">{t('portableArchiveTitle', locale)}</h2>
        <p className={styles.summary}>{t('portableArchiveDescription', locale)}</p>
      </div>

      {preview === null && status === null && operationId === null && uncertainCommand === null ? (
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
          <button type="submit" className="primary" disabled={pending !== null}>
            {t('portableArchivePreview', locale)}
          </button>
        </form>
      ) : null}

      {(preview !== null || status?.state === 'CUT_READY') && presentation.kind === 'PREVIEW' && uncertainCommand !== 'START' ? (
        <form
          className={styles.preview}
          data-testid="portable-archive-preview"
          onSubmit={(event) => {
            event.preventDefault();
            void start();
          }}
        >
          {preview !== null ? (
            <ArchiveFacts preview={preview} locale={locale} />
          ) : status === null ? null : (
            <RecoveredArchiveFacts status={status} locale={locale} />
          )}
          {preview === null ? (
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
          ) : null}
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
          <button type="submit" className="primary" disabled={pending !== null}>
            {t('portableArchiveConfirm', locale)}
          </button>
          <button type="button" onClick={() => void cancel()} disabled={pending !== null}>
            {t('portableArchiveCancel', locale)}
          </button>
        </form>
      ) : null}

      {uncertainCommand !== null && (uncertainCommand === 'PREVIEW' || status === null || status.state === 'CUT_READY') ? (
        <div className={styles.reconciliation} role="alert" data-testid="portable-archive-reconciliation">
          <p>{t('portableArchiveStatusUncertain', locale)}</p>
        </div>
      ) : null}

      {preview === null && status !== null && (presentation.kind === 'WAITING' || presentation.kind === 'ACTIVE') ? (
        <RecoveredArchiveFacts status={status} locale={locale} />
      ) : null}

      {presentation.kind === 'WAITING' ? (
        <div className={styles.progress} role="status" aria-live="polite" data-testid="portable-archive-waiting">
          <span>
            {t('portableArchiveWorking', locale)} · {observationStateText(presentation.state, locale)}
          </span>
          <button type="button" onClick={resume} disabled={pending !== null}>
            {t('portableArchiveCheckStatus', locale)}
          </button>
          <button type="button" onClick={() => void cancel()} disabled={pending !== null}>
            {t('portableArchiveCancel', locale)}
          </button>
        </div>
      ) : null}

      {presentation.kind === 'ACTIVE' && status !== null ? (
        <div className={styles.progress} role="status" aria-live="polite" data-testid="portable-archive-progress">
          <span id="portable-archive-progress-label">
            {t('portableArchiveWorking', locale)} · {observationStateText(presentation.state, locale)}
          </span>
          <progress aria-labelledby="portable-archive-progress-label" max={Math.max(1, status.totalItems)} value={status.completedItems} />
          {status.state === 'ENCRYPTING' ? (
            <button type="button" onClick={() => void cancel()} disabled={pending !== null}>
              {t('portableArchiveCancel', locale)}
            </button>
          ) : null}
        </div>
      ) : null}

      {presentation.kind === 'TERMINAL' && status !== null ? (
        <div className={`${styles.result} ${terminalIsSuccess(status) ? styles.resultSuccess : styles.resultAttention}`} data-testid="portable-archive-result">
          <p role="status">{terminalMessage(status, locale)}</p>
          {status.archive === null ? null : (
            <p>
              <code>{status.archive.sha256}</code> · {t('portableArchiveBytes', locale).replace('{bytes}', String(status.archive.bytes))}
            </p>
          )}
          {preview?.operationId === status.operationId ? (
            <ArchiveFacts preview={preview} locale={locale} receipt completedAtMs={status.completedAtMs} />
          ) : (
            <RecoveredArchiveFacts status={status} locale={locale} />
          )}
          {status.state !== 'CLEANUP_PENDING' && status.cleanupState === 'CLEANUP_PENDING' ? (
            <p className={styles.cleanupRepair}>{t('portableArchiveCleanupRepair', locale)}</p>
          ) : null}
          <button type="button" onClick={reset} disabled={pending !== null}>
            {t('portableArchiveAgain', locale)}
          </button>
        </div>
      ) : null}

      {observation.kind === 'PAUSED' ? <p role="status">{t('portableArchiveObservationPaused', locale)}</p> : null}
      {presentation.kind !== 'WAITING' && (operationId !== null || uncertainCommand !== null || observationError !== null || observation.kind === 'PAUSED') ? (
        <button type="button" onClick={resume} disabled={pending !== null}>
          {t('portableArchiveCheckStatus', locale)}
        </button>
      ) : null}
      {observationError === null ? null : <p role="alert">{commandErrorText(observationError, locale)}</p>}
      {failure === null ? null : <p role="alert">{commandErrorText(failure, locale)}</p>}
      <PortableRestoreForm locale={locale} />
    </section>
  );
}
