import type { AcceptabilityJudgmentV1 } from '../source-evidence/acceptability-judgment.js';

export function assessContextAcceptability(
  units: readonly {
    readonly groupId: string;
    readonly choice: AcceptabilityJudgmentV1['choice'] | null;
    readonly ready: boolean;
    readonly consumer?: 'CONTEXT' | 'CG_GUIDANCE' | 'CG_RETRY' | 'MODEL_ROUTE_INTERPRETATION' | 'MODEL_ROUTE_CONSOLIDATION' | 'MODEL_ROUTE_QA';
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
  if (units.some((unit) => unit.choice === 'UNACCEPTABLE')) return { ...base, state: 'FAIL', reasonCode: 'UNACCEPTABLE_JUDGMENT' };
  const consumers = new Set(units.map((unit) => unit.consumer ?? 'CONTEXT'));
  if (
    units.length < 12 ||
    new Set(units.map((unit) => unit.groupId)).size < 3 ||
    [...consumers].some((consumer) => {
      const subset = units.filter((unit) => (unit.consumer ?? 'CONTEXT') === consumer);
      return (
        subset.filter((unit) => unit.ready).length / subset.length < 0.8 ||
        subset.filter((unit) => unit.choice === 'ACCEPTABLE').length < 4 ||
        subset.some((unit) => unit.choice !== 'ACCEPTABLE')
      );
    })
  ) {
    return { ...base, state: 'INSUFFICIENT', reasonCode: 'ACCEPTABILITY_COVERAGE_INSUFFICIENT' };
  }
  return { ...base, state: 'PASS', reasonCode: 'CONTINUATION_ACCEPTABLE' };
}
