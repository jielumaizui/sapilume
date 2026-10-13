// @vitest-environment happy-dom

import type { CapabilityLearningView } from '@sapilume/core/control-center/capability-contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { capabilityClient } from '../api/capability-client';
import { ApiCommandOutcomeUnknown } from '../api/transport';
import { ProductChangePanel } from './ProductChangePanel';

vi.mock('../features/cognition-workshop/ProblemSourcePicker', () => ({
  ProblemSourcePicker: ({ onChange }: { onChange: (refs: { sourceId: string; sourceRevisionId: string; evidenceSpanId: string }[]) => void }) => (
    <button type="button" onClick={() => onChange([{ sourceId: 's', sourceRevisionId: 'r', evidenceSpanId: 'e' }])}>
      Select validation
    </button>
  ),
}));
afterEach(() => vi.restoreAllMocks());
function detail(): CapabilityLearningView {
  return {
    learningAttemptId: crypto.randomUUID(),
    problemId: crypto.randomUUID(),
    state: 'REJECTED',
    revision: 2,
    reasonCode: 'REQUIRES_PRODUCT_CHANGE',
    explanation: 'A parser is missing.',
    createdAtMs: 1,
    updatedAtMs: 2,
    qualification: 'UNQUALIFIED',
    outputRole: 'TASK_METHOD',
    methodRef: null,
    learningMethod: null,
    preview: null,
    productChange: {
      candidateId: crypto.randomUUID(),
      qualification: 'UNQUALIFIED',
      continuation: null,
      evidenceRefs: [{ sourceId: crypto.randomUUID(), sourceRevisionId: crypto.randomUUID(), evidenceSpanId: crypto.randomUUID() }],
      proposal: {
        boundary: 'FILE_PARSER',
        problemSummary: 'A parser is missing.',
        evidenceAliases: ['e0'],
        owner: 'SourceEvidence',
        consumers: ['File import'],
        minimumContract: 'Read the selected archive.',
        replacementPaths: [],
        expectedBenefit: 'Read the requested records.',
        testSamples: [{ input: 'One text entry.', expected: 'One Source.' }],
        effectRange: 'Only the selected file.',
      },
    },
  };
}
it.each([true, false])('rechecks the original Source-backed proposal before download; available=%s', async (available) => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const before = detail(),
    current = { ...before, productChange: available ? before.productChange : null };
  const read = vi.spyOn(capabilityClient, 'learning').mockResolvedValue(current);
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:product-change');
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  const updated = vi.fn(),
    container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<ProductChangePanel detail={before} locale="en" onUpdated={updated} />));
    const button = [...container.querySelectorAll('button')].find((item) => item.textContent === 'Download development proposal')!;
    await act(async () => button.click());
    expect(read).toHaveBeenCalledWith(before.learningAttemptId);
    expect(updated).toHaveBeenCalledWith(current);
    if (available) {
      expect(createUrl).toHaveBeenCalledOnce();
      expect(click).toHaveBeenCalledOnce();
      expect(revokeUrl).toHaveBeenCalledWith('blob:product-change');
      const body = await (createUrl.mock.calls[0]![0] as Blob).text();
      expect(body).toContain('Read the selected archive.');
      expect(body).toContain(before.productChange!.evidenceRefs[0]!.evidenceSpanId);
    } else {
      expect(createUrl).not.toHaveBeenCalled();
      expect(click).not.toHaveBeenCalled();
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
    }
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('recovers the exact committed product-change continuation despite stale displayed revision', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const before = detail(),
    updated = vi.fn(),
    receipts = new Map<string, string>();
  vi.spyOn(capabilityClient, 'linkProductChange').mockImplementation(async (_id, input) => {
    if (!receipts.has(input.requestId)) {
      receipts.set(input.requestId, JSON.stringify(input));
      throw new ApiCommandOutcomeUnknown('/api/v1/improvements/capability-learning-attempts', new TypeError('lost'));
    }
    expect(receipts.get(input.requestId)).toBe(JSON.stringify(input));
    return { ...before, revision: before.revision + 1 };
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<ProductChangePanel detail={before} locale="en" onUpdated={updated} />));
    const button = (label: string) => [...container.querySelectorAll('button')].find((item) => item.textContent === label)!;
    await act(async () => {
      for (const [selector, value, prototype] of [
        ['input', 'v2', HTMLInputElement.prototype],
        ['textarea', 'Implemented parser', HTMLTextAreaElement.prototype],
      ] as const) {
        const input = container.querySelector(selector)!;
        Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      button('Select validation').click();
    });
    await act(async () => button('Link validation evidence and result').click());
    expect(container.querySelector('fieldset')?.disabled).toBe(true);
    await act(async () => button('Recover previous submission').click());
    expect(receipts.size).toBe(1);
    expect(updated).toHaveBeenCalledWith(expect.objectContaining({ revision: before.revision + 1 }));
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
