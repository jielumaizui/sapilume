import type { DirectoryBindingPreviewResponse, DirectoryBindingView, DirectoryEntryView } from '@sapilume/core/control-center/directory-bindings-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { useCallback, useLayoutEffect, useId, useRef, useState } from 'react';
import { commandErrorText } from '../../api/command-error';
import { directoryBindingsClient } from '../../api/directory-bindings-client';
import { ApiCommandError } from '../../api/transport';
import management from '../../components/management-card.module.css';
import primitives from '../../components/primitives.module.css';
import { StatusBadge } from '../../components/StatusBadge';
import { type VirtualItemFocusProps, type VirtualLoadToIndexResult, VirtualWindow } from '../../components/VirtualWindow';
import { purgeSessionCacheSpace } from '../../display-cache/read-model-cache';
import { translate as t } from '../../i18n';
import { useSession } from '../../session/SessionProvider';
import { observeDurableOperation } from '../durable-operation-observation';
import styles from './directory-sync.module.css';
import { SCAN_OBSERVATION_ENTRY_LIMIT, scanReceiptIsTerminal, shouldCloseRetireDialog, shouldReloadEntries } from './directory-sync-model';

const OUTCOME_LABEL = {
  UNCHANGED: 'directoryOutcomeUnchanged',
  NEW_COMMITTED: 'directoryOutcomeNew',
  CHANGED_COMMITTED: 'directoryOutcomeChanged',
  MOVED_COMMITTED: 'directoryOutcomeMoved',
  MISSING_OBSERVED: 'directoryOutcomeMissing',
  TERMINAL_UNSUPPORTED: 'directoryOutcomeUnsupported',
  BLOCKING_GAP: 'directoryOutcomeGap',
} as const;

export function DirectoryEntryRow({ entry, locale, focus }: { entry: DirectoryEntryView; locale: Locale; focus: VirtualItemFocusProps }) {
  const outcome = entry.lastOutcome === null ? t('directoryOutcomePending', locale) : t(OUTCOME_LABEL[entry.lastOutcome], locale);
  return (
    <div {...focus} className={styles.entryRow} title={entry.relativePath} aria-label={`${entry.relativePath} · ${outcome}`}>
      <span className={styles.entryPath}>{entry.relativePath}</span>
      <span className={styles.entryOutcome}>{outcome}</span>
    </div>
  );
}

function bindingTone(binding: DirectoryBindingView): 'healthy' | 'attention' | 'neutral' {
  if (binding.state === 'ACTIVE') {
    return binding.latestScan !== null && binding.latestScan.counts.gap > 0 ? 'attention' : 'healthy';
  }
  return binding.state === 'SUSPENDED' ? 'attention' : 'neutral';
}

function bindingStateLabel(binding: DirectoryBindingView, locale: Locale): string {
  return t(binding.state === 'ACTIVE' ? 'directoryStateActive' : binding.state === 'SUSPENDED' ? 'directoryStateSuspended' : 'directoryStateRetired', locale);
}

function scanSummary(binding: DirectoryBindingView, locale: Locale): string {
  const scan = binding.latestScan;
  if (scan === null) return t('directoryNeverScanned', locale);
  if (scan.state === 'PENDING' || scan.state === 'RUNNING') {
    return `${t('directoryScanRunning', locale)} #${scan.scanGeneration}`;
  }
  const counts = scan.counts;
  const parts = [
    `${t('directoryCountNew', locale)} ${counts.new}`,
    `${t('directoryCountChanged', locale)} ${counts.changed}`,
    `${t('directoryCountMoved', locale)} ${counts.moved}`,
    `${t('directoryCountMissing', locale)} ${counts.missing}`,
    `${t('directoryCountUnsupported', locale)} ${counts.unsupported}`,
    `${t('directoryCountGap', locale)} ${counts.gap}`,
  ].join(' · ');
  const state = t(
    scan.state === 'COMPLETED'
      ? 'directoryScanCompleted'
      : scan.state === 'COMPLETED_WITH_GAPS'
        ? 'directoryScanWithGaps'
        : scan.state === 'REVOKED'
          ? 'directoryScanRevoked'
          : 'directoryScanFailed',
    locale,
  );
  return `#${scan.scanGeneration} ${state} · ${parts}`;
}

