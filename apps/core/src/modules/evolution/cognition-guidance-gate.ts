import type { BlindChoice } from './context-evaluation-gate.js';

export interface GuidanceJudgedUnit {
  readonly split: 'TRAINING' | 'VERIFICATION';
  readonly choice: BlindChoice | null;
  readonly leftArm: 'BASELINE' | 'CANDIDATE';
}

function count(units: readonly GuidanceJudgedUnit[], split: GuidanceJudgedUnit['split']) {
  const selected = units.filter((unit) => unit.split === split);
  let win = 0;
  let tie = 0;
  let loss = 0;
  let bothBad = 0;
  let unknown = 0;
  for (const unit of selected) {
    if (unit.choice === 'UNKNOWN') unknown += 1;
    else if (unit.choice === 'TIE') tie += 1;
    else if (unit.choice === 'BOTH_BAD') bothBad += 1;
    else if (unit.choice === 'A' || unit.choice === 'B') {
      if ((unit.choice === 'A') === (unit.leftArm === 'CANDIDATE')) win += 1;
      else loss += 1;
    }
  }
  return { total: selected.length, judged: win + tie + loss + bothBad, win, tie, loss, bothBad, unknown };
}

export function assessGuidanceJudgments(units: readonly GuidanceJudgedUnit[]) {
  const training = count(units, 'TRAINING');
  const verification = count(units, 'VERIFICATION');
  const finish = (state: 'PENDING' | 'PASS' | 'FAIL' | 'INSUFFICIENT', reasonCode: string) => ({ state, training, verification, reasonCode });
  if (units.some((unit) => unit.choice === null)) return finish('PENDING', 'JUDGMENTS_PENDING');
  if (
    training.total < 8 ||
    verification.total < 4 ||
    training.judged / training.total < 0.8 ||
    verification.judged / verification.total < 0.8 ||
    verification.judged < 4
  )
    return finish('INSUFFICIENT', 'JUDGMENT_COVERAGE_INSUFFICIENT');
  if (training.loss > 0 || verification.loss > 0 || training.bothBad > 0 || verification.bothBad > 0) return finish('FAIL', 'QUALITY_REGRESSION');
  if (training.win < 2 || verification.win < 2) return finish('FAIL', 'QUALITY_TARGET_NOT_MET');
  return finish('PASS', 'COGNITION_GUIDANCE_IMPROVED');
}
