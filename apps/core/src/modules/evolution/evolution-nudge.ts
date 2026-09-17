import type { NudgeFeedbackV1 } from '../source-evidence/nudge-feedback.js';

export type NudgeMode = 'NORMAL' | 'QUIET';
export interface NudgeFact {
  readonly presentationId: string;
  readonly presentedAtMs: number;
  readonly mode: NudgeMode;
  readonly rating: NudgeFeedbackV1['rating'];
}

export function nudgeIntervalMs(mode: NudgeMode): number {
  return (mode === 'QUIET' ? 14 : 7) * 86_400_000;
}

export function nudgeEvaluationValidityMs(mode: NudgeMode): number {
  return (mode === 'QUIET' ? 49 : 30) * 86_400_000;
}

export function assessNudgeCandidate(facts: readonly NudgeFact[], current: NudgeMode, proposed: NudgeMode) {
  if (
    facts.length !== 3 ||
    proposed === current ||
    facts.some((fact) => fact.mode !== current) ||
    new Set(facts.map((fact) => new Date(fact.presentedAtMs).toISOString().slice(0, 10))).size !== 3
  )
    return { state: 'INSUFFICIENT' as const, reasonCode: 'NUDGE_DISTINCT_PRESENTATIONS_REQUIRED' };
  const expectedProblem = current === 'NORMAL' ? 'TOO_FREQUENT' : 'NORMAL_BETTER';
  if (facts[0]!.rating !== expectedProblem || facts[1]!.rating !== expectedProblem)
    return { state: 'INSUFFICIENT' as const, reasonCode: 'NUDGE_REPEATED_PROBLEM_REQUIRED' };
  if (facts[2]!.rating !== (proposed === 'QUIET' ? 'QUIET_BETTER' : 'NORMAL_BETTER'))
    return { state: 'INSUFFICIENT' as const, reasonCode: 'NUDGE_INDEPENDENT_PREFERENCE_REQUIRED' };
  const ordered = [...facts].sort((left, right) => left.presentedAtMs - right.presentedAtMs);
  if (ordered.some((fact, index) => index > 0 && fact.presentedAtMs - ordered[index - 1]!.presentedAtMs < nudgeIntervalMs(current)))
    return { state: 'FAIL' as const, reasonCode: 'NUDGE_BASELINE_INTERVAL_VIOLATION' };
  return { state: 'PASS' as const, reasonCode: 'NUDGE_PRESENTATION_PREFERENCE_PASS', presentations: 3, training: 2, validation: 1 };
}

export function assessNudgeRenewal(facts: readonly NudgeFact[], mode: NudgeMode) {
  if (
    facts.length !== 3 ||
    facts.some((fact) => fact.mode !== mode) ||
    new Set(facts.map((fact) => new Date(fact.presentedAtMs).toISOString().slice(0, 10))).size !== 3
  )
    return { state: 'INSUFFICIENT' as const, reasonCode: 'NUDGE_RENEWAL_PRESENTATIONS_REQUIRED' };
  const preference = mode === 'QUIET' ? 'QUIET_BETTER' : 'NORMAL_BETTER';
  if (
    facts.some(
      (fact) =>
        fact.rating === 'MISSED_NEEDED_PROMPT' ||
        fact.rating === 'TOO_FREQUENT' ||
        fact.rating === 'BOTH_BAD' ||
        fact.rating === (mode === 'QUIET' ? 'NORMAL_BETTER' : 'QUIET_BETTER'),
    )
  )
    return { state: 'FAIL' as const, reasonCode: 'NUDGE_RENEWAL_NEGATIVE_FEEDBACK' };
  if (facts.some((fact) => fact.rating !== 'USEFUL' && fact.rating !== preference) || !facts.some((fact) => fact.rating === preference))
    return { state: 'INSUFFICIENT' as const, reasonCode: 'NUDGE_RENEWAL_INDEPENDENT_PREFERENCE_REQUIRED' };
  return { state: 'PASS' as const, reasonCode: 'CONTINUATION_ACCEPTABLE', presentations: 3 };
}
