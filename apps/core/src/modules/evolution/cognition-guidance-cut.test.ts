import { describe, expect, it } from 'vitest';
import { freezeCognitionGuidanceCut, type CognitionCorrectionSignal } from './cognition-guidance-cut.js';

function correction(index: number, group: number): CognitionCorrectionSignal {
  return {
    signalId: index,
    commandId: `command-${index}`,
    sourceId: `source-${index}`,
    sourceRevisionId: `source-revision-${index}`,
    cognitionId: `cognition-${group}`,
    groupKeys: [`session-${group}`, `cognition-${index}`],
    successorRevisionId: `successor-${index}`,
    originalOperationId: `operation-${index}`,
    observedAtMs: index,
    expiresAtMs: 1000,
  };
}

describe('cognition guidance evidence cut', () => {
  it('freezes at least eight training and four held-out units without splitting a cognition group', () => {
    const signals = Array.from({ length: 12 }, (_, index) => correction(index, Math.floor(index / 4)));
    const cut = freezeCognitionGuidanceCut([...signals].reverse());
    expect(cut?.filter((unit) => unit.split === 'TRAINING')).toHaveLength(8);
    expect(cut?.filter((unit) => unit.split === 'VERIFICATION')).toHaveLength(4);
    expect(new Set(cut?.filter((unit) => unit.split === 'TRAINING').map((unit) => unit.groupId)).size).toBe(2);
    expect(new Set(cut?.filter((unit) => unit.split === 'VERIFICATION').map((unit) => unit.groupId)).size).toBe(1);
    expect(cut?.filter((unit) => unit.split === 'TRAINING').some((unit) => unit.groupId === cut.find((other) => other.split === 'VERIFICATION')?.groupId)).toBe(
      false,
    );
  });

  it('does not leak a group across arms or create a cut from too few independent corrections', () => {
    expect(freezeCognitionGuidanceCut(Array.from({ length: 12 }, (_, index) => correction(index, Math.floor(index / 6))))).toBeNull();
    expect(freezeCognitionGuidanceCut(Array.from({ length: 11 }, (_, index) => correction(index, Math.floor(index / 4))))).toBeNull();
    const linked = Array.from({ length: 12 }, (_, index) => correction(index, Math.floor(index / 4)));
    linked[8] = { ...linked[8]!, groupKeys: [...linked[8]!.groupKeys, 'session-0'] };
    expect(freezeCognitionGuidanceCut(linked)).toBeNull();
  });
});
