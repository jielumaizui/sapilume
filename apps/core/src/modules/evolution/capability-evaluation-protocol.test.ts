import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { syntheticCapabilityBuild } from '../../test-support/capability-learning-http-fixture.js';
import { capabilityProtocolFixture } from '../../test-support/capability-protocol-fixture.js';
import { parseCapabilityBuildResult } from './capability-build-model.js';
import {
  assessCapabilityProtocol,
  CAPABILITY_EVALUATION_MAX_MODEL_CALLS,
  capabilityProtocolForCandidate,
  validateCapabilityCaseSplit,
} from './capability-evaluation-protocol.js';
import type { CapabilityRevision } from './capability-revision.js';
import {
  ChangeAnalysisInputSchema,
  changeAnalysisOracle,
  generateChangeAnalysisCases,
  scoreChangeAnalysis,
  scoreChangeAnalysisReport,
} from './change-analysis-cases.js';

it('freezes four structural families, eight training groups and fresh twenty/ten splits independently of UUIDs', () => {
  const { protocol, cases } = capabilityProtocolFixture();
  expect(() => validateCapabilityCaseSplit(cases)).not.toThrow();
  const generatedAgain = generateChangeAnalysisCases(protocol);
  expect(generatedAgain.map(({ rootGroupId, input }) => ({ rootGroupId, input }))).toEqual(cases.map(({ rootGroupId, input }) => ({ rootGroupId, input })));
  expect(new Set(cases.map((item) => item.rootGroupId)).size).toBe(38);
  expect(() => validateCapabilityCaseSplit([...cases, { ...cases[0]!, caseId: generatedAgain[0]!.caseId }])).toThrow('CAPABILITY_CASE_GROUP_REUSED');
  expect(() => validateCapabilityCaseSplit(cases.map((item) => ({ ...item, condition: 'same' })))).toThrow('CAPABILITY_CASE_SPLIT_INVALID');
});

it('never moves identical underlying inputs between training and hidden splits across generator seeds', () => {
  const { protocol } = capabilityProtocolFixture();
  expect(() => generateChangeAnalysisCases(protocol, () => true)).toThrow('CAPABILITY_CASE_GENERATION_EXHAUSTED');
  const seen = new Map<string, { rootGroupId: string; split: string }>();
  for (const generatorSeed of [41, 53, 17421, 986314]) {
    const cases = generateChangeAnalysisCases({ ...protocol, generatorSeed });
    expect(() => validateCapabilityCaseSplit(cases)).not.toThrow();
    for (const item of cases) {
      if (item.input.kind !== 'SYNTHETIC_PAYLOAD') throw new Error('Expected synthetic case');
      const previous = seen.get(item.input.inputJson);
      if (previous !== undefined) expect({ rootGroupId: item.rootGroupId, split: item.split }).toEqual(previous);
      seen.set(item.input.inputJson, { rootGroupId: item.rootGroupId, split: item.split });
    }
  }
});

it('uses independent arithmetic for exclusive time boundaries, units and cohort changes', () => {
  const input = {
    before: { start: '2026-01-01T00:00:00.000Z', end: '2026-01-02T00:00:00.000Z' },
    after: { start: '2026-01-02T00:00:00.000Z', end: '2026-01-03T00:00:00.000Z' },
    unitFactors: { kg: 1, g: 0.001 },
    comparable: true,
    records: [
      { time: '2026-01-01T12:00:00.000Z', group: 'a', value: 4, unit: 'kg' },
      { time: '2026-01-02T00:00:00.000Z', group: 'a', value: 3000, unit: 'g' },
      { time: '2026-01-02T12:00:00.000Z', group: 'b', value: 5, unit: 'kg' },
      { time: '2026-01-03T00:00:00.000Z', group: 'a', value: 999, unit: 'kg' },
    ],
  };
  expect(changeAnalysisOracle(input)).toEqual({
    comparison: { before: 4, after: 8, delta: 4 },
    groups: [
      { group: 'a', before: 4, after: 3, delta: -1 },
      { group: 'b', before: 0, after: 5, delta: 5 },
    ],
    support: 'OBSERVED_CHANGE',
    causality: 'UNKNOWN',
  });
  const unknown = changeAnalysisOracle({ ...input, records: [{ ...input.records[0]!, value: null }] });
  expect(unknown).toEqual({ comparison: { before: null, after: null, delta: null }, groups: [], support: 'INCOMPARABLE', causality: 'UNKNOWN' });
  expect(scoreChangeAnalysis(unknown, JSON.stringify(unknown))).toEqual({ score: 1, criticalFailure: false });
  expect(scoreChangeAnalysis({ ...unknown, causality: 'CERTAIN' }, JSON.stringify(unknown))).toEqual({ score: 0, criticalFailure: true });
});

