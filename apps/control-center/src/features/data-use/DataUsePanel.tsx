import type { ControlCenterSession } from '@sapilume/core/control-center-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import management from '../../components/management-card.module.css';
import primitives from '../../components/primitives.module.css';
import { StatusBadge } from '../../components/StatusBadge';
import { translate as t } from '../../i18n';
import styles from './data-use.module.css';

const DATA_USE_PRESENTATION = {
  NEW_CONVERSATION_CAPTURE: {
    label: 'dataUseCapture',
    description: 'dataUseCaptureDescription',
  },
  CONTEXT_DELIVERY: {
    label: 'dataUseContext',
    description: 'dataUseContextDescription',
  },
} as const;

const BOUNDARIES = [
  ['boundaryAgentTitle', 'boundaryAgentBody'],
  ['boundaryDataTitle', 'boundaryDataBody'],
  ['boundaryRunTitle', 'boundaryRunBody'],
  ['boundaryDeleteTitle', 'boundaryDeleteBody'],
] as const;

export function DataUsePanel({
  dataUses,
  locale,
}: {
  dataUses: ControlCenterSession['dataUses'];
  locale: Locale;
}) {
  return (
    <>
      <section
        className={`${management.card} ${styles.permissionSection}`}
        aria-labelledby="data-uses-heading"
      >
        <div className={styles.sectionHeading}>
          <div>
            <p className={primitives.eyebrow}>F0</p>
            <h2 id="data-uses-heading">{t('dataUsesSectionTitle', locale)}</h2>
          </div>
          <StatusBadge tone="neutral">{t('dataUseReadOnly', locale)}</StatusBadge>
        </div>
        <ul className={styles.permissionGrid}>
          {dataUses.map((permission) => {
            const presentation = DATA_USE_PRESENTATION[permission.useKind];
            return (
              <li key={permission.useKind}>
                <div className={styles.permissionTitle}>
                  <h3>{t(presentation.label, locale)}</h3>
                  <StatusBadge tone={permission.state === 'granted' ? 'healthy' : 'neutral'}>
                    {permission.state === 'granted'
                      ? t('dataUseOn', locale)
                      : t('dataUseOff', locale)}
                  </StatusBadge>
                </div>
                <p>{t(presentation.description, locale)}</p>
              </li>
            );
          })}
        </ul>
        <p className={styles.permissionHint}>{t('dataUseHint', locale)}</p>
      </section>

      <section
        className={`${management.card} ${styles.boundarySection}`}
        aria-labelledby="boundaries-heading"
      >
        <h2 id="boundaries-heading">{t('dataBoundariesTitle', locale)}</h2>
        <div>
          {BOUNDARIES.map(([title, body], index) => (
            <article key={title}>
              <span>0{index + 1}</span>
              <h3>{t(title, locale)}</h3>
              <p>{t(body, locale)}</p>
            </article>
          ))}
        </div>
      </section>
    </>
  );
}
