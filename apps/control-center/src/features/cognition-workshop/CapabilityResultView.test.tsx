// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CapabilityResultView } from './CapabilityResultView';
vi.mock('../../inspector/InspectorProvider', () => ({ useInspector: () => ({ openInspector: vi.fn() }) }));

it('renders hostile markup as text and presents only 50 of 1000 table rows until the user pages', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <CapabilityResultView
          locale="en"
          evidenceRefs={[]}
          output={{ title: '<script>window.owned=true</script>', rows: Array.from({ length: 1000 }, (_, index) => ({ item: `Row ${index}` })) }}
          view={{
            components: [
              { kind: 'card', title: 'Safe text', fields: [{ label: 'Title', path: '/title' }] },
              { kind: 'table', title: 'Large result', path: '/rows', columns: [{ label: 'Item', path: '/item' }] },
            ],
          }}
        />,
      ),
    );
    expect(container.querySelector('script')).toBeNull();
    expect(container.textContent).toContain('<script>window.owned=true</script>');
    expect(container.querySelectorAll('tbody tr')).toHaveLength(50);
    expect(container.querySelectorAll('th[scope="col"]')).toHaveLength(1);
    const next = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Next')!;
    await act(async () => next.click());
    expect(container.querySelectorAll('tbody tr')).toHaveLength(50);
    expect(container.querySelector('tbody tr')?.textContent).toBe('Row 50');
    expect(container.querySelector('nav')?.textContent).toContain('2 / 20');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('keeps generated questions read-only and refuses prototype traversal', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <CapabilityResultView
          locale="zh"
          evidenceRefs={[]}
          output={{ question: 'Which observation is missing?' }}
          view={{
            components: [
              { kind: 'question', title: '下一次观察', path: '/question' },
              { kind: 'card', title: '安全字段', fields: [{ label: 'Inherited', path: '/constructor' }] },
            ],
          }}
        />,
      ),
    );
    expect(container.textContent).toContain('Which observation is missing?');
    expect(container.querySelectorAll('input,textarea,iframe,script,a')).toHaveLength(0);
    expect(container.querySelector('dd')?.textContent).toBe('—');
  } finally {
    await act(async () => root.unmount());
  }
});
