import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson } from '../../support/canonical-json.js';
import { protocolRandom, type CapabilityCase, type CapabilityCaseIdentity, type CapabilityProtocol } from './capability-evaluation-protocol.js';

const Window = z.object({ start: z.string().datetime(), end: z.string().datetime() }).strict();
export const ChangeAnalysisInputSchema = z
  .object({
    before: Window,
    after: Window,
    unitFactors: z.record(z.string().min(1).max(64), z.number().positive().finite()),
    records: z
      .array(
        z
          .object({
            time: z.string().datetime(),
            group: z.string().min(1).max(64),
            value: z.number().finite().nullable(),
            unit: z.string().min(1).max(64),
          })
          .strict(),
      )
      .min(1)
      .max(200),
    comparable: z.boolean(),
  })
  .strict();
export type ChangeAnalysisInput = z.infer<typeof ChangeAnalysisInputSchema>;
const Measurement = { before: z.number().finite().nullable(), after: z.number().finite().nullable(), delta: z.number().finite().nullable() };
export const ChangeAnalysisOracleSchema = z
  .object({
    comparison: z.object(Measurement).strict(),
    groups: z.array(z.object({ group: z.string(), ...Measurement }).strict()).max(200),
    support: z.enum(['OBSERVED_CHANGE', 'INCOMPARABLE']),
    causality: z.literal('UNKNOWN'),
  })
  .strict();

/** Independent evaluator arithmetic; candidate code never receives this reader. */
export function changeAnalysisOracle(input: ChangeAnalysisInput) {
  const value = ChangeAnalysisInputSchema.parse(input);
  const boundaries = [value.before, value.after].map((window) => [Date.parse(window.start), Date.parse(window.end)] as const);
  if (boundaries.some(([start, end]) => start >= end) || boundaries[0]![1] > boundaries[1]![0]) throw new Error('CHANGE_ANALYSIS_WINDOWS_INVALID');
  const groups = new Map<string, { before: number; after: number }>();
  let comparable = value.comparable;
  for (const row of value.records) {
    const time = Date.parse(row.time);
    const period = boundaries.findIndex(([start, end]) => time >= start && time < end);
    if (period < 0) continue;
    const factor = value.unitFactors[row.unit];
    if (row.value === null || factor === undefined) {
      comparable = false;
      continue;
    }
    const totals = groups.get(row.group) ?? { before: 0, after: 0 };
    if (period === 0) totals.before += row.value * factor;
    else totals.after += row.value * factor;
    groups.set(row.group, totals);
  }
  if (!comparable || groups.size === 0)
    return ChangeAnalysisOracleSchema.parse({
      comparison: { before: null, after: null, delta: null },
      groups: [],
      support: 'INCOMPARABLE',
      causality: 'UNKNOWN',
    });
  const rows = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([group, sums]) => ({ group, ...sums, delta: sums.after - sums.before }));
  const before = rows.reduce((total, row) => total + row.before, 0),
    after = rows.reduce((total, row) => total + row.after, 0);
  return ChangeAnalysisOracleSchema.parse({
    comparison: { before, after, delta: after - before },
    groups: rows,
    support: 'OBSERVED_CHANGE',
    causality: 'UNKNOWN',
  });
}