/** Inline two-step retire confirmation: labelled alertdialog, Escape closes. */
export function RetireConfirmDialog({
  locale,
  titleId,
  drainSourceCount,
  busy,
  onConfirm,
  onCancel,
}: {
  locale: Locale;
  titleId: string;
  drainSourceCount: number;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div
      className={styles.previewCard}
      role="alertdialog"
      aria-modal="false"
      aria-labelledby={titleId}
      tabIndex={-1}
      ref={(element) => element?.focus()}
      onKeyDown={(event) => {
        if (shouldCloseRetireDialog(event.key)) onCancel();
      }}
    >
      <p id={titleId}>
        {t('directoryRetireConfirm', locale)} {drainSourceCount}
      </p>
      <button type="button" disabled={busy} onClick={onConfirm}>
        {t('directoryRetireConfirmButton', locale)}
      </button>
      <button type="button" onClick={onCancel}>
        {t('directoryRetireCancel', locale)}
      </button>
    </div>
  );
}

/**
 * Bound directory roots (P2-01C): the consent flow is path → bounded preview
 * → confirm; scanning and retiring are typed commands on the owner. Opening
 * this panel only reads; nothing here triggers a scan by itself.
 */
export function DirectorySyncPanel({ locale }: { locale: Locale }) {
  const { refresh, replaceDataUses, session } = useSession();
  const [bindings, setBindings] = useState<readonly DirectoryBindingView[] | null>(null);
  const [bindingsCursor, setBindingsCursor] = useState<string | null>(null);
  const [listError, setListError] = useState<unknown | null>(null);
  const [path, setPath] = useState('');
  const [preview, setPreview] = useState<DirectoryBindingPreviewResponse | null>(null);
  const [previewPath, setPreviewPath] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [commandError, setCommandError] = useState<unknown | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  // The scan observer settles long after render; it reads the live expansion
  // through this ref instead of a stale closure.
  const expandedIdRef = useRef<string | null>(null);
  const [entries, setEntries] = useState<readonly DirectoryEntryView[]>([]);
  const [entriesCursor, setEntriesCursor] = useState<string | null>(null);
  const [entriesTotal, setEntriesTotal] = useState(0);
  const [entriesError, setEntriesError] = useState<unknown | null>(null);
  const retireDialogTitleId = useId();
  const retireEpoch = useRef(0);
  const [retireTarget, setRetireTarget] = useState<{
    bindingId: string;
    drainSourceCount: number;
  } | null>(null);
  const scanObserver = useRef<AbortController | null>(null);
  const previewRequest = useRef<AbortController | null>(null);
  const bindingsRequest = useRef<AbortController | null>(null);
  const entriesRequest = useRef<AbortController | null>(null);
  const lifetime = useRef<object | null>(null);

  const loadBindings = useCallback(async () => {
    if (lifetime.current === null) return;
    bindingsRequest.current?.abort();
    const controller = new AbortController();
    bindingsRequest.current = controller;
    setBusy((current) => (current === 'bindings-more' ? null : current));
    try {
      const response = await directoryBindingsClient.directoryBindings({}, controller.signal);
      if (bindingsRequest.current !== controller || controller.signal.aborted) return;
      setBindings(response.bindings);
      setBindingsCursor(response.nextCursor);
      setListError(null);
    } catch (failure) {
      if (bindingsRequest.current === controller && !controller.signal.aborted) setListError(failure);
    } finally {
      if (bindingsRequest.current === controller) bindingsRequest.current = null;
    }
  }, []);

  const loadMoreBindings = async () => {
    if (bindingsCursor === null) return;
    const cursor = bindingsCursor;
    bindingsRequest.current?.abort();
    const controller = new AbortController();
    bindingsRequest.current = controller;
    setBusy('bindings-more');
    try {
      const response = await directoryBindingsClient.directoryBindings({ cursor }, controller.signal);
      if (bindingsRequest.current !== controller || controller.signal.aborted) return;
      setBindings((current) => [...(current ?? []), ...response.bindings]);
      setBindingsCursor(response.nextCursor);
      setListError(null);
    } catch (failure) {
      if (bindingsRequest.current === controller && !controller.signal.aborted) setListError(failure);
    } finally {
      if (bindingsRequest.current === controller) {
        bindingsRequest.current = null;
        setBusy((current) => (current === 'bindings-more' ? null : current));
      }
    }
  };

  useLayoutEffect(() => {
    lifetime.current = {};
    void loadBindings();
    return () => {
      lifetime.current = null;
      retireEpoch.current += 1;
      scanObserver.current?.abort();
      scanObserver.current = null;
      previewRequest.current?.abort();
      previewRequest.current = null;
      bindingsRequest.current?.abort();
      bindingsRequest.current = null;
      entriesRequest.current?.abort();
      entriesRequest.current = null;
    };
  }, [loadBindings]);

  const invalidateSources = async (owner: object) => {
    if (lifetime.current !== owner) return;
    if (session !== null) await purgeSessionCacheSpace(session, 'sources').catch(() => undefined);
    if (lifetime.current !== owner) return;
    await refresh().catch(() => undefined);
  };

  const runPreview = async () => {
    const rootPath = path.trim();
    if (rootPath.length === 0) return;
    previewRequest.current?.abort();
    const controller = new AbortController();
    previewRequest.current = controller;
    setBusy('preview');
    setCommandError(null);
    setPreview(null);
    try {
      const result = await directoryBindingsClient.previewDirectoryBinding(rootPath, controller.signal);
      if (previewRequest.current !== controller || controller.signal.aborted) return;
      setPreview(result);
      setPreviewPath(rootPath);
    } catch (failure) {
      if (previewRequest.current === controller && !controller.signal.aborted) setCommandError(() => failure);
    } finally {
      if (previewRequest.current === controller) {
        previewRequest.current = null;
        setBusy((current) => (current === 'preview' ? null : current));
      }
    }
  };

  const runBind = async () => {
    const owner = lifetime.current;
    if (owner === null) return;
    setBusy('bind');
    setCommandError(null);
    try {
      const result = await directoryBindingsClient.bindDirectory({ rootPath: previewPath });
      if (lifetime.current !== owner) return;
      replaceDataUses(result.dataUses);
      setPreview(null);
      setPath('');
      setNotice(t('directoryBindNotice', locale));
      await loadBindings();
      await invalidateSources(owner);
      if (lifetime.current !== owner) return;
      observeScan(result.binding.bindingId, result.scan.operationId);
    } catch (failure) {
      if (lifetime.current === owner) setCommandError(() => failure);
    } finally {
      if (lifetime.current === owner) setBusy(null);
    }
  };

  const observeScan = (bindingId: string, operationId: string) => {
    const owner = lifetime.current;
    if (owner === null) return;
    scanObserver.current?.abort();
    const controller = new AbortController();
    scanObserver.current = controller;
    void observeDurableOperation({
      signal: controller.signal,
      readReceipt: async (signal) => {
        const detail = await directoryBindingsClient.directoryBinding(bindingId, { limit: SCAN_OBSERVATION_ENTRY_LIMIT }, signal);
        return {
          outcome: scanReceiptIsTerminal(detail.binding.latestScan, operationId) ? 'FINAL' : 'PROCESSING',
        };
      },
      onTransientError: () => undefined,
    })
      .then(async (observation) => {
        if (observation.kind !== 'FINAL' || scanObserver.current !== controller || controller.signal.aborted) return;
        await loadBindings();
        if (scanObserver.current !== controller || controller.signal.aborted) return;
        await invalidateSources(owner);
        if (scanObserver.current !== controller || controller.signal.aborted) return;
        if (shouldReloadEntries(expandedIdRef.current, bindingId)) {
          await loadEntries(bindingId, null);
        }
      })
      .catch(() => undefined);
  };

  const runScan = async (bindingId: string) => {
    const owner = lifetime.current;
    if (owner === null) return;
    setBusy(`scan:${bindingId}`);
    setCommandError(null);
    try {
      const result = await directoryBindingsClient.requestDirectoryScan(bindingId);
      if (lifetime.current !== owner) return;
      setNotice(t('directoryScanRequested', locale));
      await loadBindings();
      if (lifetime.current !== owner) return;
      observeScan(bindingId, result.scan.operationId);
    } catch (failure) {
      if (lifetime.current === owner) setCommandError(() => failure);
    } finally {
      if (lifetime.current === owner) setBusy(null);
    }
  };

  const runRetirePreview = async (bindingId: string) => {
    const owner = lifetime.current;
    if (owner === null) return;
    const epoch = ++retireEpoch.current;
    setBusy(`retire:${bindingId}`);
    setCommandError(null);
    try {
      const result = await directoryBindingsClient.retireDirectoryBinding(bindingId, false);
      if (retireEpoch.current === epoch) setRetireTarget({ bindingId, drainSourceCount: result.drainSourceCount });
    } catch (failure) {
      if (retireEpoch.current === epoch) setCommandError(() => failure);
    } finally {
      if (lifetime.current === owner) setBusy(null);
    }
  };

  const runRetireConfirm = async () => {
    const owner = lifetime.current;
    if (retireTarget === null || owner === null) return;
    const target = retireTarget;
    const epoch = retireEpoch.current;
    setBusy(`retire:${target.bindingId}`);
    setCommandError(null);
    try {
      const result = await directoryBindingsClient.retireDirectoryBinding(target.bindingId, true, target.drainSourceCount);
      if (lifetime.current !== owner) return;
      if (!result.executed) throw new Error('DIRECTORY_RETIRE_NOT_EXECUTED');
      if (retireEpoch.current === epoch) setRetireTarget(null);
      setNotice(t('directoryRetiredNotice', locale));
      await loadBindings();
      await invalidateSources(owner);
    } catch (failure) {
      if (lifetime.current !== owner) return;
      // The drain denominator moved since the preview: refresh it and keep
      // the confirmation open for an honest re-decision.
      if (failure instanceof ApiCommandError && failure.status === 409) {
        if (retireEpoch.current !== epoch) return;
        try {
          const fresh = await directoryBindingsClient.retireDirectoryBinding(target.bindingId, false);
          if (retireEpoch.current === epoch) {
            setRetireTarget({ bindingId: target.bindingId, drainSourceCount: fresh.drainSourceCount });
          }
        } catch (refreshFailure) {
          if (retireEpoch.current === epoch) setCommandError(() => refreshFailure);
        }
      } else {
        if (retireEpoch.current === epoch) setCommandError(() => failure);
      }
    } finally {
      if (lifetime.current === owner) setBusy(null);
    }
  };

  const loadEntries = async (bindingId: string, cursor: string | null) => {
    if (lifetime.current === null) return;
    entriesRequest.current?.abort();
    const controller = new AbortController();
    entriesRequest.current = controller;
    try {
      const detail = await directoryBindingsClient.directoryBinding(bindingId, cursor === null ? {} : { cursor }, controller.signal);
      if (entriesRequest.current !== controller || expandedIdRef.current !== bindingId || controller.signal.aborted) return;
      setEntries((current) => (cursor === null || detail.cursorState === 'STALE_RESTARTED' ? detail.entries : [...current, ...detail.entries]));
      setEntriesCursor(detail.nextCursor);
      setEntriesTotal(detail.totalEntries);
      setEntriesError(null);
    } catch (failure) {
      if (entriesRequest.current === controller && expandedIdRef.current === bindingId && !controller.signal.aborted) setEntriesError(failure);
    } finally {
      if (entriesRequest.current === controller) entriesRequest.current = null;
    }
  };

  const toggleEntries = async (bindingId: string) => {
    if (expandedIdRef.current === bindingId) {
      entriesRequest.current?.abort();
      entriesRequest.current = null;
      expandedIdRef.current = null;
      setExpandedId(null);
      setEntries([]);
      setEntriesCursor(null);
      setEntriesTotal(0);
      return;
    }
    expandedIdRef.current = bindingId;
    setExpandedId(bindingId);
    setEntries([]);
    setEntriesCursor(null);
    setEntriesTotal(0);
    await loadEntries(bindingId, null);
  };

  const loadEntriesToIndex = async (targetIndex: number): Promise<VirtualLoadToIndexResult> => {
    if (expandedId === null) return { outcome: 'CANCELLED' };
    const bindingId = expandedId;
    let cursor = entriesCursor;
    let current = entries;
    const seen = new Set<string>();
    entriesRequest.current?.abort();
    const controller = new AbortController();
    entriesRequest.current = controller;
    try {
      while (targetIndex >= current.length && cursor !== null) {
        if (seen.has(cursor)) throw new Error('DIRECTORY_ENTRY_CURSOR_LOOP');
        seen.add(cursor);
        const detail = await directoryBindingsClient.directoryBinding(bindingId, { cursor }, controller.signal);
        if (entriesRequest.current !== controller || expandedIdRef.current !== bindingId || controller.signal.aborted) {
          return { outcome: 'CANCELLED' };
        }
        if (detail.cursorState === 'STALE_RESTARTED') {
          setEntries(detail.entries);
          setEntriesCursor(detail.nextCursor);
          setEntriesTotal(detail.totalEntries);
          setEntriesError(null);
          return { outcome: 'CANCELLED' };
        }
        current = [...current, ...detail.entries];
        cursor = detail.nextCursor;
      }
      setEntries(current);
      setEntriesCursor(cursor);
      if (current.length > 0) setEntriesTotal((total) => Math.max(total, current.length));
      return targetIndex < current.length ? { outcome: 'REACHED' } : { outcome: 'END', lastIndex: current.length === 0 ? null : current.length - 1 };
    } catch (failure) {
      if (controller.signal.aborted) return { outcome: 'CANCELLED' };
      if (expandedIdRef.current === bindingId) setEntriesError(failure);
      throw failure;
    } finally {
      if (entriesRequest.current === controller) entriesRequest.current = null;
    }
  };

  return (
    <section className={management.card} aria-labelledby="directory-sync-heading">
      <div className={styles.sectionHeading}>
        <div>
          <p className={primitives.eyebrow}>P2</p>
          <h2 id="directory-sync-heading">{t('directorySyncTitle', locale)}</h2>
          <p>{t('directorySyncDescription', locale)}</p>
        </div>
      </div>
      {listError !== null ? <p role="alert">{commandErrorText(listError, locale)}</p> : null}
      {commandError !== null ? <p role="alert">{commandErrorText(commandError, locale)}</p> : null}
      {notice !== null ? <p role="status">{notice}</p> : null}

      <div className={styles.bindForm}>
        <label>
          <span>{t('directoryPathLabel', locale)}</span>
          <input
            aria-label={t('directoryPathLabel', locale)}
            value={path}
            onChange={(event) => {
              previewRequest.current?.abort();
              previewRequest.current = null;
              setBusy((current) => (current === 'preview' ? null : current));
              setPath(event.target.value);
              setPreview(null);
            }}
            placeholder="/Users/…/notes"
          />
        </label>
        <button type="button" disabled={busy !== null || path.trim().length === 0} onClick={() => void runPreview()}>
          {busy === 'preview' ? t('directoryPreviewing', locale) : t('directoryPreview', locale)}
        </button>
      </div>

      {preview !== null ? (
        <div className={styles.previewCard} data-testid="directory-preview">
          <p>
            {t('directoryPreviewSummary', locale)}: {preview.totalFiles} · {t('directoryCountNew', locale)} ≤ {preview.supportedFiles} ·{' '}
            {t('directoryCountUnsupported', locale)} {preview.unsupportedFiles + preview.oversizeFiles}
            {preview.truncated ? ` · ${t('directoryPreviewTruncated', locale)}` : ''}
          </p>
          {preview.unreadableDirectories > 0 ? (
            <p role="alert">
              {t('directoryPreviewUnreadable', locale)} {preview.unreadableDirectories}
            </p>
          ) : null}
          {preview.existingBindingId !== null ? <p role="status">{t('directoryPreviewExisting', locale)}</p> : null}
          <button type="button" disabled={busy !== null} onClick={() => void runBind()}>
            {busy === 'bind' ? t('directoryBinding', locale) : t('directoryConfirmBind', locale)}
          </button>
        </div>
      ) : null}

      {bindings === null ? null : bindings.length === 0 ? (
        <p className={styles.muted}>{t('directoryEmpty', locale)}</p>
      ) : (
        <>
          <ul className={styles.bindingList}>
            {bindings.map((binding) => (
              <li key={binding.bindingId} data-testid="directory-binding-row">
                <div className={styles.bindingHead}>
                  <strong>{binding.rootPath}</strong>
                  <StatusBadge tone={bindingTone(binding)}>{bindingStateLabel(binding, locale)}</StatusBadge>
                </div>
                <p className={styles.muted} data-testid="directory-scan-summary">
                  {scanSummary(binding, locale)}
                </p>
                <div className={styles.bindingActions}>
                  <button type="button" disabled={busy !== null || binding.state !== 'ACTIVE'} onClick={() => void runScan(binding.bindingId)}>
                    {busy === `scan:${binding.bindingId}` ? t('directoryScanRequesting', locale) : t('directoryScanNow', locale)}
                  </button>
                  <button type="button" disabled={busy !== null} onClick={() => void toggleEntries(binding.bindingId)}>
                    {expandedId === binding.bindingId ? t('directoryHideEntries', locale) : t('directoryShowEntries', locale)}
                  </button>
                  {binding.state !== 'RETIRED' ? (
                    <button type="button" disabled={busy !== null} onClick={() => void runRetirePreview(binding.bindingId)}>
                      {t('directoryRetire', locale)}
                    </button>
                  ) : null}
                </div>
                {retireTarget?.bindingId === binding.bindingId ? (
                  <RetireConfirmDialog
                    locale={locale}
                    titleId={retireDialogTitleId}
                    drainSourceCount={retireTarget.drainSourceCount}
                    busy={busy !== null}
                    onConfirm={() => void runRetireConfirm()}
                    onCancel={() => {
                      retireEpoch.current += 1;
                      setRetireTarget(null);
                    }}
                  />
                ) : null}
                {expandedId === binding.bindingId ? (
                  <div className={styles.entries}>
                    {entriesError !== null ? <p role="alert">{commandErrorText(entriesError, locale)}</p> : null}
                    {entries.length === 0 && entriesCursor === null ? (
                      <p className={styles.muted}>{t('directoryEntriesEmpty', locale)}</p>
                    ) : (
                      <VirtualWindow
                        items={entries}
                        rowHeight={44}
                        viewportHeight={320}
                        ariaLabel={t('directoryEntriesLabel', locale)}
                        totalCount={entriesTotal}
                        loadToIndex={loadEntriesToIndex}
                        itemKey={(entry) => entry.relativePath}
                        renderRow={(entry, _index, focus) => <DirectoryEntryRow entry={entry} locale={locale} focus={focus} />}
                      />
                    )}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
          {bindingsCursor === null ? null : (
            <button type="button" disabled={busy !== null} onClick={() => void loadMoreBindings()}>
              {busy === 'bindings-more' ? t('directoryBindingsLoadingMore', locale) : t('directoryBindingsLoadMore', locale)}
            </button>
          )}
        </>
      )}
    </section>
  );
}
