// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AnalysisResult } from '@sapilume/core/control-center/capability-contract';
import { AnalysisResultView } from './AnalysisResultView';
const inspect = vi.hoisted(() => vi.fn());
vi.mock('../../inspector/InspectorProvider', () => ({ useInspector: () => ({ openInspector: inspect }) }));
const result: AnalysisResult = {
  version: 'analysis-result-v1',
  problemId: crypto.randomUUID(),
  executionId: crypto.randomUUID(),
  methodRef: { kind: 'BUILTIN_BASELINE', version: 'BUILTIN_BASELINE_V2', digest: 'a'.repeat(64) },
  summary: '原因尚未确认。',
  claims: Array.from({ length: 4 }, (_, index) => ({
    kind: 'HYPOTHESIS',
    text: `解释 ${index + 1}`,
    evidenceRefs: ['span-1'],
    computationStepRef: null,
    conditions: index === 3 ? ['2026-09-17 之后仍不能将相关性解释为因果。'] : [],
  })),
  counterEvidence: [{ evidenceRef: 'span-2', affectsClaimIndexes: [0, 3] }],
  unresolved: [{ variable: '统计口径是否一致', whyItMatters: '这会改变下一步比较。', nextObservation: '核对口径版本。' }],
  limits: ['不能推出问题已解决。'],
  evidenceRefs: [
    { sourceId: 's1', sourceRevisionId: 'r1', evidenceSpanId: 'span-1' },
    { sourceId: 's2', sourceRevisionId: 'r2', evidenceSpanId: 'span-2' },
  ],
  methodResult: null,
};
let container: HTMLDivElement, root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  inspect.mockClear();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

it('shows three main claims while every material condition, counterexample and unknown remains visible', async () => {
  await act(async () => root.render(<AnalysisResultView result={result} locale="zh" />));
  expect(container.querySelectorAll('ol > li')).toHaveLength(3);
  for (const text of ['原因尚未确认', '待验证解释', '2026-09-17', '不能将相关性解释为因果', '统计口径是否一致', '核对口径版本', '不能推出问题已解决'])
    expect(container.textContent).toContain(text);
  const counterButton = container.querySelector<HTMLButtonElement>('[aria-label="反例证据"] button')!;
  await act(async () => counterButton.click());
  expect(inspect).toHaveBeenCalledWith({ kind: 'source', id: 's2', evidenceSpanId: 'span-2' }, counterButton);
  const expand = container.querySelector<HTMLButtonElement>('[aria-expanded="false"]')!;
  await act(async () => expand.click());
  expect(container.querySelectorAll('ol > li')).toHaveLength(4);
});

it('renders a learned view from the same structured method output without dropping its conditions', async () => {
  await act(async () =>
    root.render(
      <AnalysisResultView
        result={{
          ...result,
          methodRef: { kind: 'LEARNED', capabilityRevisionId: crypto.randomUUID() },
          methodResult: {
            output: { difference: -2 },
            view: { components: [{ kind: 'card', title: 'Changes', fields: [{ label: 'Difference', path: '/difference' }] }] },
          },
        }}
        locale="en"
      />,
    ),
  );
  expect(container.querySelector('dd')?.textContent).toBe('-2');
  expect(container.textContent).toContain('Unverified hypothesis');
});

it.each([
  ['HYPOTHESIS', 'Unverified hypothesis'],
  ['COMPUTED', 'Computed output'],
  ['UNKNOWN', 'Unknown'],
] as const)('renders learned %s without promoting its structured output or losing limitations', async (kind, label) => {
  await act(async () =>
    root.render(
      <AnalysisResultView
        locale="en"
        result={{
          ...result,
          methodRef: { kind: 'LEARNED', capabilityRevisionId: crypto.randomUUID() },
          claims: [
            {
              ...result.claims[0]!,
              kind,
              computationStepRef: kind === 'COMPUTED' ? `${result.executionId}:26:2` : null,
              conditions: ['The input contains unverified inference.'],
            },
          ],
          counterEvidence: [{ evidenceRef: 'span-2', affectsClaimIndexes: [0] }],
          limits: ['Execution does not establish task success.'],
          methodResult: { output: { count: 1 }, view: { components: [{ kind: 'card', title: 'Output', fields: [{ label: 'Count', path: '/count' }] }] } },
        }}
      />,
    ),
  );
  expect(container.textContent).toContain(label);
  expect(container.textContent).toContain('unverified inference');
  expect(container.textContent).toContain('Execution does not establish task success.');
  expect(container.querySelector('dd')?.textContent).toBe('1');
  if (kind !== 'COMPUTED') expect(container.textContent).not.toContain('Computed output');
});
