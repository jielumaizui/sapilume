import { useState } from 'react';
import type { AgentsCommandResponse } from '@sapilume/core/control-center/system-contract';
import {
  AGENT_CONNECTION_REASON_REGISTRY,
  AGENT_CONNECTION_STATE_TEXT,
  type AgentListEntry,
} from '@sapilume/core/agent-connection-contract';
import type { AgentConnectionPreference, Locale } from '@sapilume/core/user-control-contract';
import { userControlClient } from '../../api/user-control-client';
import { commandErrorText } from '../../api/command-error';
import { useInspector } from '../../inspector/InspectorProvider';
import { PageHeader } from '../../components/PageHeader';
import { StatusBadge } from '../../components/StatusBadge';
import primitives from '../../components/primitives.module.css';
import { translate as t } from '../../i18n';
import { useSession } from '../../session/SessionProvider';
import { agentObservedTone } from './agent-presentation';
import styles from './agents.module.css';

function AgentCard({
  agent,
  locale,
  busy,
  failure,
  runCommand,
}: {
  agent: AgentListEntry;
  locale: Locale;
  busy: boolean;
  failure: unknown | null;
  runCommand(command: () => Promise<AgentsCommandResponse>): void;
}) {
  const { openInspector } = useInspector();
  const enabled = agent.preference === 'enabled';
  const reason = agent.observed.reasonCode === null
    ? null
    : AGENT_CONNECTION_REASON_REGISTRY[agent.observed.reasonCode][locale];
  const stateText = AGENT_CONNECTION_STATE_TEXT[agent.observed.state][locale];
  const version = agent.observed.cliVersion ?? agent.observed.desktopVersion;
  const toggle = (): void => {
    const preference: AgentConnectionPreference = enabled ? 'disabled' : 'enabled';
    runCommand(() => userControlClient.setAgentConnectionPreference(agent.agentRegistrationId, preference));
  };

  return (
    <li className={styles.agentCard}>
      <header className={styles.agentHeader}>
        <div>
          <div className={styles.agentTitleRow}><h2>{agent.displayName}</h2></div>
          {version === null ? null : (
            <p className={primitives.hint}>{t('agentInstalledVersion', locale)} {version}</p>
          )}
        </div>
        <button
          type="button"
          onClick={(event) => openInspector(
            { kind: 'agent', id: agent.agentRegistrationId },
            event.currentTarget,
          )}
        >
          {t('viewDetails', locale)}
        </button>
      </header>
      <div className={styles.connectionGrid}>
        <section aria-labelledby={`expected-${agent.agentRegistrationId}`}>
          <p className={primitives.eyebrow} id={`expected-${agent.agentRegistrationId}`}>
            {t('agentExpectedConnection', locale)}
          </p>
          <strong>{enabled ? t('agentPreferenceOn', locale) : t('agentPreferenceOff', locale)}</strong>
          <button type="button" disabled={busy} onClick={toggle}>
            {enabled ? t('agentDisable', locale) : t('agentEnable', locale)}
          </button>
        </section>
        <section aria-labelledby={`observed-${agent.agentRegistrationId}`}>
          <p className={primitives.eyebrow} id={`observed-${agent.agentRegistrationId}`}>
            {t('agentObservedConnection', locale)}
          </p>
          <StatusBadge tone={agentObservedTone(agent.observed.state)}>{stateText}</StatusBadge>
          <p>{reason === null ? stateText : `${stateText} · ${reason.title}`}</p>
          {agent.observed.state === 'REBIND_REQUIRED' ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => runCommand(() => userControlClient.rebindAgent(agent.agentRegistrationId))}
            >
              {t('agentRebind', locale)}
            </button>
          ) : null}
        </section>
      </div>
      {failure === null ? null : <p role="alert">{commandErrorText(failure, locale)}</p>}
      <p className={styles.boundaryNote}>
        {locale === 'zh'
          ? 'Agent 连接只控制接入状态；数据用途授权仍由 DataLifecycle 单独判断。'
          : 'Agent connection controls access only; DataLifecycle evaluates data-use permission separately.'}
      </p>
    </li>
  );
}

export default function AgentsPage({ eyebrow, title, displayTitle }: {
  eyebrow: string;
  title: string;
  displayTitle: string;
}) {
  const { session, replaceAgents } = useSession();
  const locale = session?.userControl.locale ?? 'en';
  const [busy, setBusy] = useState(false);
  const [reprobeError, setReprobeError] = useState<unknown | null>(null);
  const [agentFailure, setAgentFailure] = useState<{
    agentRegistrationId: string;
    error: unknown;
  } | null>(null);
  if (session === null) return null;

  const runAgentCommand = (agentRegistrationId: string, command: () => Promise<AgentsCommandResponse>) => {
    void (async () => {
      setBusy(true);
      setAgentFailure(null);
      try {
        replaceAgents(await command());
      } catch (error) {
        setAgentFailure({ agentRegistrationId, error });
      } finally {
        setBusy(false);
      }
    })();
  };
  const runReprobe = () => {
    void (async () => {
      setBusy(true);
      setReprobeError(null);
      try {
        replaceAgents(await userControlClient.reprobeAgents());
      } catch (error) {
        setReprobeError(error);
      } finally {
        setBusy(false);
      }
    })();
  };
  const expected = session.agents.filter((agent) => agent.preference === 'enabled').length;
  const connected = session.agents.filter((agent) => agent.observed.state === 'CONNECTED').length;

  return (
    <div className={primitives.pageStack} data-page-stack>
      <PageHeader
        eyebrow={eyebrow}
        title={title}
        displayTitle={displayTitle}
        description={t('agentsDescription', locale)}
        action={<button type="button" disabled={busy} onClick={runReprobe}>{t('agentsReprobe', locale)}</button>}
      />
      {reprobeError === null ? null : <p role="alert">{commandErrorText(reprobeError, locale)}</p>}
      <section className={styles.summary} aria-label={t('agentsTitle', locale)}>
        <div><span>{t('agentsDetectedSummary', locale)}</span><strong>{session.agents.length}</strong></div>
        <div><span>{t('agentsExpectedSummary', locale)}</span><strong>{expected}</strong></div>
        <div><span>{t('agentsObservedSummary', locale)}</span><strong>{connected}</strong></div>
      </section>
      {session.agents.length === 0 ? (
        <section className={primitives.surfaceCard}><p>{t('agentsEmpty', locale)}</p></section>
      ) : (
        <ul className={styles.agentList} aria-label={t('agentsListLabel', locale)}>
          {session.agents.map((agent) => (
            <AgentCard
              key={agent.agentRegistrationId}
              agent={agent}
              locale={locale}
              busy={busy}
              failure={agentFailure?.agentRegistrationId === agent.agentRegistrationId
                ? agentFailure.error
                : null}
              runCommand={(command) => runAgentCommand(agent.agentRegistrationId, command)}
            />
          ))}
        </ul>
      )}
      <p className={styles.boundaryNote}>{t('agentPreferenceHint', locale)}</p>
    </div>
  );
}
