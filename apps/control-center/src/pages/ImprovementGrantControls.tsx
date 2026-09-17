import { hasAgentProvider } from '@sapilume/core/agent-connection-contract';
import type { EvolutionOverviewResponse } from '@sapilume/core/control-center/evolution-contract';
import { useState } from 'react';
import { evolutionClient } from '../api/evolution-client';
import primitives from '../components/primitives.module.css';
import type { evolutionText } from '../i18n/evolution';
import { useSession } from '../session/SessionProvider';
import styles from './improvements.module.css';

type Label = (key: Parameters<typeof evolutionText>[0]) => string;

export function ImprovementGrantControls({
  overview,
  busy,
  label,
  mutate,
}: {
  overview: EvolutionOverviewResponse | null;
  busy: boolean;
  label: Label;
  mutate: (operation: () => Promise<unknown>) => Promise<boolean>;
}) {
  const { session } = useSession();
  const agents = session?.agents.filter(hasAgentProvider) ?? [];
  const [agentId, setAgentId] = useState('');
  const [sourceMode, setSourceMode] = useState<'EXACT' | 'ANY'>('EXACT');
  const [sourceId, setSourceId] = useState('');

  return (
    <section className={primitives.surfaceCard} aria-labelledby="improvement-grant">
      <h2 id="improvement-grant">{label('grantTitle')}</h2>
      <p className={primitives.hint}>{label('grantExplanation')}</p>
      <label className={styles.field}>
        <span>{label('grantAgent')}</span>
        <select value={agentId} onChange={(event) => setAgentId(event.target.value)}>
          <option value="">{label('choosePrompt')}</option>
          {agents.map((agent) => (
            <option key={agent.provider.agentRegistrationId} value={agent.provider.agentRegistrationId}>
              {agent.displayName}
            </option>
          ))}
        </select>
      </label>
      <div className={styles.radioGroup} role="group" aria-label={label('grantTitle')}>
        <label>
          <input type="radio" name="improvement-source-scope" checked={sourceMode === 'EXACT'} onChange={() => setSourceMode('EXACT')} /> {label('grantSource')}
        </label>
        <label>
          <input type="radio" name="improvement-source-scope" checked={sourceMode === 'ANY'} onChange={() => setSourceMode('ANY')} /> {label('grantAllSources')}
        </label>
      </div>
      {sourceMode === 'EXACT' ? (
        <label className={styles.field}>
          <span>{label('grantSourceId')}</span>
          <input value={sourceId} onChange={(event) => setSourceId(event.target.value)} />
        </label>
      ) : null}
      <button
        type="button"
        disabled={busy || overview?.programmeId === null || overview === null || agentId === '' || (sourceMode === 'EXACT' && sourceId.trim() === '')}
        onClick={() => {
          if (overview?.programmeId === null || overview === null) return;
          void mutate(() =>
            evolutionClient.grant({
              programmeId: overview.programmeId!,
              agentRegistrationId: agentId,
              sourceScope: sourceMode === 'ANY' ? { mode: 'ANY' } : { mode: 'EXACT', sourceId: sourceId.trim() },
            }),
          );
        }}
      >
        {label('grantAction')}
      </button>
    </section>
  );
}
