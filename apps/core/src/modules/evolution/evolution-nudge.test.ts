import { expect, it } from 'vitest';
import { assessNudgeCandidate, assessNudgeRenewal, nudgeEvaluationValidityMs, nudgeIntervalMs, type NudgeFact } from './evolution-nudge.js';

function facts(mode: 'NORMAL' | 'QUIET', ratings: NudgeFact['rating'][]): NudgeFact[] {
  return ratings.map((rating, index) => ({
    presentationId: `presentation-${index}`,
    presentedAtMs: Date.UTC(2026, 0, 1 + index * (mode === 'QUIET' ? 14 : 7)),
    mode,
    rating,
  }));
}

it('requires two actual problem reports and a distinct explicit holdout preference in both directions', () => {
  expect(assessNudgeCandidate(facts('NORMAL', ['TOO_FREQUENT', 'TOO_FREQUENT', 'QUIET_BETTER']), 'NORMAL', 'QUIET').state).toBe('PASS');
  expect(assessNudgeCandidate(facts('QUIET', ['NORMAL_BETTER', 'NORMAL_BETTER', 'NORMAL_BETTER']), 'QUIET', 'NORMAL').state).toBe('PASS');
  expect(assessNudgeCandidate(facts('NORMAL', ['TOO_FREQUENT', 'TOO_FREQUENT', 'UNKNOWN']), 'NORMAL', 'QUIET').state).toBe('INSUFFICIENT');
  expect(assessNudgeCandidate(facts('NORMAL', ['USEFUL', 'TOO_FREQUENT', 'QUIET_BETTER']), 'NORMAL', 'QUIET').state).toBe('INSUFFICIENT');
  expect(assessNudgeCandidate(facts('NORMAL', ['TOO_FREQUENT', 'TOO_FREQUENT', 'BOTH_BAD']), 'NORMAL', 'QUIET').state).toBe('INSUFFICIENT');
});

it('renews only from three fresh explicit prompt reports including an independent mode preference', () => {
  expect(assessNudgeRenewal(facts('QUIET', ['USEFUL', 'USEFUL', 'QUIET_BETTER']), 'QUIET').state).toBe('PASS');
  expect(assessNudgeRenewal(facts('NORMAL', ['USEFUL', 'USEFUL', 'NORMAL_BETTER']), 'NORMAL').state).toBe('PASS');
  expect(assessNudgeRenewal(facts('QUIET', ['USEFUL', 'USEFUL', 'UNKNOWN']), 'QUIET').state).toBe('INSUFFICIENT');
  expect(assessNudgeRenewal(facts('QUIET', ['USEFUL', 'MISSED_NEEDED_PROMPT', 'QUIET_BETTER']), 'QUIET').state).toBe('FAIL');
});

it('does not count same-day duplicates or a sequence that violates the current mode', () => {
  const ordinary = facts('NORMAL', ['TOO_FREQUENT', 'TOO_FREQUENT', 'QUIET_BETTER']);
  expect(
    assessNudgeCandidate([{ ...ordinary[0]! }, { ...ordinary[1]!, presentedAtMs: ordinary[0]!.presentedAtMs }, ordinary[2]!], 'NORMAL', 'QUIET').state,
  ).toBe('INSUFFICIENT');
  expect(
    assessNudgeCandidate([ordinary[0]!, { ...ordinary[1]!, presentedAtMs: ordinary[0]!.presentedAtMs + 86_400_000 }, ordinary[2]!], 'NORMAL', 'QUIET').state,
  ).toBe('FAIL');
  expect(nudgeIntervalMs('NORMAL')).toBe(7 * 86_400_000);
  expect(nudgeIntervalMs('QUIET')).toBe(14 * 86_400_000);
  expect(nudgeEvaluationValidityMs('QUIET')).toBe(49 * 86_400_000);
  expect(nudgeEvaluationValidityMs('NORMAL')).toBe(30 * 86_400_000);
});
