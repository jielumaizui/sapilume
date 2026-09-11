// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InspectorProvider, useInspector } from '../../inspector/InspectorProvider';
import { systemClient } from '../../api/system-client';
import { NeedsAttentionInspectorContent } from './NeedsAttentionInspectorContent';

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('../../session/SessionProvider', () => ({
  useSession: () => ({ refresh }),
}));

function DismissScenario() {
  const { descriptor, openInspector, closeInspector } = useInspector();
  return (
    <>
      <button onClick={() => openInspector({ kind: 'needs-attention', id: 'issue-1' })}>First issue</button>
      <button onClick={() => openInspector({ kind: 'needs-attention', id: 'issue-2' })}>Second issue</button>
      {descriptor?.kind === 'needs-attention' ? (
        <NeedsAttentionInspectorContent
          issue={{ issueId: descriptor.id, code: 'UNKNOWN', objectKey: descriptor.id, detail: descriptor.id, activeFromMs: 0, updatedAtMs: 1 }}
          locale="en"
          onDismissed={closeInspector}
        />
      ) : null}
      <CurrentLocation />
    </>
  );
}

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
    refresh.mockReset().mockResolvedValue(undefined);
  });

  afterEach(async () => {
    try {
      await act(async () => root.unmount());
    } finally {
      container.remove();
      vi.restoreAllMocks();
    }
  });

  it.each(['command', 'refresh', 'current'] as const)('keeps dismissal bound to its issue while waiting for %s', async (stage) => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const dismiss = vi.spyOn(systemClient, 'dismissNeedsAttention').mockReturnValue(stage === 'refresh' ? Promise.resolve() : pending);
    if (stage === 'refresh') refresh.mockReturnValue(pending);
    try {
      await act(async () =>
        root.render(
          <MemoryRouter initialEntries={['/system']}>
            <InspectorProvider>
              <DismissScenario />
            </InspectorProvider>
          </MemoryRouter>,
        ),
      );
      const click = async (label: string) => {
        const button = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === label);
        if (button === undefined) throw new Error(`missing ${label}`);
        await act(async () => button.click());
      };
      await click('First issue');
      await click('Dismiss');
      expect(dismiss).toHaveBeenCalledExactlyOnceWith('issue-1');
      if (stage === 'refresh') expect(refresh).toHaveBeenCalledTimes(1);
      if (stage !== 'current') await click('Second issue');
      await act(async () => finish());
      expect(container.querySelector('output')?.getAttribute('data-location')).toBe(
        stage === 'current' ? '/system' : '/system?inspect=needs-attention&issueId=issue-2',
      );
      expect(refresh).toHaveBeenCalledTimes(stage === 'command' ? 0 : 1);
    } finally {
      await act(async () => {
        finish();
        await pending;
      });
    }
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
