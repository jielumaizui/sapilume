import type { RetryComparison } from './cognition-retry-comparison.js';
import type { cognitionRetryContinuationFact } from './cognition-retry-comparison.js';

export interface RetryEvaluatedUnit {
  readonly split: 'TRAINING' | 'VERIFICATION';
  readonly comparison: RetryComparison;
}

function count(units: readonly RetryEvaluatedUnit[], split: RetryEvaluatedUnit['split']) {
  const selected = units.filter((unit) => unit.split === split);
  const kinds = selected.map((unit) => unit.comparison.kind);
  const comparable = selected.filter((unit) => !['INPUT_UNAVAILABLE', 'CENSORED'].includes(unit.comparison.kind));
  const attempts = comparable.reduce(
    (totals, unit) => ({
      baseline: totals.baseline + unit.comparison.baselineAttempts!,
      candidate: totals.candidate + unit.comparison.candidateAttempts!,
      baselineLatencyMs: totals.baselineLatencyMs + unit.comparison.baselineLatencyMs!,
      candidateLatencyMs: totals.candidateLatencyMs + unit.comparison.candidateLatencyMs!,
    }),
    { baseline: 0, candidate: 0, baselineLatencyMs: 0, candidateLatencyMs: 0 },
  );
  return {
    total: selected.length,
    comparable: comparable.length,
    sameSuccess: kinds.filter((kind) => kind === 'SAME_SUCCESS').length,
    recoveryGain: kinds.filter((kind) => kind === 'RECOVERY_GAIN').length,
    recoveryLoss: kinds.filter((kind) => kind === 'RECOVERY_LOSS').length,
    remainedFailed: kinds.filter((kind) => kind === 'REMAINED_FAILED').length,
    censored: kinds.filter((kind) => kind === 'CENSORED').length,
    inputUnavailable: kinds.filter((kind) => kind === 'INPUT_UNAVAILABLE').length,
    ...attempts,
  };
}

export function assessCognitionRetryBudget(units: readonly RetryEvaluatedUnit[], baselineCap: number, candidateCap: number) {
  const training = count(units, 'TRAINING');
  const verification = count(units, 'VERIFICATION');
  const finish = (state: 'PASS' | 'FAIL' | 'INSUFFICIENT', reasonCode: string) => ({ state, reasonCode, training, verification });
  if (
    !Number.isInteger(baselineCap) ||
    !Number.isInteger(candidateCap) ||
    baselineCap < 1 ||
    baselineCap > 3 ||
    candidateCap < 1 ||
    candidateCap > 3 ||
    Math.abs(baselineCap - candidateCap) !== 1
  )
    return finish('FAIL', 'RETRY_CAP_INVALID');
  if (
    training.total < 8 ||
    verification.total < 5 ||
    training.sameSuccess < 4 ||
    verification.sameSuccess < 4 ||
    training.comparable / training.total < 0.8 ||
    verification.comparable / verification.total < 0.8 ||
    verification.recoveryGain + verification.recoveryLoss + verification.remainedFailed < 1
  )
    return finish('INSUFFICIENT', 'RETRY_EVIDENCE_INSUFFICIENT');
  if (training.recoveryLoss > 0 || verification.recoveryLoss > 0) return finish('FAIL', 'RECOVERY_LOSS');
  if (candidateCap > baselineCap) {
    return training.recoveryGain >= 2 && verification.recoveryGain >= 2 ? finish('PASS', 'RECOVERY_GAIN_OBSERVED') : finish('FAIL', 'RECOVERY_GAIN_NOT_PROVEN');
  }
  if (training.recoveryGain > 0 || verification.recoveryGain > 0) return finish('FAIL', 'RETRY_OUTCOME_CHANGED');
  const savesTenPercent = (bucket: typeof training) =>
    (bucket.baseline > 0 && bucket.candidate * 10 <= bucket.baseline * 9) ||
    (bucket.baselineLatencyMs > 0 && bucket.candidateLatencyMs * 10 <= bucket.baselineLatencyMs * 9);
  return savesTenPercent(training) && savesTenPercent(verification) ? finish('PASS', 'FAILED_RETRY_COST_REDUCED') : finish('FAIL', 'RETRY_COST_TARGET_NOT_MET');
}

export function assessCognitionRetryContinuation(facts: readonly ReturnType<typeof cognitionRetryContinuationFact>[]) {
  const complete = facts.filter((fact) => fact.kind !== 'INPUT_UNAVAILABLE').length;
  const successful = facts.filter((fact) => fact.kind === 'SUCCESS').length;
  const meaningful = facts.filter((fact) => fact.kind === 'FAILED' || fact.lateRecovery).length;
  const counts = { total: facts.length, complete, successful, meaningful };
  return facts.length >= 12 && complete / facts.length >= 0.8 && successful >= 4 && meaningful >= 1
    ? { ...counts, state: 'PASS' as const, reasonCode: 'CONTINUATION_ACCEPTABLE' }
    : { ...counts, state: 'INSUFFICIENT' as const, reasonCode: 'RETRY_CONTINUATION_EVIDENCE_INSUFFICIENT' };
}