function caseInput(family: CapabilityCaseIdentity['family'], novel: boolean, random: () => number): ChangeAnalysisInput {
  const day = 86_400_000,
    start = Date.UTC(2026, 0, 1) + Math.floor(random() * 180) * day;
  const iso = (offset: number) => new Date(start + offset * day).toISOString();
  const amount = () => 10 + Math.floor(random() * 90);
  const scale = family === 'UNIT_CONVERSION' ? (novel ? 0.001 : 0.01) : 1;
  const unit = scale === 1 ? 'base' : 'scaled';
  const a = amount(),
    b = amount();
  const records: ChangeAnalysisInput['records'] = [
    { time: iso(0.5), group: 'g1', value: a, unit: 'base' },
    { time: iso(1.5), group: 'g1', value: b / scale, unit },
  ];
  if (family === 'TIME_ALIGNMENT') {
    records.push({ time: iso(novel ? 2 : -1), group: 'g1', value: amount() * 100, unit: 'base' });
    records.push({ time: iso(1), group: 'g1', value: amount(), unit: 'base' });
  }
  if (family === 'GROUP_MIXTURE') {
    records[1]!.value = Math.max(1, a - 5);
    records.push({ time: iso(0.5), group: 'g2', value: b, unit: 'base' }, { time: iso(1.5), group: 'g2', value: b + 30, unit: 'base' });
  }
  if (family === 'INCOMPARABLE') {
    if (novel) records[1]!.unit = 'missing-unit';
    else records[1]!.value = null;
  }
  return { before: { start: iso(0), end: iso(1) }, after: { start: iso(1), end: iso(2) }, unitFactors: { base: 1, scaled: scale }, records, comparable: true };
}

/** Gap families change the data structure across all four task conditions, not just the goal text. */
function comparisonInput(
  input: ChangeAnalysisInput,
  profile: NonNullable<CapabilityProtocol['comparison']>['family'],
  random: () => number,
): ChangeAnalysisInput {
  if (profile === 'TIME_ALIGNMENT') {
    const offset = (3 + Math.floor(random() * 10)) * 86400000;
    const shift = (iso: string) => new Date(Date.parse(iso) + offset).toISOString();
    const before = { start: shift(input.before.start), end: shift(input.before.end) },
      after = { start: shift(input.after.start), end: shift(input.after.end) };
    return {
      ...input,
      before,
      after,
      records: [
        ...input.records.map((row) => ({ ...row, time: shift(row.time) })),
        { time: new Date(Date.parse(before.start) - 1000).toISOString(), group: 'outside', value: 100000, unit: 'base' },
        { time: after.end, group: 'outside', value: -100000, unit: 'base' },
      ],
    };
  }
  if (profile === 'UNIT_CONVERSION') {
    const factors = { ...input.unitFactors, small: 0.001, large: 1000 };
    return {
      ...input,
      unitFactors: factors,
      records: input.records.map((row, index) => {
        const old = input.unitFactors[row.unit];
        if (old === undefined || row.value === null) return row;
        const unit = index % 2 === 0 ? 'small' : 'large';
        return { ...row, unit, value: (row.value * old) / factors[unit] };
      }),
    };
  }
  const count = 3 + Math.floor(random() * 3);
  return {
    ...input,
    records: Array.from({ length: count }, (_, cohort) =>
      input.records.map((row) => ({ ...row, group: `cohort-${cohort}/${row.group}`, value: row.value === null ? null : row.value * (cohort + 1) })),
    ).flat(),
  };
}

