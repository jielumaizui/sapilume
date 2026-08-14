import type { Locale } from '@sapilume/core/user-control-contract';
import type { ModelProfileView } from '@sapilume/core/control-center/user-control-contract';
import { translate as t } from '../../i18n';
import styles from './settings.module.css';

/**
 * The EMBEDDING/RERANKER role card (P2-02A): the shared role-card surface
 * rendering the role's true stored state from the profiles overview —
 * unconfigured in this build (no consumer), never a fake control.
 */
export function ModelRoleUnavailableCard({ locale, role, profile }: {
  locale: Locale;
  role: 'EMBEDDING' | 'RERANKER';
  profile: ModelProfileView | null;
}) {
  return (
    <section
      className={`${styles.languageCard} ${styles.modelRoleCard}`}
      aria-labelledby={`model-role-${role.toLowerCase()}-heading`}
      data-testid={`model-role-${role.toLowerCase()}-unconfigured`}
    >
      <div className={styles.modelRoleBar} aria-hidden="true" />
      <div>
        <p>{t('settingsModelEyebrow', locale)}</p>
        <h2 id={`model-role-${role.toLowerCase()}-heading`}>
          <span className={styles.modelRoleName}>{role}</span>
        </h2>
        {profile === null ? (
          <p>{t('settingsModelRoleUnavailable', locale)}</p>
        ) : (
          <p>
            {t('settingsModelRoleUnavailable', locale)}
            {' · '}
            {t('settingsModelFacts', locale)
              .replace('{state}', profile.state)
              .replace('{destination}', `${profile.destination.host}:${profile.destination.port}`)
              .replace('{generation}', String(profile.generation))}
          </p>
        )}
      </div>
    </section>
  );
}
