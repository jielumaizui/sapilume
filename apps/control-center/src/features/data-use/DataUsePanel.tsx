import { useState } from 'react';
import type { ControlCenterSession, DataUseOverview } from '@sapilume/core/control-center-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { commandErrorText } from '../../api/command-error';
import { controlCenterClient } from '../../api/control-center-client';
import management from '../../components/management-card.module.css';
import primitives from '../../components/primitives.module.css';
import { StatusBadge } from '../../components/StatusBadge';
import { translate as t } from '../../i18n';
import { useSession } from '../../session/SessionProvider';
import styles from './data-use.module.css';

const DATA_USE_PRESENTATION = {
  NEW_CONVERSATION_CAPTURE: {
    label: 'dataUseCapture',
    description: 'dataUseCaptureDescription',
    canToggle: true,
  },
  CONTEXT_DELIVERY: {
    label: 'dataUseContext',
    description: 'dataUseContextDescription',
    canToggle: true,
  },
  MANUAL_FILE_IMPORT: {
    label: 'dataUseManualFile',
    description: 'dataUseManualFileDescription',
    canToggle: false,
  },
  COGNITION_MODEL_PROCESSING: {
    label: 'dataUseModelProcessing',
    description: 'dataUseModelProcessingDescription',
    canToggle: false,
  },
} as const;

const BOUNDARIES = [
  ['boundaryAgentTitle', 'boundaryAgentBody'],
  ['boundaryDataTitle', 'boundaryDataBody'],
  ['boundaryRunTitle', 'boundaryRunBody'],
  ['boundaryDeleteTitle', 'boundaryDeleteBody'],
] as const;

function userWideGrant(overview: DataUseOverview) {
  return overview.grants.find(
    (grant) =>
      grant.projectId === null &&
      grant.agentRegistrationId === null &&
      grant.sourceId === null &&
      grant.operationId === null &&
      grant.providerId === null &&
      grant.processingLocation === null &&
      grant.profileGeneration === null,
  );
}

function isActive(overview: DataUseOverview): boolean {
  return userWideGrant(overview)?.state === 'active';
}

export function DataUsePanel({
  dataUses,
  locale,
}: {
  dataUses: ControlCenterSession['dataUses'];
  locale: Locale;
}) {
  const { replaceDataUses } = useSession();
  const [busyKind, setBusyKind] = useState<string | null>(null);
  const [error, setError] = useState<unknown | null>(null);

  const run = async (operation: () => Promise<readonly DataUseOverview[]>, useKind: string) => {
    setBusyKind(useKind);
    setError(null);
    try {
      replaceDataUses(await operation());
    } catch (failure) {
      setError(() => failure);
    } finally {
      setBusyKind(null);
    }
  };

  return (
    <>
      <section
        className={`${management.card} ${styles.permissionSection}`}
        aria-labelledby="data-uses-heading"
      >
        <div className={styles.sectionHeading}>
          <div>
            <p className={primitives.eyebrow}>F1</p>
            <h2 id="data-uses-heading">{t('dataUsesSectionTitle', locale)}</h2>
          </div>
          <StatusBadge tone="neutral">{t('dataUseDefaultDeny', locale)}</StatusBadge>
        </div>
        <ul className={styles.permissionGrid}>
          {dataUses.map((overview) => {
            const presentation = DATA_USE_PRESENTATION[overview.useKind];
            const wide = userWideGrant(overview);
            const active = isActive(overview);
            const scopedCount = overview.grants.filter(
              (grant) =>
                grant.state === 'active' &&
                (grant.projectId !== null ||
                  grant.agentRegistrationId !== null ||
                  grant.sourceId !== null ||
                  grant.operationId !== null ||
                  grant.providerId !== null),
            ).length;
            return (
              <li key={overview.useKind}>
                <div className={styles.permissionTitle}>
                  <h3>{t(presentation.label, locale)}</h3>
                  <StatusBadge tone={active ? 'healthy' : 'neutral'}>
                    {active ? t('dataUseOn', locale) : t('dataUseOff', locale)}
                  </StatusBadge>
                </div>
                <p>{t(presentation.description, locale)}</p>
                {presentation.canToggle ? (
                  <div>
                    <button
                      type="button"
                      disabled={busyKind !== null}
                      onClick={() =>
                        void run(
                          () =>
                            active && wide !== undefined
                              ? controlCenterClient.revokeDataUse(wide.permissionId)
                              : controlCenterClient.grantDataUse(overview.useKind),
                          overview.useKind,
                        )
                      }
                    >
                      {active ? t('dataUseTurnOff', locale) : t('dataUseTurnOn', locale)}
                    </button>
                    {error !== null && busyKind === null ? (
                      <p role="alert">{commandErrorText(error, locale)}</p>
                    ) : null}
                  </div>
                ) : (
                  <p className={styles.permissionHint}>
                    {overview.useKind === 'MANUAL_FILE_IMPORT'
                      ? t('dataUseManualFileHint', locale)
                      : t('dataUseModelProcessingHint', locale)}
                  </p>
                )}
                <details className={styles.technicalDetails}>
                  <summary>{t('technicalDetailsTitle', locale)}</summary>
                  <p>
                    {t('dataUseGenerationLabel', locale)} {overview.generation}
                    {scopedCount > 0
                      ? ` · ${t('dataUseScopedGrantsLabel', locale)} ${scopedCount}`
                      : ''}
                  </p>
                </details>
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
