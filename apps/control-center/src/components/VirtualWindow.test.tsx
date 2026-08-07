import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { VirtualWindow } from './VirtualWindow';

describe('VirtualWindow', () => {
  it('keeps the initial fixed-height DOM window bounded for a large projection', () => {
    const markup = renderToStaticMarkup(
      <VirtualWindow
        items={Array.from({ length: 1_000 }, (_, index) => `row-${index}`)}
        rowHeight={80}
        viewportHeight={480}
        itemKey={(row) => row}
        renderRow={(row) => <button type="button">{row}</button>}
      />,
    );

    expect((markup.match(/<button/g) ?? []).length).toBeLessThanOrEqual(10);
    expect(markup).toContain('row-0');
    expect(markup).not.toContain('row-999');
  });
});
