// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useReadModelConvergence } from './use-read-model-convergence';

describe('useReadModelConvergence', () => {
  let originalVisibility: PropertyDescriptor | undefined;

  afterEach(() => {
    if (originalVisibility === undefined) delete (document as { visibilityState?: string }).visibilityState;
    else Object.defineProperty(document, 'visibilityState', originalVisibility);
    vi.useRealTimers();
  });

  it('schedules one next revision only after an updating request settles for the same query', async () => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    const root = createRoot(container);
    originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    const Revision = ({ readiness, busy, query }: { readiness: 'CURRENT' | 'UPDATING' | 'DEGRADED' | 'FAILED'; busy: boolean; query: string }) => {
      const convergence = useReadModelConvergence(readiness, busy, query);
      return <output>{`${convergence.revision}:${convergence.visible ? 'visible' : 'hidden'}`}</output>;
    };

    await act(async () => root.render(<Revision readiness="UPDATING" busy={true} query="first" />));
    await act(async () => vi.advanceTimersByTime(1_000));
    expect(container.textContent).toBe('0:visible');

    await act(async () => root.render(<Revision readiness="UPDATING" busy={false} query="first" />));
    await act(async () => vi.advanceTimersByTime(249));
    expect(container.textContent).toBe('0:visible');
    await act(async () => vi.advanceTimersByTime(1));
    expect(container.textContent).toBe('1:visible');

    await act(async () => root.render(<Revision readiness="UPDATING" busy={true} query="first" />));
    await act(async () => vi.advanceTimersByTime(1_000));
    expect(container.textContent).toBe('1:visible');

    await act(async () => root.render(<Revision readiness="UPDATING" busy={false} query="first" />));
    await act(async () => vi.advanceTimersByTime(125));
    await act(async () => root.render(<Revision readiness="UPDATING" busy={false} query="second" />));
    await act(async () => vi.advanceTimersByTime(249));
    expect(container.textContent).toBe('1:visible');
    await act(async () => vi.advanceTimersByTime(1));
    expect(container.textContent).toBe('2:visible');

    await act(async () => vi.advanceTimersByTime(125));
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    await act(async () => vi.advanceTimersByTime(1_000));
    expect(container.textContent).toBe('2:hidden');
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    await act(async () => vi.advanceTimersByTime(249));
    expect(container.textContent).toBe('2:visible');
    await act(async () => vi.advanceTimersByTime(1));
    expect(container.textContent).toBe('3:visible');

    for (const readiness of ['CURRENT', 'DEGRADED', 'FAILED'] as const) {
      await act(async () => root.render(<Revision readiness={readiness} busy={false} query="second" />));
      await act(async () => vi.advanceTimersByTime(1_000));
      expect(container.textContent).toBe('3:visible');
    }
    await act(async () => root.unmount());
    expect(vi.getTimerCount()).toBe(0);
  });
});
