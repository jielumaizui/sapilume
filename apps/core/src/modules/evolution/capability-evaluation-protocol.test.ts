import { expect, it } from 'vitest';
import { capabilityProtocolFixture } from '../../test-support/capability-protocol-fixture.js';
import { assessCapabilityProtocol, validateCapabilityCaseSplit } from './capability-evaluation-protocol.js';
import { changeAnalysisOracle, generateChangeAnalysisCases, scoreChangeAnalysis, scoreChangeAnalysisReport } from './change-analysis-cases.js';

it('freezes four structural families, eight training groups and fresh twenty/ten splits independently of UUIDs', () => {
  const { protocol, cases } = capabilityProtocolFixture();
  expect(() => validateCapabilityCaseSplit(cases)).not.toThrow();
  const generatedAgain = generateChangeAnalysisCases(protocol);
  expect(generatedAgain.map(({ rootGroupId, input }) => ({ rootGroupId, input }))).toEqual(cases.map(({ rootGroupId, input }) => ({ rootGroupId, input })));
  expect(new Set(cases.map((item) => item.rootGroupId)).size).toBe(38);
  expect(() => validateCapabilityCaseSplit([...cases, { ...cases[0]!, caseId: generatedAgain[0]!.caseId }])).toThrow('CAPABILITY_CASE_GROUP_REUSED');
  expect(() => validateCapabilityCaseSplit(cases.map((item) => ({ ...item, condition: 'same' })))).toThrow('CAPABILITY_CASE_SPLIT_INVALID');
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
