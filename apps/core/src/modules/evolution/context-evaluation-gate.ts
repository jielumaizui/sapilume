export type BlindChoice = 'A' | 'B' | 'TIE' | 'BOTH_BAD' | 'UNKNOWN';

export interface ContextExecutionCounts {
  readonly total: number;
  readonly trainingReady: number;
  readonly verificationReady: number;
  readonly inputUnavailable: number;
  readonly hardFailures: number;
  readonly invalidated: number;
}

export function assessContextExecution(
  counts: ContextExecutionCounts,
  intent: 'NEW_CANDIDATE' | 'RENEW_ACTIVE' | 'REQUALIFY_SUSPENDED',
  validUntilMs: number,
  nowMs: number,
): 'AWAITING_JUDGMENT' | 'FAIL' | 'INSUFFICIENT' | 'INVALIDATED' {
  const enough =
    intent === 'RENEW_ACTIVE'
      ? counts.verificationReady >= 4 && counts.verificationReady / Math.max(counts.total, 1) >= 0.8
      : counts.trainingReady >= 8 && counts.verificationReady >= 4 && (counts.trainingReady + counts.verificationReady) / Math.max(counts.total, 1) >= 0.8;
  return counts.invalidated > 0 || validUntilMs <= nowMs ? 'INVALIDATED' : counts.hardFailures > 0 ? 'FAIL' : enough ? 'AWAITING_JUDGMENT' : 'INSUFFICIENT';
}

export interface ContextJudgedUnit {
  readonly split: 'TRAINING' | 'VERIFICATION';
  readonly choice: BlindChoice | null;
  readonly leftArm: 'BASELINE' | 'CANDIDATE' | null;
  readonly baselineChars: number | null;
  readonly candidateChars: number | null;
}

export interface ContextGateCounts {
  readonly total: number;
  readonly judged: number;
  readonly win: number;
  readonly tie: number;
  readonly loss: number;
  readonly bothBad: number;
  readonly unknown: number;
  readonly baselineChars: number;
  readonly candidateChars: number;
}

export function assessContextJudgments(
  units: readonly ContextJudgedUnit[],
  objective: 'QUALITY' | 'RESOURCE' = 'RESOURCE',
): {
  readonly state: 'PENDING' | 'PASS' | 'FAIL' | 'INSUFFICIENT';
  readonly training: ContextGateCounts;
  readonly verification: ContextGateCounts;
  readonly reasonCode: string;
} {
  const count = (split: ContextJudgedUnit['split']): ContextGateCounts => {
    const subset = units.filter((unit) => unit.split === split);
    let judged = 0;
    let win = 0;
    let tie = 0;
    let loss = 0;
    let bothBad = 0;
    let unknown = 0;
    let baselineChars = 0;
    let candidateChars = 0;
    for (const unit of subset) {
      if (unit.choice === null) continue;
      if (unit.choice === 'UNKNOWN' || unit.leftArm === null || unit.baselineChars === null || unit.candidateChars === null) {
        unknown += 1;
        continue;
      }
      judged += 1;
      baselineChars += unit.baselineChars;
      candidateChars += unit.candidateChars;
      if (unit.choice === 'TIE') tie += 1;
      else if (unit.choice === 'BOTH_BAD') bothBad += 1;
      else if ((unit.choice === 'A') === (unit.leftArm === 'CANDIDATE')) win += 1;
      else loss += 1;
    }
    return { total: subset.length, judged, win, tie, loss, bothBad, unknown, baselineChars, candidateChars };
  };
  const training = count('TRAINING');
  const verification = count('VERIFICATION');
  if (units.some((unit) => unit.choice === null)) {
    return { state: 'PENDING', training, verification, reasonCode: 'JUDGMENTS_PENDING' };
  }
  if (
    training.total < 8 ||
    verification.total < 4 ||
    training.judged / training.total < 0.8 ||
    verification.judged / verification.total < 0.8 ||
    verification.judged < 4
  ) {
    return { state: 'INSUFFICIENT', training, verification, reasonCode: 'JUDGMENT_COVERAGE_INSUFFICIENT' };
  }
  if (training.loss > 0 || verification.loss > 0 || training.bothBad > 0 || verification.bothBad > 0) {
    return { state: 'FAIL', training, verification, reasonCode: 'QUALITY_REGRESSION' };
  }
  if (objective === 'QUALITY') {
    return training.win >= 2 && verification.win >= 2
      ? { state: 'PASS', training, verification, reasonCode: 'CONTEXT_QUALITY_IMPROVED' }
      : { state: 'FAIL', training, verification, reasonCode: 'QUALITY_TARGET_NOT_MET' };
  }
  if (
    training.baselineChars <= 0 ||
    verification.baselineChars <= 0 ||
    training.candidateChars > training.baselineChars * 0.9 ||
    verification.candidateChars > verification.baselineChars * 0.9 ||
    units.some((unit) => unit.choice !== 'UNKNOWN' && unit.candidateChars !== null && unit.baselineChars !== null && unit.candidateChars > unit.baselineChars)
  ) {
    return { state: 'FAIL', training, verification, reasonCode: 'RESOURCE_TARGET_NOT_MET' };
  }
  return { state: 'PASS', training, verification, reasonCode: 'CONTEXT_RESOURCE_IMPROVED' };
}
