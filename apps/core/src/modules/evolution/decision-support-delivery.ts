export type DeliveryPositiveSignal = 'REPORTS_USEFUL' | 'REQUESTS_EARLIER';

export interface DeliveryFeedbackFact {
  readonly attributionId: string;
  readonly sessionKey: string;
  readonly standardRevisionId: string;
  readonly standardCognitionId: string;
  readonly signalId: string;
  readonly kind: string;
  readonly policyEvaluationId: string | null;
  readonly feedbackAtMs: number;
}

export function selectDeliveryTraining(facts: readonly DeliveryFeedbackFact[]): readonly DeliveryFeedbackFact[] | null {
  const selected: DeliveryFeedbackFact[] = [];
  const sessions = new Set<string>();
  const standards = new Set<string>();
  const signals = new Set<string>();
  for (const fact of [...facts].sort((a, b) => a.feedbackAtMs - b.feedbackAtMs || a.attributionId.localeCompare(b.attributionId))) {
    if ((fact.kind !== 'REPORTS_USEFUL' && fact.kind !== 'REQUESTS_EARLIER') || sessions.has(fact.sessionKey) || signals.has(fact.signalId)) continue;
    selected.push(fact);
    sessions.add(fact.sessionKey);
    standards.add(fact.standardCognitionId);
    signals.add(fact.signalId);
    if (sessions.size >= 3 && standards.size >= 2 && signals.size >= 2) return selected;
  }
  return null;
}

export function selectDeliveryHoldout<T extends DeliveryFeedbackFact>(
  facts: readonly T[],
  training: readonly DeliveryFeedbackFact[],
  frozenAtMs: number,
  evaluationId: string,
): T | null {
  const trainingSessions = new Set(training.map((fact) => fact.sessionKey));
  const trainingSignals = new Set(training.map((fact) => fact.signalId));
  return (
    [...facts]
      .sort((a, b) => a.feedbackAtMs - b.feedbackAtMs || a.attributionId.localeCompare(b.attributionId))
      .find(
        (fact) =>
          (fact.kind === 'REPORTS_USEFUL' || fact.kind === 'REQUESTS_EARLIER') &&
          fact.feedbackAtMs > frozenAtMs &&
          fact.policyEvaluationId !== evaluationId &&
          !trainingSessions.has(fact.sessionKey) &&
          !trainingSignals.has(fact.signalId),
      ) ?? null
  );
}
