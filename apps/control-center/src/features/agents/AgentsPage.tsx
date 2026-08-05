import { useState } from 'react';
import type { AgentsCommandResponse } from '@sapilume/core/control-center-contract';
import {
  AGENT_CONNECTION_REASON_REGISTRY,
  AGENT_CONNECTION_STATE_TEXT,
  type AgentListEntry,
} from '@sapilume/core/agent-connection-contract';
import type {
  AgentConnectionPreference,
  Locale,
  ProjectState,
} from '@sapilume/core/user-control-contract';
import { useInspector } from '../../app/inspector/InspectorProvider';
import { routeForId } from '../../app/route-registry';
import { PageHeader } from '../../components/PageHeader';
import { StatusBadge, type StatusTone } from '../../components/StatusBadge';
import { translate as t } from '../../i18n';
import { useSession } from '../../session/SessionProvider';
import {
  addAgentProjectMapping,
  rebindAgent,
  removeAgentProjectMapping,
  reprobeAgents,
  setAgentConnectionPreference,
  setAgentDefaultProject,
} from './api';
import styles from './agents.module.css';

type RunAgentCommand = (
  command: () => Promise<AgentsCommandResponse>,
  onSuccess?: () => void,
) => void;

function observedTone(state: AgentListEntry['observed']['state']): StatusTone {
  if (state === 'CONNECTED') return 'healthy';
  if (state === 'CONNECTING') return 'progress';
  if (state === 'INCOMPATIBLE' || state === 'ERROR' || state === 'REBIND_REQUIRED') {
    return 'attention';
  }
  return 'limited';
}

function AgentCard({
  agent,
  projects,
  locale,
  busy,
  runCommand,
}: {
  agent: AgentListEntry;
  projects: readonly ProjectState[];
  locale: Locale;
  busy: boolean;
  runCommand: RunAgentCommand;
}) {
  const { openInspector } = useInspector();
  const [mappingPath, setMappingPath] = useState('');
  const [mappingProjectId, setMappingProjectId] = useState('');
  const enabled = agent.preference === 'enabled';
  const reason =
    agent.observed.reasonCode === null
      ? null
      : AGENT_CONNECTION_REASON_REGISTRY[agent.observed.reasonCode][locale];
  const stateText = AGENT_CONNECTION_STATE_TEXT[agent.observed.state][locale];
  const version = agent.observed.cliVersion ?? agent.observed.desktopVersion;
  const projectNameOf = (projectId: string): string =>
    projects.find((project) => project.projectId === projectId)?.name ?? projectId;

  const toggle = () => {
    const next: AgentConnectionPreference = enabled ? 'disabled' : 'enabled';
    runCommand(() => setAgentConnectionPreference(agent.agentRegistrationId, next));
  };

  return (
    <li className={styles.agentCard}>
      <header className={styles.agentHeader}>
        <div>
          <div className={styles.agentTitleRow}>
            <h2>{agent.displayName}</h2>
          </div>
          {version === null ? null : (
            <p className="hint">{t('agentInstalledVersion', locale)} {version}</p>
          )}
        </div>
        <button
          type="button"
          onClick={(event) =>
            openInspector(
              { kind: 'agent', id: agent.agentRegistrationId },
              event.currentTarget,
            )
          }
        >
          {t('viewDetails', locale)}
        </button>
      </header>

      <div className={styles.connectionGrid}>
        <section aria-labelledby={`expected-${agent.agentRegistrationId}`}>
          <p className="eyebrow" id={`expected-${agent.agentRegistrationId}`}>
            {t('agentExpectedConnection', locale)}
          </p>
          <strong>
            {enabled ? t('agentPreferenceOn', locale) : t('agentPreferenceOff', locale)}
          </strong>
          <button type="button" disabled={busy} onClick={toggle}>
            {enabled ? t('agentDisable', locale) : t('agentEnable', locale)}
          </button>
        </section>
        <section aria-labelledby={`observed-${agent.agentRegistrationId}`}>
          <p className="eyebrow" id={`observed-${agent.agentRegistrationId}`}>
            {t('agentObservedConnection', locale)}
          </p>
          <StatusBadge tone={observedTone(agent.observed.state)}>{stateText}</StatusBadge>
          <p>{reason === null ? stateText : `${stateText} · ${reason.title}`}</p>
          {agent.observed.state === 'REBIND_REQUIRED' ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => runCommand(() => rebindAgent(agent.agentRegistrationId))}
            >
              {t('agentRebind', locale)}
            </button>
          ) : null}
        </section>
      </div>

      <section className={styles.routing} aria-labelledby={`routing-${agent.agentRegistrationId}`}>
        <div className={styles.routingHeader}>
          <div>
            <p className="eyebrow" id={`routing-${agent.agentRegistrationId}`}>
              {t('agentRoutingTitle', locale)}
            </p>
            <p className="hint">{t('agentMappingHint', locale)}</p>
          </div>
          <label>
            <span>{t('agentDefaultProject', locale)}</span>
            <select
              aria-label={t('agentDefaultProject', locale)}
              value={agent.defaultProjectId ?? ''}
              disabled={busy}
              onChange={(event) =>
                runCommand(() =>
                  setAgentDefaultProject(
                    agent.agentRegistrationId,
                    event.target.value === '' ? null : event.target.value,
                  ),
                )
              }
            >
              <option value="">{t('agentNoDefaultProject', locale)}</option>
              {projects.map((project) => (
                <option key={project.projectId} value={project.projectId}>{project.name}</option>
              ))}
            </select>
          </label>
        </div>

        {agent.projectMappings.length === 0 ? (
          <p className="hint">{t('agentMappingsEmpty', locale)}</p>
        ) : (
          <ul className={styles.mappingList} aria-label={t('agentMappingsTitle', locale)}>
            {agent.projectMappings.map((mapping) => (
              <li key={mapping.mappingId}>
                <span><code>{mapping.key}</code> → {projectNameOf(mapping.projectId)}</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    runCommand(() => removeAgentProjectMapping(mapping.mappingId))
                  }
                >
                  {t('agentMappingRemove', locale)}
                </button>
              </li>
            ))}
          </ul>
        )}

        <form
          className={styles.mappingForm}
          onSubmit={(event) => {
            event.preventDefault();
            const path = mappingPath.trim();
            if (path.length === 0 || mappingProjectId === '') return;
            runCommand(
              () =>
                addAgentProjectMapping(
                  agent.agentRegistrationId,
                  'cwd',
                  path,
                  mappingProjectId,
                ),
              () => setMappingPath(''),
            );
          }}
        >
          <input
            type="text"
            value={mappingPath}
            disabled={busy}
            placeholder={t('agentMappingAddPlaceholder', locale)}
            aria-label={t('agentMappingAddPlaceholder', locale)}
            onChange={(event) => setMappingPath(event.target.value)}
          />
          <select
            aria-label={t('agentMappingsTitle', locale)}
            value={mappingProjectId}
            disabled={busy}
            onChange={(event) => setMappingProjectId(event.target.value)}
          >
            <option value="">{t('agentNoDefaultProject', locale)}</option>
            {projects.map((project) => (
              <option key={project.projectId} value={project.projectId}>{project.name}</option>
            ))}
          </select>
          <button type="submit" disabled={busy}>{t('agentMappingAdd', locale)}</button>
        </form>
      </section>
    </li>
  );
}