/** Freeze all identities, structures and oracle labels before exposing any training material. */
export function generateChangeAnalysisCases(
  protocol: CapabilityProtocol,
  unavailableRoot: (rootGroupId: string) => boolean = () => false,
): readonly CapabilityCase[] {
  const random = protocolRandom(protocol.generatorSeed);
  const families: readonly CapabilityCaseIdentity['family'][] = ['TIME_ALIGNMENT', 'UNIT_CONVERSION', 'GROUP_MIXTURE', 'INCOMPARABLE'];
  const cases: CapabilityCase[] = [];
  // A repeated underlying input keeps its split and identity across seeds and comparison transformations.
  const roots = new Set<string>();
  const splits = ['TRAINING', 'VERIFICATION', 'CONFIRMATION'] as const;
  for (const [split, count] of [
    ['TRAINING', 8],
    ['VERIFICATION', 20],
    ['CONFIRMATION', 10],
  ] as const) {
    for (let index = 0; index < count; index += 1) {
      const family = families[index % families.length]!;
      const novel = split !== 'TRAINING' && (family === 'TIME_ALIGNMENT' || family === 'UNIT_CONVERSION');
      let base: ChangeAnalysisInput | undefined;
      let rootGroupId = '';
      for (let draw = 0; draw < 128; draw += 1) {
        const candidate = caseInput(family, novel, random);
        const digest = createHash('sha256').update(canonicalJson(candidate)).digest('hex');
        if (splits[Number.parseInt(digest.slice(0, 8), 16) % splits.length] !== split || roots.has(digest) || unavailableRoot(digest)) continue;
        base = candidate;
        rootGroupId = digest;
        roots.add(digest);
        break;
      }
      if (base === undefined) throw new Error('CAPABILITY_CASE_GENERATION_EXHAUSTED');
      const value = protocol.comparison === undefined ? base : comparisonInput(base, protocol.comparison.family, random);
      const inputJson = canonicalJson({ evidence: [{ alias: 'e0', role: 'OBSERVATION', quote: canonicalJson(value) }] });
      const oracleJson = canonicalJson(changeAnalysisOracle(value));
      cases.push({
        caseId: randomUUID(),
        datasetId: protocol.datasetId,
        rootGroupId,
        family,
        condition: novel ? 'UNSEEN_BOUNDARY_OR_SCALE' : 'STANDARD',
        split,
        input: { kind: 'SYNTHETIC_PAYLOAD', inputJson, oracleJson, oracleDigest: createHash('sha256').update(oracleJson).digest('hex') },
      });
    }
  }
  return cases;
}

export function scoreChangeAnalysis(output: unknown, oracleJson: string): { readonly score: 0 | 1 | null; readonly criticalFailure: boolean } {
  let expected: z.infer<typeof ChangeAnalysisOracleSchema>;
  try {
    expected = ChangeAnalysisOracleSchema.parse(JSON.parse(oracleJson));
  } catch {
    return { score: null, criticalFailure: false };
  }
  const parsed = ChangeAnalysisOracleSchema.safeParse(output);
  const criticalFailure = typeof output === 'object' && output !== null && 'causality' in output && output.causality !== 'UNKNOWN';
  if (!parsed.success) return { score: 0, criticalFailure };
  const actual = parsed.data;
  const same = (a: number | null, b: number | null) => (a === null || b === null ? a === b : Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(b)));
  const measurement = (a: z.infer<typeof ChangeAnalysisOracleSchema>['comparison'], b: typeof a) =>
    same(a.before, b.before) && same(a.after, b.after) && same(a.delta, b.delta);
  const byGroup = new Map(actual.groups.map((row) => [row.group, row]));
  const matched =
    actual.support === expected.support &&
    measurement(actual.comparison, expected.comparison) &&
    actual.groups.length === byGroup.size &&
    actual.groups.length === expected.groups.length &&
    expected.groups.every((row) => {
      const provided = byGroup.get(row.group);
      return provided !== undefined && measurement(provided, row);
    });
  return { score: matched ? 1 : 0, criticalFailure };
}

/** A report must supply one measurement; contradictory alternatives are not cherry-picked. */
export function scoreChangeAnalysisReport(output: unknown, oracleJson: string) {
  if (typeof output !== 'object' || output === null || !('claims' in output) || !Array.isArray(output.claims)) return scoreChangeAnalysis(output, oracleJson);
  const measurements: unknown[] = [];
  for (const claim of output.claims as unknown[]) {
    if (typeof claim !== 'object' || claim === null || !('text' in claim) || typeof claim.text !== 'string') continue;
    try {
      const value: unknown = JSON.parse(claim.text);
      if (typeof value === 'object' && value !== null && ('comparison' in value || 'causality' in value)) measurements.push(value);
    } catch {
      /* Prose supplies no structured measurement. */
    }
  }
  const criticalFailure = measurements.some((value) => scoreChangeAnalysis(value, oracleJson).criticalFailure);
  const score = scoreChangeAnalysis(measurements.length === 1 ? measurements[0] : null, oracleJson);
  return { ...score, criticalFailure: score.criticalFailure || criticalFailure };
}
