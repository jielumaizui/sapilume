import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import type { AgentsCommandResponse } from '@sapilume/core/control-center/system-contract';
import type { DataUseOverview } from '@sapilume/core/control-center/data-lifecycle-contract';
import { AGENT_CONNECTION_STATE_TEXT, hasAgentProvider, type AgentListEntry, type ProviderAgentListEntry } from '@sapilume/core/agent-connection-contract';
import type { AgentConnectionPreference, Locale } from '@sapilume/core/user-control-contract';
import { userControlClient } from '../../api/user-control-client';
import { commandErrorText } from '../../api/command-error';
import { useInspector } from '../../inspector/InspectorProvider';
import { PageHeader } from '../../components/PageHeader';
import { StatusBadge } from '../../components/StatusBadge';
import primitives from '../../components/primitives.module.css';
import { translate as sharedT } from '../../i18n';
import { translateAgent as t } from '../../i18n/agents';
import { useSession } from '../../session/SessionProvider';
import { sessionCacheRevision } from '../../session/session-state';
import { agentAvailableVersion, agentEvidenceSummaries, agentObservedTone, agentPermissionSummary, agentReason } from './agent-presentation';
import { AgentRunsView } from './AgentRunsView';
import styles from './agents.module.css';

function AgentCard({
  agent,
  locale,
  busy,
  failure,
  dataUses,
  runCommand,
}: {
  agent: ProviderAgentListEntry;
  locale: Locale;
  busy: boolean;
  failure: unknown | null;
  dataUses: readonly DataUseOverview[];
  runCommand(command: () => Promise<AgentsCommandResponse>): void;
}) {
  const { openInspector } = useInspector();
  const { provider } = agent;
  const enabled = provider.preference === 'enabled';
  const reason = agentReason(agent, locale);
  const stateText = AGENT_CONNECTION_STATE_TEXT[provider.observed.state][locale];
  const version = agentAvailableVersion(agent);
  const permission = agentPermissionSummary(dataUses, provider.agentRegistrationId);
  const gaps = provider.openGapCount;
  const toggle = (): void => {
    const preference: AgentConnectionPreference = enabled ? 'disabled' : 'enabled';
    runCommand(() => userControlClient.setAgentConnectionPreference(provider.agentRegistrationId, preference));
  };

  return (
    <li className={styles.agentCard} data-agent-type={agent.agentType}>
      <header className={styles.agentHeader}>
        <div>
          <div className={styles.agentTitleRow}>
            <h2>{agent.displayName}</h2>
          </div>
          {version === null ? null : (
            <p className={primitives.hint}>
              {t('agentInstalledVersion', locale)} {version}
            </p>
          )}
          <AgentDescriptorMeta agent={agent} locale={locale} />
        </div>
        <button type="button" onClick={(event) => openInspector({ kind: 'agent', id: provider.agentRegistrationId }, event.currentTarget)}>
          {sharedT('viewDetails', locale)}
        </button>
      </header>
      <div className={styles.connectionGrid}>
        <section aria-labelledby={`expected-${provider.agentRegistrationId}`}>
          <p className={primitives.eyebrow} id={`expected-${provider.agentRegistrationId}`}>
            {t('agentExpectedConnection', locale)}
          </p>
          <strong>{enabled ? t('agentPreferenceOn', locale) : t('agentPreferenceOff', locale)}</strong>
          <button type="button" disabled={busy} onClick={toggle}>
            {enabled ? t('agentDisable', locale) : t('agentEnable', locale)}
          </button>
        </section>
        <section aria-labelledby={`observed-${provider.agentRegistrationId}`}>
          <p className={primitives.eyebrow} id={`observed-${provider.agentRegistrationId}`}>
            {t('agentObservedConnection', locale)}
          </p>
          <StatusBadge tone={agentObservedTone(provider.observed.state)}>{stateText}</StatusBadge>
          <p>{reason === null ? stateText : `${stateText} · ${reason.title}`}</p>
          {provider.observed.state === 'REBIND_REQUIRED' ? (
            <button type="button" disabled={busy} onClick={() => runCommand(() => userControlClient.rebindAgent(provider.agentRegistrationId))}>
              {t('agentRebind', locale)}
            </button>
          ) : null}
        </section>
      </div>
      <div className={styles.connectionGrid}>
        <section>
          <p className={primitives.eyebrow}>{t('agentPermissions', locale)}</p>
          <p>
            {t('agentCapturePermission', locale)} <strong>{permission.capture ? t('valueGranted', locale) : t('valueNotGranted', locale)}</strong>
          </p>
          <p>
            {t('agentHistoryReadPermission', locale)} <strong>{permission.historyRead ? t('valueGranted', locale) : t('valueNotGranted', locale)}</strong>
          </p>
          <p>
            {t('agentContextPermission', locale)} <strong>{permission.contextDelivery ? t('valueGranted', locale) : t('valueNotGranted', locale)}</strong>
          </p>
        </section>
        <section>
          <p className={primitives.eyebrow}>{t('agentGapsAndRepair', locale)}</p>
          <p>{gaps === 0 ? t('agentNoOpenGaps', locale) : `${gaps} ${t('agentOpenGaps', locale)}`}</p>
          <p>{reason === null ? t('agentNoRepairNeeded', locale) : reason.action}</p>
        </section>
      </div>
      {failure === null ? null : <p role="alert">{commandErrorText(failure, locale)}</p>}
      <p className={styles.boundaryNote}>{t('agentConnectionPermissionBoundary', locale)}</p>
    </li>
  );
}

