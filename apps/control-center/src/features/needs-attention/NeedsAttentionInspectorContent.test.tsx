// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InspectorProvider } from '../../inspector/InspectorProvider';
import { NeedsAttentionInspectorContent } from './NeedsAttentionInspectorContent';

vi.mock('../../session/SessionProvider', () => ({
  useSession: () => ({ refresh: vi.fn() }),
}));

function CurrentLocation() {
  const location = useLocation();
  return <output data-location={`${location.pathname}${location.search}`} />;
}

describe('NeedsAttentionInspectorContent', () => {
  let container: HTMLDivElement;
  let root: Root;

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

  it('renders the typed reason and opens the first related cognition without raw JSON', async () => {
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={['/system?inspect=needs-attention&issueId=issue-1']}>
          <InspectorProvider>
            <NeedsAttentionInspectorContent
              issue={{
                issueId: 'issue-1',
                code: 'COGNITION_QUALITY_FINDING',
                objectKey: 'finding-1',
                detail: '1:condition-digest-must-not-render',
                target: {
                  kind: 'COGNITION_QUALITY_FINDING',
                  findingVersion: 1,
                  findingKind: 'UNRESOLVED_CONFLICT',
                  objectKind: 'RELATION',
                  objectId: 'relation-1',
                  cognitionIds: ['cognition-1'],
                },
                activeFromMs: 0,
                updatedAtMs: 1,
              }}
              locale="en"
              onDismissed={vi.fn()}
            />
            <CurrentLocation />
          </InspectorProvider>
        </MemoryRouter>,
      ),
    );

    expect(container.textContent).toContain('Unresolved cognition conflict');
    expect(container.textContent).toContain('Cognition relation relation-1');
    expect(container.textContent).not.toContain('condition-digest');
    const open = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Open related cognition');
    expect(open).toBeDefined();

    await act(async () => open?.click());
    expect(container.querySelector('output')?.getAttribute('data-location')).toBe('/hive?inspect=cognition&cognitionId=cognition-1');
  });
});
