import { expect, it } from 'vitest';
import { EvolutionComparison } from './evolution-comparison.js';
import type { FrozenContextEvaluationUnit } from './evolution-evidence-contract.js';

it('requires the exact delivered frame Run before using a frozen Context pack', () => {
  const unit: FrozenContextEvaluationUnit = {
    unitId: 'unit',
    groupId: 'group',
    split: 'VERIFICATION',
    feedbackRefs: [],
    runIds: ['run-a'],
    packId: 'pack-a',
  };
  const owner = Object.assign(Object.create(EvolutionComparison.prototype), {
    context: {
      samePoolSourceRefs: () => ({ runId: 'run-b', expiresAtMs: 10, evidenceSources: [] }),
    },
  }) as {
    context: { samePoolSourceRefs(): { runId: string; expiresAtMs: number; evidenceSources: never[] } };
    contextUnitInput(unit: FrozenContextEvaluationUnit, programmeId: string): { state: string; reason?: string; packId?: string };
  };
  expect(owner.contextUnitInput(unit, 'programme')).toEqual({ state: 'INPUT_UNAVAILABLE', reason: 'PACK_FRAME_UNAVAILABLE' });
  Object.assign(owner.context, { samePoolSourceRefs: () => ({ runId: 'run-a', expiresAtMs: 10, evidenceSources: [] }) });
  expect(owner.contextUnitInput(unit, 'programme')).toMatchObject({ state: 'READY', packId: 'pack-a' });
});
