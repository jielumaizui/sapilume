import { describe, expect, it } from 'vitest';
import { assessContextAcceptability } from './context-acceptability-gate.js';

const units = () =>
  Array.from({ length: 12 }, (_, index) => ({
    groupId: `session-${Math.floor(index / 4)}`,
    choice: 'ACCEPTABLE' as const,
    ready: true,
  }));

describe('Context renewal acceptability', () => {
  it('requires independent coverage and all known judgments to be acceptable', () => {
    expect(assessContextAcceptability(units())).toMatchObject({ state: 'PASS', reasonCode: 'CONTINUATION_ACCEPTABLE' });
    expect(assessContextAcceptability(units().map((unit, index) => (index < 3 ? { ...unit, choice: 'UNKNOWN' } : unit))).state).toBe('INSUFFICIENT');
    expect(assessContextAcceptability(units().map((unit, index) => (index === 0 ? { ...unit, choice: 'UNKNOWN' } : unit))).state).toBe('INSUFFICIENT');
    expect(assessContextAcceptability(units().map((unit, index) => (index === 0 ? { ...unit, choice: 'UNACCEPTABLE' } : unit))).state).toBe('FAIL');
    expect(assessContextAcceptability(units().map((unit, index) => (index === 0 ? { ...unit, choice: 'HARMFUL' } : unit))).state).toBe('FAIL');
    expect(assessContextAcceptability(units().map((unit, index) => (index === 0 ? { ...unit, choice: null } : unit))).state).toBe('PENDING');
  });
  it('requires each consumer in a mixed bundle to pass independently', () => {
    const context = units();
    const cognition = units().map((unit) => ({ ...unit, consumer: 'CG_GUIDANCE' as const }));
    expect(assessContextAcceptability([...context, ...cognition]).state).toBe('PASS');
    expect(
      assessContextAcceptability([...context, ...cognition.map((unit, index) => (index < 9 ? { ...unit, choice: 'UNKNOWN' as const } : unit))]).state,
    ).toBe('INSUFFICIENT');
  });
});
