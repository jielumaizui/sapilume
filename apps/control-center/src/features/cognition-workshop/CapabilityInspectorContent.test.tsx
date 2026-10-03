// @vitest-environment happy-dom
import type { CapabilityStatus } from '@sapilume/core/control-center/capability-contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { capabilityClient } from '../../api/capability-client';
import { CapabilityInspectorContent } from './CapabilityInspectorContent';

const firstId = '11111111-1111-4111-8111-111111111111';
const secondId = '22222222-2222-4222-8222-222222222222';
const status: CapabilityStatus = {
  executionId: firstId,
  invocationId: secondId,
  userId: 'user',
  problemId: firstId,
  callerKey: 'WORKSHOP',
  requestId: 'request',
  revision: 1,
  state: 'SUCCEEDED',
  stepCursor: 3,
  outcomeState: 'UNKNOWN',
  outputSourceId: null,
  outputSourceRevisionId: null,
  observationRequestRef: null,
  failureCode: null,
  createdAtMs: 1,
  updatedAtMs: 2,
  terminalAtMs: 2,
  methodVersion: 'method-1',
  episodeId: null,
  output: null,
  observation: null,
  analysisResult: null,
  evidenceRefs: [],
  steps: [{ kind: 'compute', nodeId: 2, attemptNo: 1, state: 'RESULT_COMMITTED' }],
};
describe('capability execution inspector', () => {
  let container: HTMLDivElement, root: Root;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });
  const render = (executionId = firstId, locale: 'en' | 'zh' = 'en') =>
    act(async () => root.render(<CapabilityInspectorContent executionId={executionId} locale={locale} />));

  it.each(['en', 'zh'] as const)('shows the exact execution method and steps, retaining the outcome boundary (%s)', async (locale) => {
    const read = vi
      .spyOn(capabilityClient, 'status')
      .mockResolvedValueOnce(status)
      .mockResolvedValueOnce({ ...status, methodVersion: 'method-2', state: 'FAILED' });
    await render(firstId, locale);
    expect(container.textContent).toContain(locale === 'en' ? 'Compute' : '执行计算');
    expect(container.textContent).toContain('RESULT_COMMITTED');
    expect(container.textContent).toContain(locale === 'en' ? 'does not establish that the problem was solved' : '不代表用户问题已解决');
    await act(async () => container.querySelector('button')!.click());
    expect(read).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('method-2');
    expect(container.textContent).not.toContain('method-1');
  });

  it('aborts an old execution read and ignores its late result after switching execution', async () => {
    let resolve!: (value: CapabilityStatus) => void;
    const read = vi
      .spyOn(capabilityClient, 'status')
      .mockReturnValueOnce(
        new Promise((done) => {
          resolve = done;
        }),
      )
      .mockResolvedValueOnce({ ...status, executionId: secondId, methodVersion: 'current-method' });
    await render();
    const signal = read.mock.calls[0]![1]!;
    await render(secondId);
    expect(signal.aborted).toBe(true);
    await act(async () => resolve(status));
    expect(container.textContent).toContain('current-method');
    expect(container.textContent).not.toContain('method-1');
  });

  it('shows a current failure and recovers on refresh without retaining the error', async () => {
    vi.spyOn(capabilityClient, 'status').mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValueOnce(status);
    await render();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    await act(async () => container.querySelector('button')!.click());
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('method-1');
  });

  it('ignores an obsolete failure when another execution has already loaded', async () => {
    let reject!: (error: Error) => void;
    vi.spyOn(capabilityClient, 'status')
      .mockReturnValueOnce(
        new Promise((_, fail) => {
          reject = fail;
        }),
      )
      .mockResolvedValueOnce(status);
    await render();
    await render(secondId);
    await act(async () => reject(new Error('Obsolete failure')));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('method-1');
  });
});
