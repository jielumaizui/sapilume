import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { AnalysisResultSchema, interpretMethodAnalysis, readAnalysisResult, renderAgentAnalysis, serializeAnalysisResult } from './analysis-result.js';
import type { MethodOutputProvenance } from './method-output-provenance.js';

export const result = AnalysisResultSchema.parse({
  version: 'analysis-result-v1',
  problemId: randomUUID(),
  executionId: randomUUID(),
  methodRef: { kind: 'BUILTIN_BASELINE', version: 'BUILTIN_BASELINE_V1', digest: 'a'.repeat(64) },
  summary: '成本变了，但不能据此确认原因。',
  claims: [
    {
      kind: 'HYPOTHESIS',
      text: '价格变化可能影响成本；尚未验证。',
      evidenceRefs: ['span-1'],
      computationStepRef: null,
      conditions: ['只比较同口径的 2026-09-17 数据，不能跨版本推断。'],
    },
  ],
  counterEvidence: [{ evidenceRef: 'span-2', affectsClaimIndexes: [0] }],
  unresolved: [{ variable: '两个时间段是否采用同一口径', whyItMatters: '口径不同会改变下一步比较。', nextObservation: '查看口径版本。' }],
  limits: ['相关性不是因果证据。'],
  evidenceRefs: [
    { sourceId: 's1', sourceRevisionId: 'r1', evidenceSpanId: 'span-1' },
    { sourceId: 's2', sourceRevisionId: 'r2', evidenceSpanId: 'span-2' },
  ],
  methodResult: null,
});

it('delivers the same exact negation, time, counterevidence, uncertainty and references without another model call', () => {
  const restored = readAnalysisResult(serializeAnalysisResult(result, 16384));
  expect(restored).toEqual(result);
  const rendered = renderAgentAnalysis(restored!);
  expect(rendered.state).toBe('COMPLETE');
  expect(rendered.text).toMatch(/Counterevidence: .*"affectsClaimIndexes":\[0\].*"evidenceRef":"span-2"/u);
  for (const text of ['不能跨版本推断', '2026-09-17', 'span-2', '尚未验证', '查看口径版本', '相关性不是因果证据']) expect(rendered.text).toContain(text);
  expect(Buffer.byteLength(rendered.text, 'utf8')).toBeLessThanOrEqual(16384);
});

it('withholds conclusions when the critical conditions and negation exceed the real UTF-8 budget', () => {
  const rendered = renderAgentAnalysis(result, 256);
  expect(rendered.state).toBe('LIMITED');
  expect(rendered.text).not.toContain('价格变化');
  expect(rendered.text).toContain('No conclusions delivered');
  expect(Buffer.byteLength(rendered.text, 'utf8')).toBeLessThanOrEqual(256);
  expect(() => serializeAnalysisResult(result, 256)).toThrow('ACTION_RESULT_BUDGET_EXCEEDED');
});

it('rejects fabricated computation, foreign counterevidence and out-of-range claim attribution', () => {
  expect(AnalysisResultSchema.safeParse({ ...result, claims: [{ ...result.claims[0], kind: 'COMPUTED' }] }).success).toBe(false);
  expect(AnalysisResultSchema.safeParse({ ...result, counterEvidence: [{ evidenceRef: 'foreign', affectsClaimIndexes: [0] }] }).success).toBe(false);
  expect(AnalysisResultSchema.safeParse({ ...result, counterEvidence: [{ evidenceRef: 'span-2', affectsClaimIndexes: [1] }] }).success).toBe(false);
  expect(readAnalysisResult('Generated analysis — outcome unknown')).toBeNull();
  for (const invalid of [
    { ...result, claims: [{ ...result.claims[0], kind: 'COMPUTED' }] },
    { ...result, counterEvidence: [{ evidenceRef: 'foreign', affectsClaimIndexes: [0] }] },
    { ...result, counterEvidence: [{ evidenceRef: 'span-2', affectsClaimIndexes: [1] }] },
  ]) {
    expect(readAnalysisResult(JSON.stringify(invalid))).toBeNull();
  }
});

it.each([0, 31, 32])('keeps interpreted results valid with %i conditions and limits without changing the parsed Source', (length) => {
  const provenances: (MethodOutputProvenance | null)[] = [
    null,
    { kind: 'UNKNOWN', computationStepRef: null, unverifiedInferenceInput: false },
    { kind: 'HYPOTHESIS', computationStepRef: null, unverifiedInferenceInput: false },
    { kind: 'COMPUTED', computationStepRef: `${result.executionId}:2:1`, unverifiedInferenceInput: false },
    { kind: 'COMPUTED', computationStepRef: `${result.executionId}:2:1`, unverifiedInferenceInput: true },
  ];
  for (const count of [0, 1, 20]) {
    const historical = AnalysisResultSchema.parse({
      ...result,
      methodRef: { kind: 'LEARNED', capabilityRevisionId: randomUUID() },
      claims: Array.from({ length: count }, () => ({ ...result.claims[0], conditions: Array.from({ length }, (_, i) => `Condition ${i}`) })),
      counterEvidence: count === 0 ? [] : result.counterEvidence,
      limits: Array.from({ length }, (_, i) => `Limit ${i}`),
      methodResult: { output: { count: 1 }, view: { components: [{ kind: 'card', title: 'Count', fields: [{ label: 'Count', path: '/count' }] }] } },
    });
    const before = JSON.stringify(historical);
    for (const provenance of provenances) {
      const interpreted = interpretMethodAnalysis(historical, provenance);
      expect(AnalysisResultSchema.parse(interpreted)).toEqual(interpreted);
      expect(interpreted.counterEvidence).toEqual(historical.counterEvidence);
      expect(interpreted.evidenceRefs).toEqual(historical.evidenceRefs);
      expect(JSON.stringify(historical)).toBe(before);
    }
  }
});

it('preserves full historical conditions and limits instead of claiming computation when an inference qualification cannot fit', () => {
  const historical = AnalysisResultSchema.parse({
    ...result,
    methodRef: { kind: 'LEARNED', capabilityRevisionId: randomUUID() },
    claims: [
      {
        ...result.claims[0],
        kind: 'COMPUTED',
        computationStepRef: `${result.executionId}:3`,
        conditions: Array.from({ length: 32 }, (_, i) => `Original condition ${i}`),
      },
    ],
    limits: Array.from({ length: 32 }, (_, i) => `Original limit ${i}`),
    methodResult: { output: { count: 1 }, view: { components: [{ kind: 'card', title: 'Count', fields: [{ label: 'Count', path: '/count' }] }] } },
  });
  const bytes = serializeAnalysisResult(historical, 16384);
  const interpreted = interpretMethodAnalysis(historical, {
    kind: 'COMPUTED',
    computationStepRef: `${result.executionId}:3:1`,
    unverifiedInferenceInput: true,
  });
  expect(interpreted.claims[0]).toMatchObject({ kind: 'UNKNOWN', computationStepRef: null, conditions: historical.claims[0]!.conditions });
  expect(interpreted.limits).toEqual(historical.limits);
  expect(interpreted.counterEvidence).toEqual(historical.counterEvidence);
  expect(serializeAnalysisResult(historical, 16384)).toBe(bytes);
  expect(renderAgentAnalysis(interpreted).text).toContain('UNKNOWN:');
  expect(renderAgentAnalysis(interpreted, 256).text).toContain('No conclusions delivered');
  expect(interpretMethodAnalysis(result, null)).toBe(result);
});
