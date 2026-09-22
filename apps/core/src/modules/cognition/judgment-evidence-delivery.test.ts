import { describe, expect, it } from 'vitest';
import { foldDeliveredDecisionSituations } from './judgment-evidence-delivery.js';

describe('delivered decision situations', () => {
  it('does not count inclusion and does not multiply a situation across retry, lineage, or render upgrade', () => {
    const facts = foldDeliveredDecisionSituations([
      { situationEvidenceKey: 'a', deliveredAtMs: 1, handoffReportId: null, renderPackId: null },
      { situationEvidenceKey: 'a', deliveredAtMs: 2, handoffReportId: 'handoff-one', renderPackId: null },
      { situationEvidenceKey: 'a', deliveredAtMs: 3, handoffReportId: 'handoff-retry', renderPackId: null },
      { situationEvidenceKey: 'b', deliveredAtMs: 4, handoffReportId: null, renderPackId: 'render-other' },
      { situationEvidenceKey: 'a', deliveredAtMs: 5, handoffReportId: null, renderPackId: 'render-upgrade' },
    ]);
    expect(facts).toEqual([
      {
        situationEvidenceKey: 'a',
        deliveredAtMs: 2,
        fidelity: 'RENDER_CONFIRMED',
        ownerFactRefs: ['AGENT_HANDOFF:handoff-one', 'AGENT_HANDOFF:handoff-retry', 'CONTEXT_RENDER:render-upgrade'],
      },
      { situationEvidenceKey: 'b', deliveredAtMs: 4, fidelity: 'RENDER_CONFIRMED', ownerFactRefs: ['CONTEXT_RENDER:render-other'] },
    ]);
  });
});
