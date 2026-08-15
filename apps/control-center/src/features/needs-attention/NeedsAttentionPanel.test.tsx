import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { InspectorProvider } from '../../inspector/InspectorProvider';
import { NeedsAttentionPanel } from './NeedsAttentionPanel';

describe('NeedsAttentionPanel', () => {
  it('shows exact owner count while keeping a large loaded page DOM-bounded', () => {
    const issues = Array.from({ length: 100 }, (_, index) => ({
      issueId: `issue-${index}`,
      code: 'COGNITION_QUALITY_FINDING',
      objectKey: `finding-${index}`,
      detail: `finding ${index}`,
      activeFromMs: 0,
      updatedAtMs: index + 1,
    }));
    const markup = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/system']}>
        <InspectorProvider>
          <NeedsAttentionPanel
            issues={issues}
            totalCount={200_000}
            hasMore
            loadingMore={false}
            onLoadMore={vi.fn()}
            locale="en"
          />
        </InspectorProvider>
      </MemoryRouter>,
    );

    expect(markup).toContain('Showing 100 of 200000.');
    expect(markup).toContain('Load more issues');
    expect(markup).toContain('aria-label="Needs attention"');
    expect((markup.match(/>View details</gu) ?? []).length).toBeLessThanOrEqual(10);
    expect(markup).not.toContain('finding 99');
  });
});
