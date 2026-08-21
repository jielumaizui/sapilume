import type { ProviderAgentListEntry } from '@sapilume/core/agent-connection-contract';
import type { DataUseOverview } from '@sapilume/core/control-center/data-lifecycle-contract';
import { AGENT_CONNECTION_STATE_TEXT } from '@sapilume/core/agent-connection-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { StatusBadge } from '../../components/StatusBadge';
import inspector from '../../components/inspector-content.module.css';
import { translate as sharedT } from '../../i18n';
import { translateAgent as t } from '../../i18n/agents';
import primitives from '../../components/primitives.module.css';
import { agentAvailableVersion, agentEvidenceSummaries, agentGapCount, agentObservedTone, agentPermissionSummary, agentReason } from './agent-presentation';
import styles from './agents.module.css';

function availableVersion(agent: ProviderAgentListEntry, locale: Locale): string {
  return agentAvailableVersion(agent) ?? t('valueNotDetected', locale);
}

export function AgentInspectorContent({ agent, locale, dataUses }: { agent: ProviderAgentListEntry; locale: Locale; dataUses: readonly DataUseOverview[] }) {
  const { provider } = agent;
  const reason = agentReason(agent, locale);
  const stateText = AGENT_CONNECTION_STATE_TEXT[provider.observed.state][locale];
  const permission = agentPermissionSummary(dataUses, provider.agentRegistrationId);
  const gaps = agentGapCount(agent);
  const evidence = agentEvidenceSummaries(agent, locale);

  return (
    <div className={inspector.stack}>
      <section>
        <p className={primitives.eyebrow}>{t('agentExpectedConnection', locale)}</p>
        <StatusBadge tone={provider.preference === 'enabled' ? 'healthy' : 'neutral'}>
          {provider.preference === 'enabled' ? t('agentPreferenceOn', locale) : t('agentPreferenceOff', locale)}
        </StatusBadge>
        <p className={primitives.hint}>{t('agentPreferenceHint', locale)}</p>
      </section>
      <section>
        <p className={primitives.eyebrow}>{t('agentObservedConnection', locale)}</p>
        <StatusBadge tone={agentObservedTone(provider.observed.state)}>{stateText}</StatusBadge>
        {reason === null ? null : (
          <div className={styles.reasonBlock}>
            <strong>{reason.title}</strong>
            <p>{reason.impact}</p>
            <p>{reason.action}</p>
          </div>
        )}
      </section>
      <section>
        <p className={primitives.eyebrow}>{t('agentInstalledSurfaces', locale)}</p>
        <dl className={inspector.factList}>
          <div>
            <dt>{t('agentInstalledVersion', locale)}</dt>
            <dd>{availableVersion(agent, locale)}</dd>
          </div>
          {provider.observed.surfaces.map((surface) => (
            <div key={surface.surfaceId}>
              <dt>{surface.displayName}</dt>
              <dd>
                {surface.detected ? `${t('valueDetected', locale)}${surface.version === null ? '' : ` · ${surface.version}`}` : t('valueNotDetected', locale)}
              </dd>
            </div>
          ))}
          {provider.observed.integration === null ? null : (
            <>
              <div>
                <dt>{provider.observed.integration.displayName[locale]}</dt>
                <dd>
                  {provider.observed.integration.installed
                    ? `${t('valueInstalled', locale)}${provider.observed.integration.version === null ? '' : ` · ${provider.observed.integration.version}`}`
                    : t('valueNotInstalled', locale)}
                </dd>
              </div>
              <div>
                <dt>{provider.observed.integration.configurationName[locale]}</dt>
                <dd>{provider.observed.integration.configured ? t('valueConfigured', locale) : t('valueNotConfigured', locale)}</dd>
              </div>
            </>
          )}
        </dl>
      </section>
      <section>
        <p className={primitives.eyebrow}>{t('agentEvidenceGrade', locale)}</p>
        {evidence.map((item) => (
          <dl className={inspector.factList} key={item.key}>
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
            {item.limitations.length === 0 ? null : (
              <div>
                <dt>{t('agentPlatformLimits', locale)}</dt>
                <dd>{item.limitations.join(' · ')}</dd>
              </div>
            )}
          </dl>
        ))}
      </section>
      <section>
        <p className={primitives.eyebrow}>{t('agentPermissions', locale)}</p>
        <dl className={inspector.factList}>
          <div>
            <dt>{t('agentCapturePermission', locale)}</dt>
            <dd>{permission.capture ? t('valueGranted', locale) : t('valueNotGranted', locale)}</dd>
          </div>
          <div>
            <dt>{t('agentHistoryReadPermission', locale)}</dt>
            <dd>{permission.historyRead ? t('valueGranted', locale) : t('valueNotGranted', locale)}</dd>
          </div>
          <div>
            <dt>{t('agentContextPermission', locale)}</dt>
            <dd>{permission.contextDelivery ? t('valueGranted', locale) : t('valueNotGranted', locale)}</dd>
          </div>
          <div>
            <dt>{t('agentOpenGaps', locale)}</dt>
            <dd>{gaps}</dd>
          </div>
          <div>
            <dt>{t('agentRepair', locale)}</dt>
            <dd>{reason?.action ?? t('agentNoRepairNeeded', locale)}</dd>
          </div>
        </dl>
      </section>
      <section>
        <p className={primitives.eyebrow}>{sharedT('technicalDetailsTitle', locale)}</p>
        <code>{provider.agentRegistrationId}</code>
        <code>{`${provider.adapter.surfaceId} / v${provider.adapter.contractVersion}`}</code>
        {provider.observed.reason === null ? null : <code>{provider.observed.reason.code}</code>}
      </section>
    </div>
  );
}
