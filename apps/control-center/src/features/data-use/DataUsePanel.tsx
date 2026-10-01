import { capabilityText } from '../../i18n/capability';
import { hasAgentProvider, type ProviderAgentListEntry } from '@sapilume/core/agent-connection-contract';
import type { DataUseOverview } from '@sapilume/core/control-center/data-lifecycle-contract';
import type { ControlCenterSession } from '@sapilume/core/control-center/system-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { useEffect, useRef, useState } from 'react';
import { agentRuntimeClient } from '../../api/agent-runtime-client';
import { commandErrorText } from '../../api/command-error';
import { dataLifecycleClient } from '../../api/data-lifecycle-client';
import { directoryBindingsClient } from '../../api/directory-bindings-client';
import management from '../../components/management-card.module.css';
import primitives from '../../components/primitives.module.css';
import { StatusBadge } from '../../components/StatusBadge';
import { purgeSessionCacheSpace } from '../../display-cache/read-model-cache';
import { translate as t } from '../../i18n';
import { evolutionText } from '../../i18n/evolution';
import { useSession } from '../../session/SessionProvider';
import { bindingRootPathById, formatScopeBinding } from '../directory-sync/directory-sync-model';
import styles from './data-use.module.css';

const DATA_USE_PRESENTATION = {
  NEW_CONVERSATION_CAPTURE: {
    label: 'dataUseCapture',
    description: 'dataUseCaptureDescription',
  },
  CONVERSATION_HISTORY_READ: {
    label: 'dataUseHistoryRead',
    description: 'dataUseHistoryReadDescription',
  },
  CONTEXT_DELIVERY: {
    label: 'dataUseContext',
    description: 'dataUseContextDescription',
  },
  NEW_FILE_IMPORT: {
    label: 'dataUseManualFile',
    description: 'dataUseManualFileDescription',
  },
  MODEL_PROCESSING: {
    label: 'dataUseModelProcessing',
    description: 'dataUseModelProcessingDescription',
  },
  DIRECTORY_SYNC: {
    label: 'dataUseDirectorySync',
    description: 'dataUseDirectorySyncDescription',
  },
  USER_COMMAND_CAPTURE: {
    label: 'dataUseUserCommandCapture',
    description: 'dataUseUserCommandCaptureDescription',
  },
  EXTERNAL_SEARCH_QUERY: {
    label: 'dataUseExternalSearchQuery',
    description: 'dataUseExternalSearchQueryDescription',
  },
  EXTERNAL_PUBLIC_FETCH: {
    label: 'dataUseExternalPublicFetch',
    description: 'dataUseExternalPublicFetchDescription',
  },
} as const;

const BOUNDARIES = [
  ['boundaryAgentTitle', 'boundaryAgentBody'],
  ['boundaryDataTitle', 'boundaryDataBody'],
  ['boundaryRunTitle', 'boundaryRunBody'],
  ['boundaryDeleteTitle', 'boundaryDeleteBody'],
] as const;

type GrantView = DataUseOverview['grants'][number];
type ScopeDimension<V> = { mode: 'ANY' } | { mode: 'EXACT'; value: V };

const SCOPE_DIMENSIONS = [
  'agent',
  'source',
  'operation',
  'processingLocation',
  'provider',
  'profileGeneration',
  'binding',
  'modelRole',
  'modelPurpose',
  'destinationFingerprint',
] as const;

function userWideGrant(overview: DataUseOverview) {
  return overview.grants.find((grant) => SCOPE_DIMENSIONS.every((dimension) => grant.scope[dimension].mode === 'ANY'));
}

function isActive(overview: DataUseOverview): boolean {
  return overview.grants.some((grant) => grant.state === 'granted' && (overview.useKind !== 'CONTEXT_DELIVERY' || grant.scope.agent.mode === 'EXACT'));
}

