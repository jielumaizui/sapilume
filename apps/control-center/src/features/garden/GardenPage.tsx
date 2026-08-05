import { AGENT_CONNECTION_STATE_TEXT } from '@sapilume/core/agent-connection-contract';
import { routeForId } from '../../app/route-registry';
import { translate as t } from '../../i18n';
import { useUiPreferences } from '../../preferences/UiPreferencesProvider';
import { useSession } from '../../session/SessionProvider';
import { ProjectWorkspace } from '../projects/ProjectWorkspace';

const COGNITION_STAGES = [
  'cognitionStageSource',
  'cognitionStageUnderstand',
  'cognitionStageRefine',
  'cognitionStageShare',
] as const;

export default function GardenPage() {
  const { session } = useSession();
  const { resolvedTheme } = useUiPreferences();
  const locale = session?.userControl.locale ?? 'en';
  const route = routeForId('garden');

  if (session === null) {
    return null;
  }

  const needsAttention =
    session.diagnostics.failedJobs > 0 || session.needsAttention.length > 0;
  const codex = session.agents.find((agent) => agent.agentType === 'codex');
  const heroKeys =
    resolvedTheme === 'moon'
      ? (['gardenMoonLine1', 'gardenMoonLine2'] as const)
      : (['gardenDawnLine1', 'gardenDawnLine2'] as const);

  return (
    <div className="page-stack garden-page">
      <section className="garden-hero">
        <div className="garden-hero-copy">
          <p className="eyebrow">{route.title[locale]}</p>
          <h1>
            <span>{t(heroKeys[0], locale)}</span>
            <span>{t(heroKeys[1], locale)}</span>
          </h1>
          <p>{t('gardenWelcomeBody', locale)}</p>
        </div>
        <dl className="garden-status-grid">
          <div>
            <dt>{t('homeStatusTitle', locale)}</dt>
            <dd className={needsAttention ? 'status-attention' : 'status-healthy'}>
              {needsAttention
                ? t('statusNeedsAttention', locale)
                : t('statusHealthy', locale)}
            </dd>
          </div>
          <div>
            <dt>{t('agentsTitle', locale)}</dt>
            <dd>
              {codex === undefined
                ? t('agentPreferenceOff', locale)
                : AGENT_CONNECTION_STATE_TEXT[codex.observed.state][locale]}
            </dd>
          </div>
          <div>
            <dt>{t('needsAttentionTitle', locale)}</dt>
            <dd>
              {session.needsAttention.length === 0
                ? t('needsAttentionEmpty', locale)
                : String(session.needsAttention.length)}
            </dd>
          </div>
        </dl>
      </section>

      <section className="garden-flow" aria-labelledby="cognition-growth-heading">
        <header>
          <div>
            <p className="eyebrow">F0</p>
            <h2 id="cognition-growth-heading">{t('cognitionFlowTitle', locale)}</h2>
          </div>
          <p className="waiting-pill">{t('cognitionWaiting', locale)}</p>
        </header>
        <ol className="flower-stages">
          {COGNITION_STAGES.map((key, index) => (
            <li key={key}>
              <span className={`flower flower-${index + 1}`} aria-hidden="true">
              </span>
              <span>{t(key, locale)}</span>
            </li>
          ))}
        </ol>
      </section>

      <section className="surface-card" aria-labelledby="local-address-heading">
        <h2 id="local-address-heading">{t('homeAddressTitle', locale)}</h2>
        <p>
          <code>{session.controlCenterAddress}</code>
        </p>
        <p className="hint">{t('homeAddressHint', locale)}</p>
      </section>

      <ProjectWorkspace locale={locale} />
    </div>
  );
}
