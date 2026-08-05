import { useState } from 'react';
import type { AgentsCommandResponse } from '@sapilume/core/control-center-contract';
import {
  AGENT_CONNECTION_REASON_REGISTRY,
  AGENT_CONNECTION_STATE_TEXT,
} from '@sapilume/core/agent-connection-contract';
import type { AgentConnectionPreference } from '@sapilume/core/user-control-contract';
import { routeForId } from '../../app/route-registry';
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

export default function AgentsPage() {
  const { session, replaceAgents } = useSession();
  const locale = session?.userControl.locale ?? 'en';
  const route = routeForId('agents');
  const [busy, setBusy] = useState(false);
  const [commandFailed, setCommandFailed] = useState(false);
  const [mappingPath, setMappingPath] = useState('');
  const [mappingProjectId, setMappingProjectId] = useState('');

  if (session === null) {
    return null;
  }

  const runCommand = async (command: () => Promise<AgentsCommandResponse>) => {
    setBusy(true);
    setCommandFailed(false);
    try {
      replaceAgents(await command());
    } catch {
      setCommandFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const projectNameOf = (projectId: string): string =>
    session.projects.find((project) => project.projectId === projectId)?.name ?? projectId;

  return (
    <div className="page-stack">
      <header className="page-header">
        <div>
          <p className="eyebrow">{route.label[locale]}</p>
          <h1>{route.title[locale]}</h1>
        </div>
        <button type="button" disabled={busy} onClick={() => void runCommand(reprobeAgents)}>
          {t('agentsReprobe', locale)}
        </button>
      </header>

      <section className="surface-card">
        <ul className="agent-list">
          {session.agents.map((agent) => {
            const enabled = agent.preference === 'enabled';
            const reason =
              agent.observed.reasonCode === null
                ? null
                : AGENT_CONNECTION_REASON_REGISTRY[agent.observed.reasonCode][locale];
            const stateText = AGENT_CONNECTION_STATE_TEXT[agent.observed.state][locale];
            const version = agent.observed.cliVersion ?? agent.observed.desktopVersion;
            const toggle = () => {
              const next: AgentConnectionPreference = enabled ? 'disabled' : 'enabled';
              void runCommand(() =>
                setAgentConnectionPreference(agent.agentRegistrationId, next),
              );
            };
            return (
              <li key={agent.agentRegistrationId} className="agent-row">
                <div className="agent-row-header">
                  <span className="agent-name">{agent.displayName}</span>
                  {version !== null ? (
                    <span className="hint">
                      {t('agentInstalledVersion', locale)} {version}
                    </span>
                  ) : null}
                  <span className={enabled ? 'data-use-on' : 'data-use-off'}>
                    {enabled ? t('agentPreferenceOn', locale) : t('agentPreferenceOff', locale)}
                  </span>
                  <button type="button" disabled={busy} onClick={toggle}>
                    {enabled ? t('agentDisable', locale) : t('agentEnable', locale)}
                  </button>
                  {agent.observed.state === 'REBIND_REQUIRED' ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void runCommand(() => rebindAgent(agent.agentRegistrationId))
                      }
                    >
                      {t('agentRebind', locale)}
                    </button>
                  ) : null}
                  <label className="hint">
                    {t('agentDefaultProject', locale)}
                    <select
                      aria-label={t('agentDefaultProject', locale)}
                      value={agent.defaultProjectId ?? ''}
                      disabled={busy}
                      onChange={(event) =>
                        void runCommand(() =>
                          setAgentDefaultProject(
                            agent.agentRegistrationId,
                            event.target.value === '' ? null : event.target.value,
                          ),
                        )
                      }
                    >
                      <option value="">{t('agentNoDefaultProject', locale)}</option>
                      {session.projects.map((project) => (
                        <option key={project.projectId} value={project.projectId}>
                          {project.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <p className="agent-state">
                  {reason === null ? stateText : `${stateText} · ${reason.title}`}
                </p>
                {agent.observed.pluginInstalled ? (
                  <p className="hint">
                    {t('agentPluginVersion', locale)} {agent.observed.pluginVersion} ·{' '}
                    {agent.observed.mcpServerConfigured
                      ? t('agentMcpConfigured', locale)
                      : t('agentMcpMissing', locale)}
                  </p>
                ) : null}
                {reason === null ? null : (
                  <p className="hint">
                    {reason.impact} {reason.action}
                  </p>
                )}
                <div className="agent-mappings">
                  {agent.projectMappings.length === 0 ? null : (
                    <ul className="mapping-list">
                      {agent.projectMappings.map((mapping) => (
                        <li key={mapping.mappingId}>
                          <code>{mapping.key}</code> → {projectNameOf(mapping.projectId)}{' '}
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void runCommand(() =>
                                removeAgentProjectMapping(mapping.mappingId),
                              )
                            }
                          >
                            {t('agentMappingRemove', locale)}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  <form
                    className="mapping-create"
                    onSubmit={(event) => {
                      event.preventDefault();
                      const path = mappingPath.trim();
                      if (path.length === 0 || mappingProjectId === '') {
                        return;
                      }
                      void runCommand(async () => {
                        const result = await addAgentProjectMapping(
                          agent.agentRegistrationId,
                          'cwd',
                          path,
                          mappingProjectId,
                        );
                        setMappingPath('');
                        return result;
                      });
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
                      {session.projects.map((project) => (
                        <option key={project.projectId} value={project.projectId}>
                          {project.name}
                        </option>
                      ))}
                    </select>
                    <button type="submit" disabled={busy}>
                      {t('agentMappingAdd', locale)}
                    </button>
                  </form>
                  <p className="hint">{t('agentMappingHint', locale)}</p>
                </div>
              </li>
            );
          })}
        </ul>
        <p className="hint">{t('agentPreferenceHint', locale)}</p>
        {commandFailed ? <p role="alert">{t('commandFailed', locale)}</p> : null}
      </section>
    </div>
  );
}
