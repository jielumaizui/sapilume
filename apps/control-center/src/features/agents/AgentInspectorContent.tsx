import type { AgentListEntry } from '@sapilume/core/agent-connection-contract';
import {
  AGENT_CONNECTION_REASON_REGISTRY,
  AGENT_CONNECTION_STATE_TEXT,
} from '@sapilume/core/agent-connection-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { StatusBadge } from '../../components/StatusBadge';
import { translate as t } from '../../i18n';
import styles from './agents.module.css';

function observedTone(agent: AgentListEntry) {
  switch (agent.observed.state) {
    case 'CONNECTED':
      return 'healthy' as const;
    case 'CONNECTING':
      return 'progress' as const;
    case 'INCOMPATIBLE':
    case 'ERROR':
    case 'REBIND_REQUIRED':
      return 'attention' as const;
    default:
      return 'limited' as const;
  }
}

function availableVersion(agent: AgentListEntry, locale: Locale): string {
  return agent.observed.cliVersion ?? agent.observed.desktopVersion ?? t('valueNotDetected', locale);
}

export function AgentInspectorContent({ agent, locale }: { agent: AgentListEntry; locale: Locale }) {
  const reason =
    agent.observed.reasonCode === null
      ? null
      : AGENT_CONNECTION_REASON_REGISTRY[agent.observed.reasonCode][locale];
  const stateText = AGENT_CONNECTION_STATE_TEXT[agent.observed.state][locale];

  return (
    <div className={styles.inspectorStack}>
      <section>
        <p className="eyebrow">{t('agentExpectedConnection', locale)}</p>
        <StatusBadge tone={agent.preference === 'enabled' ? 'healthy' : 'neutral'}>
          {agent.preference === 'enabled'
            ? t('agentPreferenceOn', locale)
            : t('agentPreferenceOff', locale)}
        </StatusBadge>
        <p className="hint">{t('agentPreferenceHint', locale)}</p>
      </section>
      <section>
        <p className="eyebrow">{t('agentObservedConnection', locale)}</p>
        <StatusBadge tone={observedTone(agent)}>{stateText}</StatusBadge>
        {reason === null ? null : (
          <div className={styles.reasonBlock}>
            <strong>{reason.title}</strong>
            <p>{reason.impact}</p>
            <p>{reason.action}</p>
          </div>
        )}
      </section>
      <section>
        <p className="eyebrow">{t('agentInstalledSurfaces', locale)}</p>
        <dl className={styles.factList}>
          <div>
            <dt>{t('agentInstalledVersion', locale)}</dt>
            <dd>{availableVersion(agent, locale)}</dd>
          </div>
          <div>
            <dt>{t('agentPluginLabel', locale)}</dt>
            <dd>
              {agent.observed.pluginInstalled
                ? `${t('valueInstalled', locale)}${agent.observed.pluginVersion === null ? '' : ` · ${agent.observed.pluginVersion}`}`
                : t('valueNotInstalled', locale)}
            </dd>
          </div>
          <div>
            <dt>MCP</dt>
            <dd>
              {agent.observed.mcpServerConfigured
                ? t('agentMcpConfigured', locale)
                : t('agentMcpMissing', locale)}
            </dd>
          </div>
          <div>
            <dt>{t('agentIdeSurfaceLabel', locale)}</dt>
            <dd>
              {agent.observed.ideExtensionDetected
                ? t('valueDetected', locale)
                : t('valueNotDetected', locale)}
            </dd>
          </div>
        </dl>
      </section>
      <section>
        <p className="eyebrow">{t('technicalDetailsTitle', locale)}</p>
        <code>{agent.agentRegistrationId}</code>
        {agent.observed.reasonCode === null ? null : <code>{agent.observed.reasonCode}</code>}
      </section>
    </div>
  );
}