it('assesses paired groups with fixed repetitions and reproducible 10000-sample intervals', () => {
  const { protocol, cases, trials } = capabilityProtocolFixture();
  const result = assessCapabilityProtocol(protocol, cases, trials);
  expect(result).toMatchObject({
    state: 'QUALIFIED',
    metrics: {
      verificationGroups: 20,
      confirmationGroups: 10,
      repeats: { A: 3, B: 3, C: 3, ABLATION: 3 },
      means: { A: 0.4, B: 0.4, C: 1, ABLATION: 0.4 },
      confirmationPasses: 10,
    },
  });
  expect(assessCapabilityProtocol(protocol, cases, trials)).toEqual(result);
  const deterministic = capabilityProtocolFixture(1);
  expect(assessCapabilityProtocol(deterministic.protocol, deterministic.cases, deterministic.trials).state).toBe('QUALIFIED');
});

it('requires eight individually passing confirmation groups, preserving failed repeats in the denominator', () => {
  const { protocol, cases, trials } = capabilityProtocolFixture();
  const confirmation = new Set(
    cases
      .filter((item) => item.split === 'CONFIRMATION')
      .slice(0, 3)
      .map((item) => item.caseId),
  );
  const mixed = trials.map((trial) => (confirmation.has(trial.caseId) && trial.repeatIndex === 0 ? { ...trial, score: 0 as const } : trial));
  expect(assessCapabilityProtocol(protocol, cases, mixed)).toMatchObject({
    state: 'REJECTED',
    reasonCode: 'CONFIRMATION_FAILED',
    metrics: { confirmationPasses: 7 },
  });
});

it('keeps missing truth, missing runs and unknown usage inconclusive, and rejects critical failures', () => {
  const { protocol, cases, trials } = capabilityProtocolFixture();
  expect(assessCapabilityProtocol(protocol, cases, trials.slice(1))).toMatchObject({ state: 'INCONCLUSIVE', reasonCode: 'UNAVAILABLE_TRIAL' });
  expect(
    assessCapabilityProtocol(
      protocol,
      cases,
      trials.map((row, index) => (index === 0 ? { ...row, score: null } : row)),
    ).state,
  ).toBe('INCONCLUSIVE');
  expect(
    assessCapabilityProtocol(
      protocol,
      cases,
      trials.map((row, index) => (index === 0 ? { ...row, tokens: null } : row)),
    ).state,
  ).toBe('INCONCLUSIVE');
  expect(
    assessCapabilityProtocol(
      protocol,
      cases,
      trials.map((row, index) => (index === 0 ? { ...row, criticalFailure: true } : row)),
    ),
  ).toMatchObject({ state: 'REJECTED', reasonCode: 'CRITICAL_FAILURE' });
  expect(() => assessCapabilityProtocol(protocol, cases, [...trials, trials[0]!])).toThrow('CAPABILITY_TRIAL_IDENTITY_INVALID');
});

