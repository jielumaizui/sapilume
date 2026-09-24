import { describe, expect, it } from 'vitest';
import { selectDeliveryHoldout, selectDeliveryTraining, type DeliveryFeedbackFact } from './decision-support-delivery.js';

const fact = (index: number, overrides: Partial<DeliveryFeedbackFact> = {}): DeliveryFeedbackFact => ({
  attributionId: `attribution-${index}`,
  sessionKey: `session-${index}`,
  standardRevisionId: index === 1 ? 'standard-b' : 'standard-a',
  standardCognitionId: index === 1 ? 'cognition-b' : 'cognition-a',
  signalId: `signal-${index}`,
  kind: 'REPORTS_USEFUL',
  policyEvaluationId: null,
  feedbackAtMs: 100 + index,
  ...overrides,
});

describe('decision-support delivery evidence split', () => {
  it('requires three independent sessions and two standards, never silence or a replay', () => {
    expect(selectDeliveryTraining([fact(0), fact(1, { sessionKey: 'session-0' }), fact(2)])).toBeNull();
    expect(selectDeliveryTraining([fact(0), fact(1, { standardCognitionId: 'cognition-a' }), fact(2)])).toBeNull();
    expect(selectDeliveryTraining([fact(0), fact(1), fact(2, { kind: 'RENDER_CONFIRMED' })])).toBeNull();
    expect(selectDeliveryTraining([fact(0), fact(1), fact(2)])?.map((item) => item.attributionId)).toEqual(['attribution-0', 'attribution-1', 'attribution-2']);
  });

  it('uses only later explicit feedback from a new session as holdout', () => {
    const training = selectDeliveryTraining([fact(0), fact(1), fact(2)])!;
    expect(selectDeliveryHoldout([fact(3, { feedbackAtMs: 102 })], training, 103, 'evaluation')).toBeNull();
    expect(selectDeliveryHoldout([fact(3, { sessionKey: 'session-0', feedbackAtMs: 104 })], training, 103, 'evaluation')).toBeNull();
    expect(selectDeliveryHoldout([fact(3, { signalId: 'signal-0', feedbackAtMs: 104 })], training, 103, 'evaluation')).toBeNull();
    expect(selectDeliveryHoldout([fact(3, { policyEvaluationId: 'evaluation', feedbackAtMs: 104 })], training, 103, 'evaluation')).toBeNull();
    expect(selectDeliveryHoldout([fact(3, { kind: 'RENDER_CONFIRMED', feedbackAtMs: 104 })], training, 103, 'evaluation')).toBeNull();
    expect(selectDeliveryHoldout([fact(3, { kind: 'REQUESTS_EARLIER', feedbackAtMs: 104 })], training, 103, 'evaluation')?.attributionId).toBe('attribution-3');
  });
});
