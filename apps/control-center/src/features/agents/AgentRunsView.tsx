import type { AgentRunsResponse } from '@sapilume/core/control-center/agent-runtime-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { agentRuntimeClient } from '../../api/agent-runtime-client';
import { commandErrorText } from '../../api/command-error';
import { StatusBadge } from '../../components/StatusBadge';
import { useInspector } from '../../inspector/InspectorProvider';
import { translateAgent as t } from '../../i18n/agents';
import styles from './agents.module.css';
import { runContextStateText, runFeedbackCountText } from './run-presentation';

type RunSummary = AgentRunsResponse['items'][number];

function dateTime(value: number, locale: Locale): string {
  return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
}

export function AgentRunsView({
  locale,
  agents,
  authorityRevision,
}: {
  locale: Locale;
  agents: readonly { readonly id: string; readonly name: string }[];
  authorityRevision: string;
}) {
  const { openInspector } = useInspector();
  const [agentRegistrationId, setAgentRegistrationId] = useState('');
  const [state, setState] = useState<'' | 'OPEN' | 'ENDED'>('');
  const [page, setPage] = useState<AgentRunsResponse>({ items: [], nextCursor: null });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown | null>(null);
  const [canLoadNewer, setCanLoadNewer] = useState(false);
  const generation = useRef(0);
  const activeRequest = useRef<AbortController | null>(null);
  const activeAuthorityRevision = useRef(authorityRevision);
  const currentCursor = useRef<string | undefined>(undefined);
  const newerCursors = useRef<Array<string | undefined>>([]);
  const heading = useRef<HTMLHeadingElement>(null);
  activeAuthorityRevision.current = authorityRevision;

  const load = useCallback(
    (cursor?: string, navigation: 'RESET' | 'REFRESH' | 'OLDER' | 'NEWER' = 'RESET', focusArchive = false) => {
      activeRequest.current?.abort();
      const controller = new AbortController();
      activeRequest.current = controller;
      const currentGeneration = ++generation.current;
      const requestedAuthorityRevision = authorityRevision;
      setLoading(true);
      setError(null);
      void agentRuntimeClient
        .listRuns(
          {
            ...(agentRegistrationId === '' ? {} : { agentRegistrationId }),
            ...(state === '' ? {} : { state }),
            ...(cursor === undefined ? {} : { cursor }),
            limit: 50,
          },
          controller.signal,
        )
        .then(
          (response) => {
            if (!controller.signal.aborted && generation.current === currentGeneration && activeAuthorityRevision.current === requestedAuthorityRevision) {
              if (navigation === 'RESET') newerCursors.current = [];
              if (navigation === 'OLDER') newerCursors.current.push(currentCursor.current);
              if (navigation === 'NEWER') newerCursors.current.pop();
              currentCursor.current = cursor;
              setCanLoadNewer(newerCursors.current.length > 0);
              setPage(response);
              if (focusArchive) requestAnimationFrame(() => heading.current?.focus());
            }
          },
          (failure) => {
            if (!controller.signal.aborted && generation.current === currentGeneration && activeAuthorityRevision.current === requestedAuthorityRevision)
              setError(failure);
          },
        )
        .finally(() => {
          if (!controller.signal.aborted && generation.current === currentGeneration && activeAuthorityRevision.current === requestedAuthorityRevision)
            setLoading(false);
        });
    },
    [agentRegistrationId, authorityRevision, state],
  );

  useEffect(() => {
    currentCursor.current = undefined;
    newerCursors.current = [];
    setCanLoadNewer(false);
    setPage({ items: [], nextCursor: null });
    load(undefined, 'RESET');
    const refresh = (event?: Event) =>
      load(currentCursor.current, 'REFRESH', event instanceof CustomEvent && (event.detail as { focusArchive?: unknown } | null)?.focusArchive === true);
    window.addEventListener('focus', refresh);
    window.addEventListener('sapilume:agent-runs-changed', refresh);
    return () => {
      activeRequest.current?.abort();
      window.removeEventListener('focus', refresh);
      window.removeEventListener('sapilume:agent-runs-changed', refresh);
    };
  }, [load]);

  const agentName = (run: RunSummary) => agents.find((agent) => agent.id === run.agentRegistrationId)?.name ?? run.agentRegistrationId;

  return (
    <section className={styles.runArchive} aria-labelledby="agent-runs-heading" aria-busy={loading}>
      <div className={styles.runToolbar}>
        <div>
          <h2 ref={heading} id="agent-runs-heading" tabIndex={-1}>
            {t('agentRunsTitle', locale)}
          </h2>
          <p>{t('agentRunsBoundary', locale)}</p>
        </div>
        <button type="button" disabled={loading} onClick={() => load(currentCursor.current, 'REFRESH')}>
          {t('agentRunsRefresh', locale)}
        </button>
      </div>
      <div className={styles.runFilters}>
        <label>
          {t('agentRunsAgentFilter', locale)}
          <select value={agentRegistrationId} onChange={(event) => setAgentRegistrationId(event.currentTarget.value)}>
            <option value="">{t('agentRunsAllAgents', locale)}</option>
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('agentRunsStateFilter', locale)}
          <select value={state} onChange={(event) => setState(event.currentTarget.value as '' | 'OPEN' | 'ENDED')}>
            <option value="">{t('agentRunsAllStates', locale)}</option>
            <option value="OPEN">{t('agentRunOpen', locale)}</option>
            <option value="ENDED">{t('agentRunEnded', locale)}</option>
          </select>
        </label>
      </div>
      {loading && page.items.length === 0 ? <p role="status">{t('agentRunsLoading', locale)}</p> : null}
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
      {!loading && error === null && page.items.length === 0 ? <p>{t('agentRunsEmpty', locale)}</p> : null}
      <ul className={styles.runList}>
        {page.items.map((run) => (
          <li key={run.runId}>
            <button type="button" onClick={(event) => openInspector({ kind: 'agent-run', id: run.runId }, event.currentTarget)}>
              <span>
                <strong>{agentName(run)}</strong>
                <small>{dateTime(run.createdAtMs, locale)}</small>
              </span>
              <span className={styles.runBadges}>
                <StatusBadge tone={run.state === 'OPEN' ? 'healthy' : 'neutral'}>
                  {t(run.state === 'OPEN' ? 'agentRunOpen' : 'agentRunEnded', locale)}
                </StatusBadge>
                <StatusBadge tone={run.observability === 'OBSERVABLE' ? 'healthy' : 'limited'}>
                  {t(run.observability === 'OBSERVABLE' ? 'agentRunObservable' : 'agentRunUnobservable', locale)}
                </StatusBadge>
              </span>
              <span className={styles.runMeta}>
                <small>{runContextStateText(run.latestContext, locale)}</small>
                <small>{runFeedbackCountText(run.feedbackCount, locale)}</small>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {canLoadNewer ? (
        <button className={styles.boundaryNote} type="button" disabled={loading} onClick={() => load(newerCursors.current.at(-1), 'NEWER')}>
          {t('agentRunsNewerAvailable', locale)}
        </button>
      ) : null}
      {page.nextCursor === null ? null : (
        <button className={styles.boundaryNote} type="button" disabled={loading} onClick={() => load(page.nextCursor ?? undefined, 'OLDER')}>
          {t('agentRunsMoreAvailable', locale)}
        </button>
      )}
    </section>
  );
}
