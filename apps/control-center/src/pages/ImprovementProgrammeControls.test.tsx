// @vitest-environment happy-dom

import { EvolutionOverviewResponseSchema } from '@sapilume/core/control-center/evolution-contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { evolutionClient } from '../api/evolution-client';
import { evolutionText } from '../i18n/evolution';
import { ImprovementProgrammeControls } from './ImprovementProgrammeControls';

it('submits the paused mode with the existing budget and programme revision', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const overview = EvolutionOverviewResponseSchema.parse({
    programmeId: 'programme',
    mode: 'BOUNDED_AUTO',
    canLearn: true,
    canUseValidated: true,
    revision: 9,
    commandGeneration: 3,
    remoteAttemptBudget: 8,
    signalCount: 0,
    scanFailures: 0,
    scanErrorCode: null,
    nudgeLimit: 'NORMAL',
    nudgeLimitRevision: 0,
    evaluationCounts: { total: 0, inProgress: 0, awaitingJudgment: 0, passed: 0 },
    activeTarget: null,
    routeRequalification: null,
    cognitionRetry: null,
    policy: null,
    shadow: null,
    nudge: null,
  });
  const configure = vi.spyOn(evolutionClient, 'configure').mockResolvedValue(overview);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const render = (paused: boolean) =>
    root.render(
      <ImprovementProgrammeControls
        overview={paused ? { ...overview, mode: 'LEARNING_PAUSED', canLearn: false } : overview}
        budget={8}
        setBudget={() => undefined}
        nudgeLimit="NORMAL"
        setNudgeLimit={() => undefined}
        busy={false}
        locale="en"
        label={(key) => evolutionText(key, 'en')}
        mutate={async (operation) => {
          await operation();
          return true;
        }}
      />,
    );
  try {
    await act(async () => render(false));
    const mode = [...container.querySelectorAll('select')].find((select) => select.querySelector('option[value="LEARNING_PAUSED"]'));
    if (mode === undefined) throw new Error('autonomy mode control missing');
    expect(mode.labels?.[0]?.textContent).toContain('Automatic work');
    expect([...mode.options].map((option) => option.value)).toEqual(['ARRANGE_ONLY', 'BOUNDED_AUTO', 'LEARNING_PAUSED']);
    await act(async () => {
      mode.value = 'LEARNING_PAUSED';
      mode.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(configure).toHaveBeenCalledExactlyOnceWith({
      commandId: expect.any(String),
      expectedRevision: 9,
      mode: 'LEARNING_PAUSED',
      remoteAttemptBudget: 8,
    });
    await act(async () => render(true));
    expect(mode.value).toBe('LEARNING_PAUSED');
    expect(container.textContent).toContain('Learning paused');
    expect(container.querySelector<HTMLInputElement>('input[type="number"]')?.value).toBe('8');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  }
});
