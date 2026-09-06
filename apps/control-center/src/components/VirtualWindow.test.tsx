// @vitest-environment happy-dom

import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VirtualWindow, virtualNavigationIndex, type VirtualLoadToIndexResult } from './VirtualWindow';

describe('VirtualWindow', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('keeps the initial fixed-height DOM window bounded for a large projection', () => {
    const markup = renderToStaticMarkup(
      <VirtualWindow
        items={Array.from({ length: 100 }, (_, index) => `row-${index}`)}
        totalCount={1_000}
        rowHeight={80}
        viewportHeight={480}
        itemKey={(row) => row}
        renderRow={(row, _index, focus) => (
          <button {...focus} type="button">
            {row}
          </button>
        )}
      />,
    );

    expect((markup.match(/<button/g) ?? []).length).toBeLessThanOrEqual(10);
    expect(markup).toContain('row-0');
    expect(markup).not.toContain('row-99');
    expect(markup).toContain('aria-setsize="1000"');
    expect(markup).toContain('aria-posinset="1"');
    expect(markup.match(/tabindex="0"/g) ?? []).toHaveLength(1);
  });

  it('maps roving-focus keys across a thousand-item window', () => {
    expect(virtualNavigationIndex('ArrowDown', 0, 1_000, 6)).toBe(1);
    expect(virtualNavigationIndex('PageDown', 1, 1_000, 6)).toBe(7);
    expect(virtualNavigationIndex('End', 7, 1_000, 6)).toBe(999);
    expect(virtualNavigationIndex('ArrowDown', 999, 1_000, 6)).toBe(999);
    expect(virtualNavigationIndex('Home', 999, 1_000, 6)).toBe(0);
    expect(virtualNavigationIndex('PageUp', 3, 1_000, 6)).toBe(0);
  });

  it('focuses an End target after scrolling its window into the DOM', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <VirtualWindow
          items={Array.from({ length: 1_000 }, (_, index) => `row-${index}`)}
          rowHeight={80}
          viewportHeight={480}
          itemKey={(row) => row}
          renderRow={(row, _index, focus) => (
            <button {...focus} type="button">
              {row}
            </button>
          )}
        />,
      );
    });
    const first = container.querySelector<HTMLElement>('[data-virtual-index="0"]');
    expect(first).not.toBeNull();
    first?.focus();
    await act(async () => {
      first?.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
      const viewport = container.querySelector<HTMLElement>('[role="list"]');
      viewport?.dispatchEvent(new Event('scroll', { bubbles: true }));
      await new Promise((resolve) => globalThis.requestAnimationFrame(resolve));
    });
    expect(document.activeElement?.getAttribute('data-virtual-index')).toBe('999');
    await act(async () => root.unmount());
  });

  it('clears a rejected load for retry and focuses the last reachable row at an early end', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const targets: number[] = [];
    const failed = new Error('PAGE_FAILED');
    const load = vi.fn(async (targetIndex: number): Promise<VirtualLoadToIndexResult> => {
      targets.push(targetIndex);
      if (targets.length === 1) throw failed;
      return { outcome: 'END', lastIndex: 2 };
    });
    function Harness() {
      const [items, setItems] = useState(['row-0']);
      return (
        <VirtualWindow
          items={items}
          totalCount={5_000}
          rowHeight={80}
          viewportHeight={480}
          loadToIndex={async (targetIndex) => {
            const result = await load(targetIndex);
            if (result.outcome === 'END') setItems(['row-0', 'row-1', 'row-2']);
            return result;
          }}
          itemKey={(row) => row}
          renderRow={(row, _index, focus) => (
            <button {...focus} type="button">
              {row}
            </button>
          )}
        />
      );
    }
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<Harness />));
    const first = container.querySelector<HTMLElement>('[data-virtual-index="0"]')!;
    first.focus();

    await act(async () => {
      first.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
      await Promise.resolve();
    });
    expect(container.querySelector('[role="list"]')?.getAttribute('aria-busy')).toBe('false');

    await act(async () => {
      first.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
      await Promise.resolve();
      await new Promise((resolve) => globalThis.requestAnimationFrame(resolve));
    });
    expect(targets).toEqual([4_999, 4_999]);
    expect(document.activeElement?.getAttribute('data-virtual-index')).toBe('2');
    expect(container.querySelectorAll('[data-virtual-index]').length).toBeLessThanOrEqual(10);
    await act(async () => root.unmount());
  });
});
