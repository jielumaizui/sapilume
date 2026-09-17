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
  return (
    <section className={primitives.surfaceCard} aria-labelledby="improvement-programme">
      <h2 id="improvement-programme">{label('programme')}</h2>
      {overview === null ? null : (
        <p>
          <StatusBadge tone={overview.enabled ? 'healthy' : 'neutral'}>{overview.enabled ? label('enabled') : label('disabled')}</StatusBadge>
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
          {overview.enabled && budget !== overview.remoteAttemptBudget ? (
            <button
              type="button"
              disabled={busy || !Number.isInteger(budget) || budget < 0 || budget > 20}
              onClick={() =>
                void mutate(() =>
                  evolutionClient.configure({
                    commandId: crypto.randomUUID(),
                    expectedRevision: overview.revision,
                    enabled: true,
                    remoteAttemptBudget: budget,
                  }),
                )
              }
            >
              {label('saveBudget')}
            </button>
          ) : null}
          <button
            type="button"
            disabled={busy || (!overview.enabled && (!Number.isInteger(budget) || budget < 0 || budget > 20))}
            onClick={() =>
              void mutate(() =>
                evolutionClient.configure({
                  commandId: crypto.randomUUID(),
                  expectedRevision: overview.revision,
                  enabled: !overview.enabled,
                  remoteAttemptBudget: overview.enabled ? 0 : budget,
                }),
              )
            }
          >
            {overview.enabled ? label('stop') : label('enable')}
          </button>
        </div>
      )}
    </section>
  );
}
