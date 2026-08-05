import { AGENT_CONNECTION_STATE_TEXT } from '@sapilume/core/agent-connection-contract';
import { translate as t } from '../../i18n';
import { useUiPreferences } from '../../preferences/UiPreferencesProvider';
import { useSession } from '../../session/SessionProvider';
import {
  deriveSystemHealth,
  SYSTEM_HEALTH_LABELS,
  SYSTEM_HEALTH_TONES,
} from '../../session/system-health';
import { GardenIllustration } from './GardenIllustration';
import { StatusBadge } from '../../components/StatusBadge';
import primitives from '../../components/primitives.module.css';
import styles from './garden.module.css';

const COGNITION_STAGES = [
  'cognitionStageSource',
  'cognitionStageUnderstand',
  'cognitionStageRefine',
  'cognitionStageShare',
] as const;

/** The Garden feature renders its own surfaces; page composition lives in pages/. */
export function GardenExperience({ eyebrow }: { eyebrow: string }) {
  const { session } = useSession();
  const { resolvedTheme } = useUiPreferences();
  const locale = session?.userControl.locale ?? 'en';

  if (session === null) {
    return null;
  }

  const health = deriveSystemHealth(session);
  const codex = session.agents.find((agent) => agent.agentType === 'codex');
  const heroKeys =
    resolvedTheme === 'moon'
      ? (['gardenMoonLine1', 'gardenMoonLine2'] as const)
      : (['gardenDawnLine1', 'gardenDawnLine2'] as const);

  return (
    <>
      <section className={`${primitives.surfaceCard} ${styles.hero}`}>
        <div className={styles.heroCopy}>
          <p className={primitives.eyebrow}>{eyebrow}</p>
          <h1 data-garden-hero>
            <span data-garden-hero-line>{t(heroKeys[0], locale)}</span>
            <span data-garden-hero-line>{t(heroKeys[1], locale)}</span>
          </h1>
          <p>{t('gardenWelcomeBody', locale)}</p>
        </div>
        <dl className={styles.statusGrid}>
          <div>
            <dt>{t('homeStatusTitle', locale)}</dt>
            <dd>
              <StatusBadge tone={SYSTEM_HEALTH_TONES[health]}>
                {t(SYSTEM_HEALTH_LABELS[health], locale)}
              </StatusBadge>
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

      <section className={`${primitives.surfaceCard} ${styles.flow}`} aria-labelledby="cognition-growth-heading">
        <header className={styles.flowHeader}>
          <div>
            <p className={primitives.eyebrow}>F0</p>
            <h2 id="cognition-growth-heading">{t('cognitionFlowTitle', locale)}</h2>
          </div>
          <p className={styles.waitingPill}>{t('cognitionWaiting', locale)}</p>
        </header>
        <GardenIllustration theme={resolvedTheme} />
        <ol className={styles.stageList}>
          {COGNITION_STAGES.map((key, index) => (
            <li key={key}>
              <small>0{index + 1}</small>
              <span>{t(key, locale)}</span>
            </li>
          ))}
        </ol>
      </section>

      <section className={primitives.surfaceCard} aria-labelledby="local-address-heading">
        <h2 id="local-address-heading">{t('homeAddressTitle', locale)}</h2>
        <p>
          <code>{session.controlCenterAddress}</code>
        </p>
        <p className={primitives.hint}>{t('homeAddressHint', locale)}</p>
      </section>

    </>
  );
}