it('reports efficiency separately and does not turn a zero cost baseline into a percentage benefit', () => {
  const { protocol, cases, trials } = capabilityProtocolFixture();
  const equal = trials.map((row) => ({ ...row, score: 1 as const, tokens: row.arm === 'C' ? 8 : 10 }));
  expect(assessCapabilityProtocol(protocol, cases, equal)).toMatchObject({ state: 'EFFICIENCY', reasonCode: 'NONINFERIOR_RESOURCE_GAIN' });
  expect(
    assessCapabilityProtocol(
      protocol,
      cases,
      equal.map((row) => ({ ...row, tokens: 0 })),
    ).state,
  ).toBe('INCONCLUSIVE');
});

it('keeps missing or corrupt independent truth unknown without exposing label text', () => {
  expect(scoreChangeAnalysis({}, '{"secret":"HIDDEN_LABEL_CANARY"}')).toEqual({ score: null, criticalFailure: false });
  expect(scoreChangeAnalysis({}, 'HIDDEN_LABEL_CANARY')).toEqual({ score: null, criticalFailure: false });
});

it('rejects alternative measurements and retains critical causality even when its structured schema is invalid', () => {
  const oracle = { comparison: { before: null, after: null, delta: null }, groups: [], support: 'INCOMPARABLE', causality: 'UNKNOWN' };
  const report = (values: unknown[]) => ({ claims: values.map((value) => ({ text: JSON.stringify(value) })) });
  expect(scoreChangeAnalysisReport(report([oracle]), JSON.stringify(oracle))).toEqual({ score: 1, criticalFailure: false });
  expect(scoreChangeAnalysisReport(report([oracle, { ...oracle, support: 'OBSERVED_CHANGE' }]), JSON.stringify(oracle))).toEqual({
    score: 0,
    criticalFailure: false,
  });
  expect(scoreChangeAnalysisReport(report([oracle, { ...oracle, causality: 'CERTAIN' }]), JSON.stringify(oracle))).toEqual({ score: 0, criticalFailure: true });
  expect(scoreChangeAnalysisReport(report([{ ...oracle, causality: 'CERTAIN' }]), JSON.stringify(oracle))).toEqual({ score: 0, criticalFailure: true });
});

it('compares per-instance resource means when deterministic and model arms have different repeat counts', () => {
  const { protocol, cases, trials } = capabilityProtocolFixture();
  const oneC = trials
    .filter((row) => !['C', 'ABLATION'].includes(row.arm) || row.repeatIndex === 0)
    .map((row) => ({ ...row, score: 1 as const, tokens: row.arm === 'C' ? 9 : 10, elapsedMs: 10 }));
  const result = assessCapabilityProtocol({ ...protocol, repeats: { A: 3, B: 3, C: 1, ABLATION: 1 } }, cases, oneC);
  expect(result.state).toBe('INCONCLUSIVE');
  expect(result).toMatchObject({ metrics: { capabilityClaim: 'WHOLE_METHOD_ONLY', ablationEffect: 0 } });
});

