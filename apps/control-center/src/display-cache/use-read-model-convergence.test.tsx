// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useReadModelConvergenceRevision } from './use-read-model-convergence';

describe('useReadModelConvergenceRevision', () => {
  afterEach(() => vi.useRealTimers());

  it('ticks only while the canonical projection is updating', async () => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    const root = createRoot(container);
    const Revision = ({ readiness }: { readiness: 'CURRENT' | 'UPDATING' }) => (
      <output>{useReadModelConvergenceRevision(readiness)}</output>
    );

    await act(async () => root.render(<Revision readiness="UPDATING" />));
    await act(async () => vi.advanceTimersByTime(250));
    expect(container.textContent).toBe('1');
    await act(async () => root.render(<Revision readiness="CURRENT" />));
    await act(async () => vi.advanceTimersByTime(1_000));
    expect(container.textContent).toBe('1');
    await act(async () => root.unmount());
    expect(vi.getTimerCount()).toBe(0);
  });
});