function grantScope(
  overview: DataUseOverview,
  grant: GrantView,
  locale: Locale,
  agents: readonly ProviderAgentListEntry[],
  bindingRootPaths: ReadonlyMap<string, string>,
): string {
  if (SCOPE_DIMENSIONS.every((dimension) => grant.scope[dimension].mode === 'ANY')) {
    return `${t('dataUseGrantAllScope', locale)} · ${overview.useKind}`;
  }
  const dimensionText = <V,>(labelKey: Parameters<typeof t>[0], dimension: ScopeDimension<V>, format: (value: V) => string = String): string =>
    `${t(labelKey, locale)} ${dimension.mode === 'EXACT' ? format(dimension.value) : t('dataUseScopeAny', locale)}`;
  const agent = grant.scope.agent;
  return [
    dimensionText(
      'dataUseGrantAgent',
      agent,
      (agentRegistrationId) => agents.find((candidate) => candidate.provider.agentRegistrationId === agentRegistrationId)?.displayName ?? agentRegistrationId,
    ),
    dimensionText('dataUseGrantSource', grant.scope.source),
    dimensionText('dataUseGrantOperation', grant.scope.operation),
    dimensionText('dataUseGrantLocation', grant.scope.processingLocation),
    dimensionText('dataUseGrantProvider', grant.scope.provider),
    dimensionText('dataUseGrantProfile', grant.scope.profileGeneration),
    `${t('dataUseGrantBinding', locale)} ${formatScopeBinding(grant.scope.binding, bindingRootPaths, t('dataUseScopeAny', locale))}`,
    dimensionText('dataUseGrantModelRole', grant.scope.modelRole),
    dimensionText('dataUseGrantModelPurpose', grant.scope.modelPurpose),
    dimensionText('dataUseGrantDestination', grant.scope.destinationFingerprint),
  ].join(' · ');
}

function formattedGrantUpdate(updatedAtMs: number, locale: Locale): string {
  return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(updatedAtMs));
}

