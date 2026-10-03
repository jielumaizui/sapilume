// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { evolutionClient } from '../api/evolution-client';
import { modelProfileClient } from '../api/model-profile-client';
import { evolutionText } from '../i18n/evolution';
import { EvaluationCreationActions } from './ImprovementEvaluationCreationActions';

vi.mock('./ControlledContextInputPicker', () => ({ ControlledContextInputPicker: () => null }));

it('creates a feedback evaluation and selects only a verified backup for a route evaluation', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const profiles = vi
    .spyOn(modelProfileClient, 'modelProfiles')
    .mockResolvedValue({ backups: [{ profileId: 'backup-b', modelId: 'model-b', state: 'verified' }] } as never);
  const create = vi.spyOn(evolutionClient, 'createEvaluation').mockResolvedValue({ evaluationId: 'evaluation-1' } as never);
  const onCreated = vi.fn();
  const mutate = vi.fn(async (operation: () => Promise<unknown>) => {
    await operation();
    return true;
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const button = (name: string) => {
    const found = [...container.querySelectorAll('button')].find((entry) => entry.textContent === name);
    if (found === undefined) throw new Error(`missing evaluation action: ${name}`);
    return found;
  };
  try {
    await act(async () =>
      root.render(
        <EvaluationCreationActions
          overview={{ canLearn: true, commandGeneration: 3, policy: { revision: 2, state: 'ACTIVE', activeCandidateId: null }, nudgeLimit: 'NORMAL' } as never}
          busy={false}
          label={(key) => evolutionText(key, 'en')}
          mutate={mutate}
          refreshEpoch={1}
          pendingCreate={{ current: null }}
          onCreated={onCreated}
        />,
      ),
    );
    expect(profiles).toHaveBeenCalledWith('LLM');
    await act(async () => button('Evaluate existing feedback').click());
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ intent: 'NEW_CANDIDATE', component: 'CONTEXT_SELECTION_V1', expectedCommandGeneration: 3, expectedBaselineRevision: 2 }),
    );
    expect(onCreated).toHaveBeenCalledWith('evaluation-1');
    const select = container.querySelector('select');
    if (select === null) throw new Error('verified backup selector missing');
    await act(async () => {
      select.value = 'backup-b';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const route = button('Compare and evaluate model route');
    expect(route.disabled).toBe(false);
    await act(async () => route.click());
    expect(create).toHaveBeenLastCalledWith(
      expect.objectContaining({ intent: 'NEW_CANDIDATE', component: 'SAPILUME_LLM_ROUTE_V1', profileId: 'backup-b', expectedBaselineRevision: 2 }),
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  }
});