function AgentDescriptorMeta({ agent, locale }: { agent: AgentListEntry; locale: Locale }) {
  const evidence = agentEvidenceSummaries(agent, locale);
  return (
    <div className={styles.evidenceList}>
      {evidence.map((item) => (
        <dl className={styles.descriptorMeta} key={item.key}>
          <div>
            <dt>{t('agentSurfaceKinds', locale)}</dt>
            <dd>{item.surface}</dd>
          </div>
          <div>
            <dt>{t('agentEvidenceVersion', locale)}</dt>
            <dd>{item.version}</dd>
          </div>
          <div>
            <dt>{t('agentPlatformScope', locale)}</dt>
            <dd>{item.platforms}</dd>
          </div>
          <div>
            <dt>{t('agentEvidenceGrade', locale)}</dt>
            <dd>{item.grade}</dd>
          </div>
          <div>
            <dt>{t('agentEvidenceContract', locale)}</dt>
            <dd>{item.contractVersion ?? t('agentNoConnectorContract', locale)}</dd>
          </div>
          {item.limitations.length === 0 ? null : (
            <div>
              <dt>{t('agentPlatformLimits', locale)}</dt>
              <dd>{item.limitations.join(' · ')}</dd>
            </div>
          )}
        </dl>
      ))}
    </div>
  );
}

function CatalogOnlyAgentCard({ agent, locale }: { agent: AgentListEntry; locale: Locale }) {
  return (
    <li className={styles.agentCard}>
      <header className={styles.agentHeader}>
        <div>
          <div className={styles.agentTitleRow}>
            <h2>{agent.displayName}</h2>
          </div>
          <AgentDescriptorMeta agent={agent} locale={locale} />
        </div>
        <StatusBadge tone="limited">{t('agentCatalogUnavailable', locale)}</StatusBadge>
      </header>
    </li>
  );
}

export default function AgentsPage({ eyebrow, title, displayTitle }: { eyebrow: string; title: string; displayTitle: string }) {
  const location = useLocation();
  const navigate = useNavigate();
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
  const providerAgents = session.agents.filter(hasAgentProvider);
  const expected = providerAgents.filter((agent) => agent.provider.preference === 'enabled').length;
  const connected = providerAgents.filter((agent) => agent.provider.observed.state === 'CONNECTED').length;
  const tab = new URLSearchParams(location.search).get('tab') === 'runs' ? 'runs' : 'connections';
  const runAuthorityRevision = sessionCacheRevision(session, 'hive');
  const selectTab = (nextTab: 'connections' | 'runs') => {
    const search = new URLSearchParams(location.search);
    if (nextTab === 'runs') search.set('tab', 'runs');
    else search.delete('tab');
    for (const key of ['inspect', 'runId', 'agentId', 'issueId', 'activityId', 'sourceId', 'operationId', 'cognitionId', 'evidenceSpanId']) search.delete(key);
    void navigate({ pathname: location.pathname, search: search.toString() }, { replace: false });
  };

  return (
    <div className={primitives.pageStack} data-page-stack>
      <PageHeader
        eyebrow={eyebrow}
        title={title}
        displayTitle={displayTitle}
        description={t('agentsDescription', locale)}
        action={
          tab === 'connections' ? (
            <button type="button" disabled={busy} onClick={runReprobe}>
              {t('agentsReprobe', locale)}
            </button>
          ) : undefined
        }
      />
      <div className={styles.pageTabs} role="tablist" aria-label={sharedT('agentsTitle', locale)}>
        <button type="button" role="tab" aria-selected={tab === 'connections'} onClick={() => selectTab('connections')}>
          {t('agentsAccessTab', locale)}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'runs'} onClick={() => selectTab('runs')}>
          {t('agentsRunsTab', locale)}
        </button>
      </div>
      {tab === 'runs' ? (
        <AgentRunsView
          locale={locale}
          authorityRevision={runAuthorityRevision}
          agents={providerAgents.map((agent) => ({ id: agent.provider.agentRegistrationId, name: agent.displayName }))}
        />
      ) : (
        <>
          {reprobeError === null ? null : <p role="alert">{commandErrorText(reprobeError, locale)}</p>}
          <section className={styles.summary} aria-label={sharedT('agentsTitle', locale)}>
            <div>
              <span>{t('agentsDetectedSummary', locale)}</span>
              <strong>{providerAgents.length}</strong>
            </div>
            <div>
              <span>{t('agentsExpectedSummary', locale)}</span>
              <strong>{expected}</strong>
            </div>
            <div>
              <span>{t('agentsObservedSummary', locale)}</span>
              <strong>{connected}</strong>
            </div>
          </section>
          {session.agents.length === 0 ? (
            <section className={primitives.surfaceCard}>
              <p>{t('agentsEmpty', locale)}</p>
            </section>
          ) : (
            <ul className={styles.agentList} aria-label={t('agentsListLabel', locale)}>
              {session.agents.map((agent) =>
                hasAgentProvider(agent) ? (
                  <AgentCard
                    key={agent.provider.agentRegistrationId}
                    agent={agent}
                    locale={locale}
                    busy={busy}
                    dataUses={session.dataUses}
                    failure={agentFailure?.agentRegistrationId === agent.provider.agentRegistrationId ? agentFailure.error : null}
                    runCommand={(command) => runAgentCommand(agent.provider.agentRegistrationId, command)}
                  />
                ) : (
                  <CatalogOnlyAgentCard key={agent.agentType} agent={agent} locale={locale} />
                ),
              )}
            </ul>
          )}
          <p className={styles.boundaryNote}>{t('agentPreferenceHint', locale)}</p>
        </>
      )}
    </div>
  );
}
