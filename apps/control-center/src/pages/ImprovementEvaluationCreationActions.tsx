import type { EvolutionEvaluationCreateCommand, EvolutionOverviewResponse } from '@sapilume/core/control-center/evolution-contract';
import { useEffect, useRef, useState } from 'react';
import { evolutionClient } from '../api/evolution-client';
import { modelProfileClient } from '../api/model-profile-client';
import { evolutionText } from '../i18n/evolution';
import styles from './improvements.module.css';
import { ControlledContextInputPicker } from './ControlledContextInputPicker';

type EvaluationInputScope = Extract<EvolutionEvaluationCreateCommand, { component: 'CONTEXT_SELECTION_V1' }>['inputScope'];

function evaluationCreateCommand(
  overview: EvolutionOverviewResponse | null,
  intent: 'NEW_CANDIDATE' | 'RENEW_ACTIVE',
  inputScope: EvaluationInputScope = { kind: 'DISCOVERED' },
  component:
    | 'CONTEXT_SELECTION_V1'
    | 'COGNITION_GUIDANCE_V1'
    | 'COGNITION_RETRY_BUDGET_V1'
    | 'SAPILUME_LLM_ROUTE_V1'
    | 'IMPROVEMENT_NUDGE_V1' = 'CONTEXT_SELECTION_V1',
): EvolutionEvaluationCreateCommand | null {
  if (!overview?.canLearn || overview.policy === null) return null;
  const common = {
    commandId: crypto.randomUUID(),
    inputScope,
    expectedCommandGeneration: overview.commandGeneration,
    expectedBaselineRevision: overview.policy.revision,
  };
  if (intent === 'NEW_CANDIDATE') {
    if (component === 'SAPILUME_LLM_ROUTE_V1') return null;
    if (component !== 'CONTEXT_SELECTION_V1') return { ...common, intent, component, inputScope: { kind: 'DISCOVERED' } };
    return { ...common, intent, component };
  }
  const candidateId = overview.policy.activeCandidateId;
  if (component === 'SAPILUME_LLM_ROUTE_V1')
    return candidateId === null
      ? null
      : {
          commandId: common.commandId,
          expectedCommandGeneration: common.expectedCommandGeneration,
          expectedBaselineRevision: common.expectedBaselineRevision,
          intent,
          component,
          candidateId,
        };
  return candidateId === null ? null : { ...common, intent, candidateId, inputScope: { kind: 'DISCOVERED' } };
}

