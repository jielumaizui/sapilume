import { describe, expect, it } from 'vitest';
import { assessContextJudgments, type ContextJudgedUnit } from './context-evaluation-gate.js';

const units = (): ContextJudgedUnit[] =>
  Array.from({ length: 12 }, (_, index) => ({
    split: index < 8 ? 'TRAINING' : 'VERIFICATION',
    choice: 'TIE',
    leftArm: index % 2 === 0 ? 'BASELINE' : 'CANDIDATE',
    baselineChars: 100,
    candidateChars: 75,
  }));

describe('Context independent judgment gate', () => {
  it('uses the fixed split and real blind mapping for a resource improvement', () => {
    const sample = units();
    expect(assessContextJudgments(sample)).toMatchObject({ state: 'PASS', training: { total: 8 }, verification: { total: 4 } });
    sample[8] = { ...sample[8]!, choice: 'A' };
    expect(assessContextJudgments(sample)).toMatchObject({ state: 'FAIL', verification: { loss: 1 } });
  });

  it('keeps unknown and missing judgments in the denominator', () => {
    const sample = units();
    sample[11] = { ...sample[11]!, choice: 'UNKNOWN' };
    expect(assessContextJudgments(sample)).toMatchObject({ state: 'INSUFFICIENT', verification: { total: 4, judged: 3, unknown: 1 } });
    sample[11] = { ...sample[11]!, choice: null };
    expect(assessContextJudgments(sample).state).toBe('PENDING');
  });

  it('rejects a candidate that costs more on one judged unit despite an aggregate saving', () => {
    const sample = units();
    sample[0] = { ...sample[0]!, candidateChars: 101 };
    expect(assessContextJudgments(sample)).toMatchObject({ state: 'FAIL', reasonCode: 'RESOURCE_TARGET_NOT_MET' });
  });

  it('requires two independent wins in each split for a declared quality improvement', () => {
    const sample = units().map((unit) => ({ ...unit, candidateChars: 100 }));
    sample[0] = { ...sample[0]!, choice: 'B' };
    sample[1] = { ...sample[1]!, choice: 'A' };
    sample[8] = { ...sample[8]!, choice: 'B' };
    expect(assessContextJudgments(sample, 'QUALITY')).toMatchObject({ state: 'FAIL', reasonCode: 'QUALITY_TARGET_NOT_MET' });
    sample[9] = { ...sample[9]!, choice: 'A' };
    expect(assessContextJudgments(sample, 'QUALITY')).toMatchObject({ state: 'PASS', reasonCode: 'CONTEXT_QUALITY_IMPROVED' });
    expect(assessContextJudgments(sample, 'RESOURCE')).toMatchObject({ state: 'FAIL', reasonCode: 'RESOURCE_TARGET_NOT_MET' });
  });
});
