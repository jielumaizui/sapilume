// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { EvolutionEvaluationDetailResponseSchema } from '@sapilume/core/control-center/evolution-contract';
import { capabilityClient } from '../api/capability-client';
import { evolutionClient } from '../api/evolution-client';
import { evolutionText } from '../i18n/evolution';
import { EvaluationDetail } from './ImprovementEvaluationDetail';

it('submits one explicit capability activation with the displayed slot and UC revisions', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const candidateId = crypto.randomUUID(),
    capabilityId = crypto.randomUUID(),
    evaluationId = crypto.randomUUID();
  const activate = vi.spyOn(capabilityClient, 'activate').mockResolvedValue({ candidateId, capabilityId, evaluationId, slotRevision: 8, ucChoiceRevision: 12 });
  const behaviorActivate = vi.spyOn(evolutionClient, 'activate');
  const detail = EvolutionEvaluationDetailResponseSchema.parse({
    evaluation: {
      evaluationId,
      target: 'TASK_CAPABILITY_V1',
      state: 'PASS',
      mode: 'OFFLINE',
      intent: 'NEW_CANDIDATE',
      candidateId,
      baselineCandidateId: null,
      revision: 4,
      validityGeneration: 1,
      validUntilMs: Date.now() + 60_000,
      createdAtMs: 1,
      result: { state: 'QUALIFIED' },
      bundle: null,
      baselineBundle: null,
      baselineBudgetPercent: null,
      usage: { attempts: 0, knownInputTokens: 0, knownOutputTokens: 0, unknownUsage: 0 },
      unitCounts: { training: 8, verification: 20, unavailableOutput: 0 },
    },
    capability: {
      candidateId,
      capabilityId,
      evaluationId,
      title: 'Aligned comparison',
      problemClass: 'CHANGE_EXPLANATION_V1',
      applicability: { requiredInputs: ['Before and after'], conditions: ['Comparable windows'], exclusions: ['Unsupported units'] },
      slotRevision: 7,
      ucChoiceRevision: 11,
      active: false,
      usable: false,
      canActivate: true,
      validUntilMs: Date.now() + 60_000,
    },
    units: [],
    nextOrdinal: null,
    reliability: { state: 'INSUFFICIENT', sampleCount: 0, bins: null },
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const render = async () =>
    act(async () =>
      root.render(
        <EvaluationDetail
          detail={detail}
          drafts={{}}
          setDrafts={() => undefined}
          busy={false}
          detailPaging={false}
          loadMoreUnits={async () => undefined}
          overview={null}
          mutate={async (operation) => {
            await operation();
            return true;
          }}
          label={(key) => evolutionText(key, 'en')}
          stateLabel={(state) => state}
          locale="en"
        />,
      ),
    );
  try {
    await render();
    expect(container.textContent).toContain('Comparable windows');
    expect(container.textContent).toContain('Unsupported units');
    const button = Array.from(container.querySelectorAll('button')).find((item) => item.textContent === 'Enable this capability')!;
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    expect(activate).toHaveBeenCalledOnce();
    expect(activate).toHaveBeenCalledWith(candidateId, { commandId: expect.any(String), evaluationId, expectedSlotRevision: 7, expectedUcChoiceRevision: 11 });
    expect(behaviorActivate).not.toHaveBeenCalled();
    detail.capability!.canActivate = false;
    await render();
    expect(Array.from(container.querySelectorAll('button')).find((item) => item.textContent === 'Enable this capability')!.disabled).toBe(true);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  }
});