export function EvaluationCreationActions({
  overview,
  busy,
  label,
  mutate,
  refreshEpoch,
  pendingCreate,
  onCreated,
}: {
  overview: EvolutionOverviewResponse | null;
  busy: boolean;
  label: (key: Parameters<typeof evolutionText>[0]) => string;
  mutate: (operation: () => Promise<unknown>) => Promise<boolean>;
  refreshEpoch: number;
  pendingCreate: { current: { key: string; command: EvolutionEvaluationCreateCommand } | null };
  onCreated: (evaluationId: string) => void;
}) {
  const [routeProfileId, setRouteProfileId] = useState('');
  const [routeProfiles, setRouteProfiles] = useState<readonly { profileId: string; modelId: string; state: string }[]>([]);
  const [routeLoadError, setRouteLoadError] = useState(false);
  const refreshEpochRef = useRef(refreshEpoch);
  refreshEpochRef.current = refreshEpoch;
  useEffect(() => {
    let current = true;
    const requestEpoch = refreshEpoch;
    setRouteProfiles([]);
    setRouteLoadError(false);
    void modelProfileClient.modelProfiles('LLM').then(
      (profiles) => {
        if (current && refreshEpochRef.current === requestEpoch) setRouteProfiles(profiles.backups);
      },
      () => {
        if (current && refreshEpochRef.current === requestEpoch) setRouteLoadError(true);
      },
    );
    return () => {
      current = false;
    };
  }, [refreshEpoch]);

  const createEvaluation = (
    intent: 'NEW_CANDIDATE' | 'RENEW_ACTIVE',
    inputScope: EvaluationInputScope = { kind: 'DISCOVERED' },
    component:
      | 'CONTEXT_SELECTION_V1'
      | 'COGNITION_GUIDANCE_V1'
      | 'COGNITION_RETRY_BUDGET_V1'
      | 'SAPILUME_LLM_ROUTE_V1'
      | 'IMPROVEMENT_NUDGE_V1' = 'CONTEXT_SELECTION_V1',
  ) => {
    const requested = evaluationCreateCommand(overview, intent, inputScope, component);
    if (requested === null) return;
    const key = JSON.stringify([
      intent,
      component,
      requested.intent === 'RENEW_ACTIVE' ? requested.candidateId : null,
      requested.expectedCommandGeneration,
      requested.expectedBaselineRevision,
      inputScope,
    ]);
    const command = pendingCreate.current?.key === key ? pendingCreate.current.command : requested;
    pendingCreate.current = { key, command };
    void mutate(async () => {
      const result = await evolutionClient.createEvaluation(command);
      pendingCreate.current = null;
      onCreated(result.evaluationId);
    });
  };

  const createRouteEvaluation = (profileId: string) => {
    if (!overview?.canLearn || overview.policy === null) return;
    const requested: EvolutionEvaluationCreateCommand = {
      commandId: crypto.randomUUID(),
      intent: 'NEW_CANDIDATE',
      component: 'SAPILUME_LLM_ROUTE_V1',
      profileId,
      expectedCommandGeneration: overview.commandGeneration,
      expectedBaselineRevision: overview.policy.revision,
    };
    const key = JSON.stringify([requested.component, profileId, requested.expectedCommandGeneration, requested.expectedBaselineRevision]);
    const command = pendingCreate.current?.key === key ? pendingCreate.current.command : requested;
    pendingCreate.current = { key, command };
    void mutate(async () => {
      const result = await evolutionClient.createEvaluation(command);
      pendingCreate.current = null;
      onCreated(result.evaluationId);
    });
  };

  const reverifyApprovedRoute = (profileId: string, generation: number) => {
    void mutate(() => modelProfileClient.reverifyApprovedModelProfile({ profileId, expectedGeneration: generation }));
  };

  const requalifyRoute = (candidateId: string) => {
    if (!overview?.canLearn || overview.policy === null) return;
    const requested: EvolutionEvaluationCreateCommand = {
      commandId: crypto.randomUUID(),
      intent: 'REQUALIFY_SUSPENDED',
      component: 'SAPILUME_LLM_ROUTE_V1',
      candidateId,
      expectedCommandGeneration: overview.commandGeneration,
      expectedBaselineRevision: overview.policy.revision,
    };
    const key = JSON.stringify([requested.intent, candidateId, requested.expectedCommandGeneration, requested.expectedBaselineRevision]);
    const command = pendingCreate.current?.key === key ? pendingCreate.current.command : requested;
    pendingCreate.current = { key, command };
    void mutate(async () => {
      const result = await evolutionClient.createEvaluation(command);
      pendingCreate.current = null;
      onCreated(result.evaluationId);
    });
  };

  if (!overview?.canLearn || overview.policy === null) return null;
  return (
    <>
      {routeLoadError ? <p role="alert">{label('loadError')}</p> : null}
      <div className={styles.actions}>
        <button type="button" disabled={busy} onClick={() => createEvaluation('NEW_CANDIDATE')}>
          {label('createEvaluation')}
        </button>
        <button type="button" disabled={busy} onClick={() => createEvaluation('NEW_CANDIDATE', { kind: 'DISCOVERED' }, 'COGNITION_GUIDANCE_V1')}>
          {label('createGuidanceEvaluation')}
        </button>
        <button type="button" disabled={busy} onClick={() => createEvaluation('NEW_CANDIDATE', { kind: 'DISCOVERED' }, 'COGNITION_RETRY_BUDGET_V1')}>
          {label('createRetryEvaluation')}
        </button>
        <button
          type="button"
          disabled={busy || overview.nudgeLimit !== 'NORMAL'}
          onClick={() => createEvaluation('NEW_CANDIDATE', { kind: 'DISCOVERED' }, 'IMPROVEMENT_NUDGE_V1')}
        >
          {label('createNudgeEvaluation')}
        </button>
        {overview.policy.state === 'ACTIVE' && overview.policy.activeCandidateId !== null ? (
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              createEvaluation(
                'RENEW_ACTIVE',
                { kind: 'DISCOVERED' },
                overview.activeTarget === 'SAPILUME_LLM_ROUTE_V1' ? 'SAPILUME_LLM_ROUTE_V1' : 'CONTEXT_SELECTION_V1',
              )
            }
          >
            {label('createRenewal')}
          </button>
        ) : null}
        {routeProfiles.length > 0 ? (
          <>
            <label className={styles.field}>
              <span>{label('routeBackup')}</span>
              <select value={routeProfileId} onChange={(event) => setRouteProfileId(event.target.value)}>
                <option value="">{label('choosePrompt')}</option>
                {routeProfiles.map((profile) => (
                  <option key={profile.profileId} value={profile.profileId}>
                    {profile.modelId} · {profile.profileId}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              disabled={busy || !routeProfiles.some((profile) => profile.profileId === routeProfileId && profile.state === 'verified')}
              onClick={() => createRouteEvaluation(routeProfileId)}
            >
              {label('createRouteEvaluation')}
            </button>
          </>
        ) : null}
        {overview.routeRequalification !== null && overview.policy.activeCandidateId !== null ? (
          overview.routeRequalification.needsReverify ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => reverifyApprovedRoute(overview.routeRequalification!.profileId, overview.routeRequalification!.generation)}
            >
              {label('reverifyApprovedRoute')} · {overview.routeRequalification.modelId}
            </button>
          ) : (
            <button type="button" disabled={busy} onClick={() => requalifyRoute(overview.policy!.activeCandidateId!)}>
              {label('requalifyRoute')} · {overview.routeRequalification.modelId}
            </button>
          )
        ) : null}
      </div>
      <ControlledContextInputPicker busy={busy} label={label} onSelect={(scope) => createEvaluation('NEW_CANDIDATE', scope)} />
    </>
  );
}