export function DataUseGrantHistory({
  dataUses,
  locale,
  agents,
  bindingRootPaths,
}: {
  readonly dataUses: ControlCenterSession['dataUses'];
  readonly locale: Locale;
  readonly agents: readonly ProviderAgentListEntry[];
  readonly bindingRootPaths: ReadonlyMap<string, string>;
}) {
  const [historyPage, setHistoryPage] = useState<readonly GrantView[] | null>(null);
  const [historyNextCursor, setHistoryNextCursor] = useState<string | null>(null);
  const [historyCursors, setHistoryCursors] = useState<readonly (string | undefined)[]>([undefined]);
  const [historyPageIndex, setHistoryPageIndex] = useState(0);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<unknown | null>(null);
  const historyRequest = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      historyRequest.current?.abort();
    },
    [],
  );

  const loadHistoryPage = async (pageIndex: number, cursor: string | undefined) => {
    historyRequest.current?.abort();
    const controller = new AbortController();
    historyRequest.current = controller;
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const page = await dataLifecycleClient.dataUseGrantHistory(cursor, controller.signal);
      if (controller.signal.aborted) return;
      setHistoryPage(page.grants);
      setHistoryNextCursor(page.nextCursor);
      setHistoryPageIndex(pageIndex);
    } catch (failure) {
      if (!controller.signal.aborted) setHistoryError(failure);
    } finally {
      if (historyRequest.current === controller) {
        historyRequest.current = null;
        if (!controller.signal.aborted) setHistoryLoading(false);
      }
    }
  };

  return (
    <div className={`${styles.grantHistory} ${styles.grantSummary}`}>
      <h3>{t('dataUseGrantHistoryTitle', locale)}</h3>
      {historyPage === null ? (
        <button type="button" disabled={historyLoading} onClick={() => void loadHistoryPage(0, undefined)}>
          {historyLoading ? t('dataUseGrantHistoryLoading', locale) : t('dataUseGrantHistoryShow', locale)}
        </button>
      ) : historyPage.length === 0 ? (
        <p>{t('dataUseGrantHistoryEmpty', locale)}</p>
      ) : (
        <ul>
          {historyPage.map((grant) => {
            const overview = dataUses.find(({ useKind }) => useKind === grant.useKind)!;
            return (
              <li key={grant.permissionId}>
                <div>
                  <strong>{t('dataUseGrantRevoked', locale)}</strong>
                  <span>{grantScope(overview, grant, locale, agents, bindingRootPaths)}</span>
                  <small>
                    {t('dataUseGrantUpdated', locale)} {formattedGrantUpdate(grant.updatedAtMs, locale)}
                  </small>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {historyPage === null ? null : (
        <div className={styles.historyControls}>
          <button
            type="button"
            disabled={historyLoading || historyPageIndex === 0}
            onClick={() => void loadHistoryPage(historyPageIndex - 1, historyCursors[historyPageIndex - 1])}
          >
            {t('dataUseGrantHistoryPrevious', locale)}
          </button>
          <button
            type="button"
            disabled={historyLoading || historyNextCursor === null}
            onClick={() => {
              if (historyNextCursor === null) return;
              const nextIndex = historyPageIndex + 1;
              setHistoryCursors((current) => [...current.slice(0, nextIndex), historyNextCursor]);
              void loadHistoryPage(nextIndex, historyNextCursor);
            }}
          >
            {t('dataUseGrantHistoryNext', locale)}
          </button>
        </div>
      )}
      {historyError === null ? null : <p role="alert">{commandErrorText(historyError, locale)}</p>}
    </div>
  );
}

export function DataUsePanel({ dataUses, locale }: { dataUses: ControlCenterSession['dataUses']; locale: Locale }) {
  const { refresh, replaceDataUses, session } = useSession();
  const [busyKind, setBusyKind] = useState<string | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [cacheError, setCacheError] = useState<unknown | null>(null);
  const [runs, setRuns] = useState<Awaited<ReturnType<typeof agentRuntimeClient.listRuns>>['items']>([]);
  const [runError, setRunError] = useState<unknown | null>(null);
  const [stoppingRunId, setStoppingRunId] = useState<string | null>(null);
  const [bindingRootPaths, setBindingRootPaths] = useState<ReadonlyMap<string, string>>(new Map());
  const agents = session?.agents.filter(hasAgentProvider) ?? [];

  useEffect(() => {
    const controller = new AbortController();
    void directoryBindingsClient.activeDirectoryBindings(controller.signal).then(
      (bindings) => !controller.signal.aborted && setBindingRootPaths(bindingRootPathById(bindings)),
      () => undefined,
    );
    setRunError(null);
    void agentRuntimeClient.listRuns({ state: 'OPEN', limit: 100 }, controller.signal).then(
      (response) => !controller.signal.aborted && setRuns(response.items),
      (failure) => !controller.signal.aborted && setRunError(failure),
    );
    return () => controller.abort();
  }, []);

  const run = async (operation: () => Promise<readonly DataUseOverview[]>, useKind: string) => {
    setBusyKind(useKind);
    setError(null);
    try {
      const next = await operation();
      if (session !== null) {
        try {
          await Promise.all((['sources', 'workshop', 'hive'] as const).map((space) => purgeSessionCacheSpace(session, space)));
          setCacheError(null);
        } catch (failure) {
          setCacheError(failure);
        }
      }
      replaceDataUses(next);
      await refresh().catch(() => undefined);
    } catch (failure) {
      setError(() => failure);
    } finally {
      setBusyKind(null);
    }
  };

  return (
    <>
      <section className={`${management.card} ${styles.permissionSection}`} aria-labelledby="data-uses-heading">
        {cacheError === null ? null : <p role="alert">{t('displayCacheCleanupFailed', locale)}</p>}
        <div className={styles.sectionHeading}>
          <div>
            <p className={primitives.eyebrow}>F1</p>
            <h2 id="data-uses-heading">{t('dataUsesSectionTitle', locale)}</h2>
          </div>
          <StatusBadge tone="neutral">{t('dataUseDefaultDeny', locale)}</StatusBadge>
        </div>
        <ul className={styles.permissionGrid}>
          {dataUses.map((overview) => {
            const presentation =
              overview.useKind === 'EVOLUTION_ANALYSIS' || overview.useKind === 'CAPABILITY_EXECUTION' ? null : DATA_USE_PRESENTATION[overview.useKind];
            const wide = overview.useKind === 'CONTEXT_DELIVERY' ? undefined : userWideGrant(overview);
            const active = isActive(overview);
            const wideActive = wide?.state === 'granted';
            const toggleLabel = wideActive ? t('dataUseTurnOff', locale) : active ? t('dataUseEnableEverywhere', locale) : t('dataUseTurnOn', locale);
            const scopedCount = overview.grants.filter(
              (grant) => grant.state === 'granted' && SCOPE_DIMENSIONS.some((dimension) => grant.scope[dimension].mode === 'EXACT'),
            ).length;
            return (
              <li key={overview.useKind}>
                <div className={styles.permissionTitle}>
                  <h3>
                    {presentation === null
                      ? overview.useKind === 'CAPABILITY_EXECUTION'
                        ? capabilityText('localExecution', locale)
                        : evolutionText('dataUseTitle', locale)
                      : t(presentation.label, locale)}
                  </h3>
                  <StatusBadge tone={active ? 'healthy' : 'neutral'}>{active ? t('dataUseOn', locale) : t('dataUseOff', locale)}</StatusBadge>
                </div>
                <p>
                  {presentation === null
                    ? overview.useKind === 'CAPABILITY_EXECUTION'
                      ? capabilityText('localExecutionDescription', locale)
                      : evolutionText('dataUseDescription', locale)
                    : t(presentation.description, locale)}
                </p>
                <div className={styles.grantSummary}>
                  <h4>{t('dataUseGrantList', locale)}</h4>
                  {overview.grants.length === 0 ? (
                    <p>{t('dataUseNoGrants', locale)}</p>
                  ) : (
                    <ul>
                      {overview.grants.map((grant) => (
                        <li key={grant.permissionId}>
                          <div>
                            <strong>{t(grant.state === 'granted' ? 'dataUseGrantActive' : 'dataUseGrantRevoked', locale)}</strong>
                            <span>{grantScope(overview, grant, locale, agents, bindingRootPaths)}</span>
                            <small>
                              {t('dataUseGrantUpdated', locale)} {formattedGrantUpdate(grant.updatedAtMs, locale)}
                            </small>
                          </div>
                          {grant.state !== 'granted' ? null : (
                            <button
                              type="button"
                              disabled={busyKind !== null}
                              onClick={() => void run(() => dataLifecycleClient.revokeDataUse(grant.permissionId), grant.permissionId)}
                            >
                              {t('dataUseRevokeGrant', locale)}
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                {overview.useKind === 'CONTEXT_DELIVERY' || overview.useKind === 'CONVERSATION_HISTORY_READ' ? (
                  <div className={styles.grantSummary}>
                    {agents.length === 0 ? (
                      <p>{t('dataUseNoGrants', locale)}</p>
                    ) : (
                      agents.map((agent) => {
                        const grant = overview.grants.find(
                          (candidate) =>
                            candidate.state === 'granted' &&
                            candidate.scope.agent.mode === 'EXACT' &&
                            candidate.scope.agent.value === agent.provider.agentRegistrationId,
                        );
                        return (
                          <button
                            type="button"
                            key={agent.provider.agentRegistrationId}
                            disabled={busyKind !== null}
                            onClick={() =>
                              void run(
                                () =>
                                  grant === undefined
                                    ? overview.useKind === 'CONVERSATION_HISTORY_READ'
                                      ? dataLifecycleClient.grantDataUse('CONVERSATION_HISTORY_READ', {
                                          agentRegistrationId: agent.provider.agentRegistrationId,
                                        })
                                      : dataLifecycleClient.grantDataUse('CONTEXT_DELIVERY', {
                                          agentRegistrationId: agent.provider.agentRegistrationId,
                                        })
                                    : dataLifecycleClient.revokeDataUse(grant.permissionId),
                                agent.provider.agentRegistrationId,
                              )
                            }
                          >
                            {agent.displayName} · {t(grant === undefined ? 'dataUseTurnOn' : 'dataUseTurnOff', locale)}
                          </button>
                        );
                      })
                    )}
                    {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
                  </div>
                ) : overview.useKind === 'NEW_CONVERSATION_CAPTURE' ? (
                  <div>
                    <button
                      type="button"
                      disabled={busyKind !== null}
                      onClick={() =>
                        void run(
                          () =>
                            wideActive && wide !== undefined
                              ? dataLifecycleClient.revokeDataUse(wide.permissionId)
                              : dataLifecycleClient.grantDataUse('NEW_CONVERSATION_CAPTURE'),
                          overview.useKind,
                        )
                      }
                    >
                      {toggleLabel}
                    </button>
                    {error !== null && busyKind === null ? <p role="alert">{commandErrorText(error, locale)}</p> : null}
                  </div>
                ) : (
                  <p className={styles.permissionHint}>
                    {overview.useKind === 'NEW_FILE_IMPORT'
                      ? t('dataUseManualFileHint', locale)
                      : overview.useKind === 'DIRECTORY_SYNC'
                        ? t('dataUseDirectorySyncHint', locale)
                        : overview.useKind === 'USER_COMMAND_CAPTURE'
                          ? t('dataUseUserCommandCaptureHint', locale)
                          : overview.useKind === 'EXTERNAL_SEARCH_QUERY' || overview.useKind === 'EXTERNAL_PUBLIC_FETCH'
                            ? t('dataUseExternalSearchHint', locale)
                            : overview.useKind === 'EVOLUTION_ANALYSIS'
                              ? evolutionText('dataUseHint', locale)
                              : t('dataUseModelProcessingHint', locale)}
                  </p>
                )}
                <details className={styles.technicalDetails}>
                  <summary>{t('technicalDetailsTitle', locale)}</summary>
                  <p>
                    {t('dataUseGenerationLabel', locale)} {overview.generation}
                    {scopedCount > 0 ? ` · ${t('dataUseScopedGrantsLabel', locale)} ${scopedCount}` : ''}
                  </p>
                </details>
              </li>
            );
          })}
        </ul>
        <DataUseGrantHistory
          key={dataUses.map(({ useKind, generation }) => `${useKind}:${generation}`).join('|')}
          dataUses={dataUses}
          locale={locale}
          agents={agents}
          bindingRootPaths={bindingRootPaths}
        />
        <p className={styles.permissionHint}>{t('dataUseHint', locale)}</p>
      </section>

      <section className={`${management.card} ${styles.permissionSection}`} aria-labelledby="run-stop-heading">
        <div className={styles.sectionHeading}>
          <div>
            <p className={primitives.eyebrow}>F1</p>
            <h2 id="run-stop-heading">{t('runStopTitle', locale)}</h2>
          </div>
          <StatusBadge tone="neutral">{t('runStopBoundary', locale)}</StatusBadge>
        </div>
        {runs.length === 0 ? (
          <p className={styles.permissionHint}>{t('runStopEmpty', locale)}</p>
        ) : (
          <ul className={styles.technicalDetails}>
            {runs.map((run) => (
              <li key={run.runId}>
                <p>
                  {run.agentRegistrationId} · {run.runId}
                </p>
                <button
                  type="button"
                  disabled={stoppingRunId !== null}
                  onClick={() => {
                    setStoppingRunId(run.runId);
                    setRunError(null);
                    void agentRuntimeClient
                      .stopRun(run.runId)
                      .then(
                        (result) =>
                          setRuns((current) => current.map((entry) => (entry.runId === run.runId ? { ...entry, runStopResult: result.outcome } : entry))),
                        (failure) => setRunError(failure),
                      )
                      .finally(() => setStoppingRunId(null));
                  }}
                >
                  {stoppingRunId === run.runId ? t('runStopRequesting', locale) : t('runStopRequest', locale)}
                </button>
                {run.runStopResult === null ? null : <p className={styles.permissionHint}>{t('runStopUnsupported', locale)}</p>}
              </li>
            ))}
          </ul>
        )}
        {runError === null ? null : <p role="alert">{commandErrorText(runError, locale)}</p>}
      </section>

      <section className={`${management.card} ${styles.boundarySection}`} aria-labelledby="boundaries-heading">
        <h2 id="boundaries-heading">{t('dataBoundariesTitle', locale)}</h2>
        <div>
          {BOUNDARIES.map(([title, body], index) => (
            <article key={title}>
              <span>0{index + 1}</span>
              <h3>{t(title, locale)}</h3>
              <p>{t(body, locale)}</p>
            </article>
          ))}
        </div>
      </section>
    </>
  );
}
