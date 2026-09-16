import { describe, expect, it } from 'vitest';
import { freezeContextEvidenceCut, type ContextFeedbackFact } from './context-evidence-cut.js';

function fact(index: number, session: string, runIds = [`run-${index}`]): ContextFeedbackFact {
  return {
    sourceRef: `feedback-${index}`,
    sourceVersion: `revision-${index}`,
    runIds,
    sessionKeys: [session],
    observedAtMs: index,
    expiresAtMs: 1_000_000,
  };
}

describe('Context evidence cut', () => {
  it('collapses linked Run feedback and keeps connected sessions wholly on one side', () => {
    const facts = Array.from({ length: 16 }, (_, index) => fact(index, `session-${Math.floor(index / 4)}`));
    facts.push(fact(16, 'session-1', ['run-0', 'run-4']));
    const cut = freezeContextEvidenceCut(facts);
    expect(cut.state).toBe('READY');
    expect(cut.units).toHaveLength(15);
    const linked = cut.units.find((unit) => unit.runIds.includes('run-0'));
    expect(linked?.runIds).toEqual(['run-0', 'run-4']);
    expect(linked?.feedbackRefs).toHaveLength(3);
    for (const groupId of new Set(cut.units.map((unit) => unit.groupId))) {
      expect(new Set(cut.units.filter((unit) => unit.groupId === groupId).map((unit) => unit.split)).size).toBe(1);
    }
    expect(cut.units.filter((unit) => unit.split === 'TRAINING').length).toBeGreaterThanOrEqual(8);
    expect(cut.units.filter((unit) => unit.split === 'VERIFICATION').length).toBeGreaterThanOrEqual(4);
  });

  it('does not split a session merely to reach the verification minimum', () => {
    const facts = Array.from({ length: 12 }, (_, index) => fact(index, index < 9 ? 'large' : index < 11 ? 'small' : 'single'));
    expect(freezeContextEvidenceCut(facts).state).toBe('INSUFFICIENT');
  });

  it('keeps a shared Source revision family together across native sessions', () => {
    const facts = Array.from({ length: 12 }, (_, index) => fact(index, `session-${Math.floor(index / 4)}`));
    facts[0] = { ...facts[0]!, sessionKeys: ['session-0', 'source-family-a'] };
    facts[4] = { ...facts[4]!, sessionKeys: ['session-1', 'source-family-a'] };
    expect(freezeContextEvidenceCut(facts).state).toBe('INSUFFICIENT');
  });

  it('rejects a connected task that exceeds 100 Runs', () => {
    const facts = Array.from({ length: 6 }, (_, index) =>
      fact(index, 'shared-session', ['shared-run', ...Array.from({ length: 19 }, (_, offset) => `run-${index}-${offset}`)]),
    );
    expect(freezeContextEvidenceCut(facts)).toEqual({ state: 'COMPONENT_TOO_LARGE', units: [] });
  });
});
