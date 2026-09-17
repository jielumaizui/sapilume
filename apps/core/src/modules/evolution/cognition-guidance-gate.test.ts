import { expect, it } from 'vitest';
import { assessGuidanceJudgments, type GuidanceJudgedUnit } from './cognition-guidance-gate.js';

const unit = (split: GuidanceJudgedUnit['split'], choice: GuidanceJudgedUnit['choice']): GuidanceJudgedUnit => ({ split, choice, leftArm: 'BASELINE' });

it('requires independent judged coverage and two wins in each split', () => {
  const passing = [
    ...Array.from({ length: 8 }, (_, index) => unit('TRAINING', index < 2 ? 'B' : 'TIE')),
    ...Array.from({ length: 4 }, (_, index) => unit('VERIFICATION', index < 2 ? 'B' : 'TIE')),
  ];
  expect(assessGuidanceJudgments(passing)).toMatchObject({ state: 'PASS', training: { win: 2 }, verification: { win: 2 } });
  expect(assessGuidanceJudgments([...passing.slice(0, -1), unit('VERIFICATION', 'A')])).toMatchObject({ state: 'FAIL', reasonCode: 'QUALITY_REGRESSION' });
  expect(assessGuidanceJudgments([...passing.slice(0, -1), unit('VERIFICATION', 'UNKNOWN')])).toMatchObject({
    state: 'INSUFFICIENT',
    verification: { judged: 3, unknown: 1 },
  });
});
