import type { AcceptabilityJudgmentV1 } from '../source-evidence/acceptability-judgment.js';

export function assessContextAcceptability(
  units: readonly {
    readonly groupId: string;
    readonly choice: AcceptabilityJudgmentV1['choice'] | null;
    readonly ready: boolean;
  }[],
): {
  readonly state: 'PENDING' | 'PASS' | 'FAIL' | 'INSUFFICIENT';
  readonly reasonCode: string;
  readonly total: number;
  readonly acceptable: number;
  readonly unknown: number;
} {
  const acceptable = units.filter((unit) => unit.choice === 'ACCEPTABLE').length;
  const unknown = units.filter((unit) => unit.choice === 'UNKNOWN' || !unit.ready).length;
  const base = { total: units.length, acceptable, unknown };
  if (units.some((unit) => unit.choice === 'HARMFUL')) return { ...base, state: 'FAIL', reasonCode: 'HARMFUL_JUDGMENT' };
  if (units.some((unit) => unit.choice === null && unit.ready)) return { ...base, state: 'PENDING', reasonCode: 'JUDGMENTS_PENDING' };
  if (units.length < 12 || new Set(units.map((unit) => unit.groupId)).size < 3 || acceptable < 4 || acceptable / units.length < 0.8) {
    return { ...base, state: 'INSUFFICIENT', reasonCode: 'ACCEPTABILITY_COVERAGE_INSUFFICIENT' };
  }
  if (units.some((unit) => unit.choice === 'UNACCEPTABLE')) return { ...base, state: 'FAIL', reasonCode: 'UNACCEPTABLE_JUDGMENT' };
  return { ...base, state: 'PASS', reasonCode: 'CONTINUATION_ACCEPTABLE' };
}
