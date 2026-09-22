export interface DecisionSituationPresentation {
  readonly situationEvidenceKey: string;
  readonly deliveredAtMs: number;
  readonly handoffReportId: string | null;
  readonly renderPackId: string | null;
}

export interface DeliveredDecisionSituation {
  readonly situationEvidenceKey: string;
  readonly deliveredAtMs: number;
  readonly fidelity: 'HANDOFF_REPORTED' | 'RENDER_CONFIRMED';
  readonly ownerFactRefs: readonly string[];
}

/** Fold only canonical delivered facts. Request lineage and Pack inclusion do not vote. */
export function foldDeliveredDecisionSituations(facts: readonly DecisionSituationPresentation[]): readonly DeliveredDecisionSituation[] {
  const situations = new Map<string, DeliveredDecisionSituation>();
  for (const fact of facts) {
    if (fact.handoffReportId === null && fact.renderPackId === null) continue;
    const previous = situations.get(fact.situationEvidenceKey);
    const ownerFactRefs = [
      ...(previous?.ownerFactRefs ?? []),
      ...(fact.handoffReportId === null ? [] : [`AGENT_HANDOFF:${fact.handoffReportId}`]),
      ...(fact.renderPackId === null ? [] : [`CONTEXT_RENDER:${fact.renderPackId}`]),
    ];
    situations.set(fact.situationEvidenceKey, {
      situationEvidenceKey: fact.situationEvidenceKey,
      deliveredAtMs: Math.min(previous?.deliveredAtMs ?? Infinity, fact.deliveredAtMs),
      fidelity: fact.renderPackId !== null || previous?.fidelity === 'RENDER_CONFIRMED' ? 'RENDER_CONFIRMED' : 'HANDOFF_REPORTED',
      ownerFactRefs: [...new Set(ownerFactRefs)].sort(),
    });
  }
  return [...situations.values()].sort(
    (left, right) => left.deliveredAtMs - right.deliveredAtMs || left.situationEvidenceKey.localeCompare(right.situationEvidenceKey),
  );
}