export default function AgentsPage() {
  const { session, replaceAgents } = useSession();
  const locale = session?.userControl.locale ?? 'en';
  const route = routeForId('agents');
  const [busy, setBusy] = useState(false);
  const [commandFailed, setCommandFailed] = useState(false);

  if (session === null) return null;

  const runCommand: RunAgentCommand = (command, onSuccess) => {
    void (async () => {
      setBusy(true);
      setCommandFailed(false);
      try {
        replaceAgents(await command());
        onSuccess?.();
      } catch {
        setCommandFailed(true);
      } finally {
        setBusy(false);
      }
    })();
  };
  const expected = session.agents.filter((agent) => agent.preference === 'enabled').length;
  const connected = session.agents.filter((agent) => agent.observed.state === 'CONNECTED').length;

  return (
    <div className="page-stack">
      <PageHeader
        eyebrow={route.label[locale]}
        title={route.title[locale]}
        description={t('agentsDescription', locale)}
        action={
          <button type="button" disabled={busy} onClick={() => runCommand(reprobeAgents)}>
            {t('agentsReprobe', locale)}
          </button>
        }
      />
      {commandFailed ? <p role="alert">{t('commandFailed', locale)}</p> : null}
      <section className={styles.summary} aria-label={t('agentsTitle', locale)}>
        <div><span>{t('agentsDetectedSummary', locale)}</span><strong>{session.agents.length}</strong></div>
        <div><span>{t('agentsExpectedSummary', locale)}</span><strong>{expected}</strong></div>
        <div><span>{t('agentsObservedSummary', locale)}</span><strong>{connected}</strong></div>
      </section>
      {session.agents.length === 0 ? (
        <section className="surface-card"><p>{t('agentsEmpty', locale)}</p></section>
      ) : (
        <ul className={styles.agentList} aria-label={t('agentsListLabel', locale)}>
          {session.agents.map((agent) => (
            <AgentCard
              key={agent.agentRegistrationId}
              agent={agent}
              projects={session.projects}
              locale={locale}
              busy={busy}
              runCommand={runCommand}
            />
          ))}
        </ul>
      )}
      <p className={styles.boundaryNote}>{t('agentPreferenceHint', locale)}</p>
    </div>
  );
}