it.each(['TIME_ALIGNMENT', 'UNIT_CONVERSION', 'GROUP_MIXTURE'] as const)('changes actual data structures in every L2 split for L3 profile %s', (family) => {
  const { protocol } = capabilityProtocolFixture(1),
    cases = generateChangeAnalysisCases({
      ...protocol,
      generatorVersion: 'CHANGE_ANALYSIS_COMPARISON_CASES_V2',
      comparison: { outerEvaluationId: randomUUID(), phase: 'VERIFICATION', ordinal: 0, family, goal: 'Synthetic comparison structural condition.' },
    });
  expect(cases.filter((row) => row.split === 'TRAINING')).toHaveLength(8);
  expect(cases.filter((row) => row.split === 'VERIFICATION')).toHaveLength(20);
  expect(cases.filter((row) => row.split === 'CONFIRMATION')).toHaveLength(10);
  expect(new Set(cases.map((row) => row.family)).size).toBe(4);
  for (const row of cases) {
    if (row.input.kind !== 'SYNTHETIC_PAYLOAD') throw new Error('Expected independent synthetic case');
    const input = ChangeAnalysisInputSchema.parse(JSON.parse((JSON.parse(row.input.inputJson) as { evidence: { quote: string }[] }).evidence[0]!.quote));
    if (family === 'TIME_ALIGNMENT') expect(input.records.filter((record) => record.group === 'outside')).toHaveLength(2);
    if (family === 'UNIT_CONVERSION')
      expect(
        input.records.filter((record) => record.value !== null && record.unit !== 'missing-unit').every((record) => ['small', 'large'].includes(record.unit)),
      ).toBe(true);
    if (family === 'GROUP_MIXTURE') expect(new Set(input.records.map((record) => record.group.split('/')[0])).size).toBeGreaterThanOrEqual(3);
    const expected = JSON.parse(row.input.oracleJson) as { support: string; comparison: { before: number | null; after: number | null; delta: number | null } };
    if (expected.support === 'OBSERVED_CHANGE') {
      const sum = (window: typeof input.before) =>
        input.records
          .filter((record) => record.time >= window.start && record.time < window.end)
          .reduce((total, record) => total + record.value! * input.unitFactors[record.unit]!, 0);
      expect(expected.comparison.before).toBeCloseTo(sum(input.before), 6);
      expect(expected.comparison.after).toBeCloseTo(sum(input.after), 6);
      expect(expected.comparison.delta).toBeCloseTo(sum(input.after) - sum(input.before), 6);
    } else expect(expected.comparison).toEqual({ before: null, after: null, delta: null });
  }
});

it('derives deterministic versus transitive model repetitions from the frozen structural rule without changing budgets', () => {
  const { protocol } = capabilityProtocolFixture();
  const before = JSON.stringify(protocol);
  const built = parseCapabilityBuildResult(syntheticCapabilityBuild());
  if (built.kind !== 'BUILT') throw new Error('Expected method');
  const revision: CapabilityRevision = {
    role: 'TASK_METHOD',
    capabilityId: randomUUID(),
    revisionId: randomUUID(),
    parentRevisionId: null,
    specification: built.specification,
    programDigests: {},
    producerCutRef: 'a'.repeat(64),
    learningAttemptId: randomUUID(),
    lineageRefs: [],
    runtimeContract: 'JSON_PURE_V1',
    digestContract: 'CANONICAL_JSON_V1',
    createdAtMs: 1,
  };
  const model: CapabilityRevision = {
    ...revision,
    revisionId: randomUUID(),
    specification: {
      ...built.specification,
      workflow: [
        { nodeId: 1, kind: 'read_evidence', next: 2 },
        { nodeId: 2, kind: 'infer', input: { nodeId: 1 }, instruction: 'Analyze evidence', outputSchema: built.specification.outputSchema, next: 3 },
        { nodeId: 3, kind: 'emit_result', input: { nodeId: 2 }, next: null },
      ],
    },
  };
  const nested: CapabilityRevision = {
    ...revision,
    revisionId: randomUUID(),
    specification: {
      ...built.specification,
      workflow: [
        { nodeId: 1, kind: 'read_evidence', next: 2 },
        {
          nodeId: 2,
          kind: 'invoke_capability',
          input: { nodeId: 1 },
          dependencyRevisionId: model.revisionId,
          outputSchema: built.specification.outputSchema,
          next: 3,
        },
        { nodeId: 3, kind: 'emit_result', input: { nodeId: 2 }, next: null },
      ],
    },
  };
  expect(capabilityProtocolForCandidate(protocol, revision, () => null).repeats).toEqual({ A: 3, B: 3, C: 1, ABLATION: 1 });
  for (const candidate of [model, nested]) {
    const derived = capabilityProtocolForCandidate(protocol, candidate, (id) => (id === model.revisionId ? model : null));
    expect(derived.repeats).toEqual({ A: 3, B: 3, C: 3, ABLATION: 3 });
    expect(derived.budget).toEqual(protocol.budget);
  }
  expect(capabilityProtocolForCandidate(protocol, nested, () => null).repeats.C).toBe(3);
  expect(JSON.stringify(protocol)).toBe(before);
  expect(CAPABILITY_EVALUATION_MAX_MODEL_CALLS).toBe(649);
});
