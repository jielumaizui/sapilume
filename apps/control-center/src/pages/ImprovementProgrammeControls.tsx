import type { EvolutionOverviewResponse } from '@sapilume/core/control-center/evolution-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import type { Dispatch, SetStateAction } from 'react';
import { evolutionClient } from '../api/evolution-client';
import primitives from '../components/primitives.module.css';
import { StatusBadge } from '../components/StatusBadge';
import { evolutionReasonText, evolutionText } from '../i18n/evolution';
import styles from './improvements.module.css';

export function ImprovementProgrammeControls({
  overview,
  budget,
  setBudget,
  nudgeLimit,
  setNudgeLimit,
  busy,
  label,
  locale,
  mutate,
}: {
  overview: EvolutionOverviewResponse | null;
  budget: number;
  setBudget: Dispatch<SetStateAction<number>>;
  nudgeLimit: 'OFF' | 'QUIET' | 'NORMAL';
  setNudgeLimit: Dispatch<SetStateAction<'OFF' | 'QUIET' | 'NORMAL'>>;
  busy: boolean;
  label: (key: Parameters<typeof evolutionText>[0]) => string;
  locale: Locale;
  mutate: (operation: () => Promise<unknown>) => Promise<boolean>;
}) {
  const modeLabels =
    locale === 'zh'
      ? { ARRANGE_ONLY: '只整理', BOUNDED_AUTO: '有界自动', LEARNING_PAUSED: '暂停学习' }
      : { ARRANGE_ONLY: 'Arrange only', BOUNDED_AUTO: 'Bounded automatic', LEARNING_PAUSED: 'Learning paused' };
  return (
    <section className={primitives.surfaceCard} aria-labelledby="improvement-programme">
      <h2 id="improvement-programme">{label('programme')}</h2>
      {overview === null ? null : (
        <p>
          <StatusBadge tone={overview.canLearn ? 'healthy' : 'neutral'}>{modeLabels[overview.mode]}</StatusBadge>
        </p>
      )}
      <p className={primitives.hint}>{label('localOnly')}</p>
      {overview === null ? null : (
        <label className={styles.field}>
          <span>{label('nudgeLimit')}</span>
          <select value={nudgeLimit} disabled={busy} onChange={(event) => setNudgeLimit(event.target.value as typeof nudgeLimit)}>
            <option value="OFF">{label('nudgeOff')}</option>
            <option value="QUIET">{label('nudgeQuiet')}</option>
            <option value="NORMAL">{label('nudgeNormal')}</option>
          </select>
        </label>
      )}
      {overview !== null && nudgeLimit !== overview.nudgeLimit ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => void mutate(() => evolutionClient.configureNudgeLimit({ limit: nudgeLimit, expectedRevision: overview.nudgeLimitRevision }))}
        >
          {label('saveNudgeLimit')}
        </button>
      ) : null}
      {overview?.scanErrorCode ? (
        <div role="alert">
          {label('analysisPaused')} {evolutionReasonText(overview.scanErrorCode, locale)}{' '}
          <details>
            <summary>{locale === 'zh' ? '技术原因' : 'Technical reason'}</summary>
            <code>{overview.scanErrorCode}</code>
          </details>
        </div>
      ) : null}
      <label className={styles.field}>
        <span>{label('remoteBudget')}</span>
        <input type="number" min={0} max={20} value={budget} disabled={busy} onChange={(event) => setBudget(Number(event.target.value))} />
      </label>
      {overview === null ? null : (
        <div className={styles.actions}>
          {overview.canLearn && budget !== overview.remoteAttemptBudget ? (
            <button
              type="button"
              disabled={busy || !Number.isInteger(budget) || budget < 0 || budget > 20}
              onClick={() =>
                void mutate(() =>
                  evolutionClient.configure({
                    commandId: crypto.randomUUID(),
                    expectedRevision: overview.revision,
                    mode: overview.mode,
                    remoteAttemptBudget: budget,
                  }),
                )
              }
            >
              {label('saveBudget')}
            </button>
          ) : null}

          <label className={styles.field}>
            <span>{locale === 'zh' ? '自动程度' : 'Automatic work'}</span>
            <select
              value={overview.mode}
              disabled={busy || !Number.isInteger(budget) || budget < 0 || budget > 20}
              onChange={(event) => {
                const mode = event.target.value as EvolutionOverviewResponse['mode'];
                void mutate(() =>
                  evolutionClient.configure({
                    commandId: crypto.randomUUID(),
                    expectedRevision: overview.revision,
                    mode,
                    remoteAttemptBudget: budget,
                  }),
                );
              }}
            >
              <option value="ARRANGE_ONLY">{locale === 'zh' ? '只整理' : 'Arrange only'}</option>
              <option value="BOUNDED_AUTO">{locale === 'zh' ? '有界自动' : 'Bounded automatic'}</option>
              <option value="LEARNING_PAUSED">{locale === 'zh' ? '暂停学习，保留已有能力' : 'Pause learning, keep existing methods'}</option>
            </select>
          </label>
        </div>
      )}
    </section>
  );
}
