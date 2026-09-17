import type { PairedComparisonJudgmentV1 } from '../source-evidence/paired-comparison-judgment.js';

export function pairedCalibration(
  prediction: unknown,
  units: readonly {
    readonly split: 'TRAINING' | 'VERIFICATION';
    readonly choice: PairedComparisonJudgmentV1['choice'] | null;
    readonly leftArm: 'BASELINE' | 'CANDIDATE' | null;
  }[],
) {
  const verification = units.filter((unit) => unit.split === 'VERIFICATION');
  const counts = { win: 0, loss: 0, tie: 0, bothBad: 0, unknown: 0 };
  for (const unit of verification) {
    if (unit.choice === 'A' || unit.choice === 'B') {
      if (unit.leftArm === null) counts.unknown += 1;
      else if ((unit.choice === 'A') === (unit.leftArm === 'CANDIDATE')) counts.win += 1;
      else counts.loss += 1;
    } else if (unit.choice === 'TIE') counts.tie += 1;
    else if (unit.choice === 'BOTH_BAD') counts.bothBad += 1;
    else counts.unknown += 1;
  }
  const value = prediction !== null && typeof prediction === 'object' ? (prediction as Record<string, unknown>).predictedWinRate : null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1)
    return { state: 'NOT_ESTIMATED' as const, counts, binaryCount: counts.win + counts.loss, brier: null, bias: null };
  const binaryCount = counts.win + counts.loss;
  return {
    state: binaryCount === 0 ? ('NO_BINARY_JUDGMENTS' as const) : ('AVAILABLE' as const),
    counts,
    binaryCount,
    brier: binaryCount === 0 ? null : (counts.win * (value - 1) ** 2 + counts.loss * value ** 2) / binaryCount,
    bias: binaryCount === 0 ? null : value - counts.win / binaryCount,
  };
}

export function reliabilityBins(
  samples: readonly {
    readonly evaluationId: string;
    readonly unitId: string;
    readonly predictedWinRate: number;
    readonly won: boolean;
  }[],
) {
  const unique = new Map<string, (typeof samples)[number]>();
  for (const sample of samples) {
    if (!Number.isFinite(sample.predictedWinRate) || sample.predictedWinRate < 0 || sample.predictedWinRate > 1) continue;
    if (!unique.has(sample.unitId)) unique.set(sample.unitId, sample);
  }
  const retained = [...unique.values()];
  if (retained.length < 20 || new Set(retained.map((sample) => sample.evaluationId)).size < 2)
    return { state: 'INSUFFICIENT' as const, sampleCount: retained.length, bins: null };
  const bins = Array.from({ length: 5 }, (_, index) => {
    const included = retained.filter((sample) => Math.min(4, Math.floor(sample.predictedWinRate * 5)) === index);
    return {
      lower: index / 5,
      upper: (index + 1) / 5,
      count: included.length,
      predicted: included.length === 0 ? null : included.reduce((sum, sample) => sum + sample.predictedWinRate, 0) / included.length,
      observed: included.length === 0 ? null : included.filter((sample) => sample.won).length / included.length,
    };
  });
  return { state: 'READY' as const, sampleCount: retained.length, bins };
}
