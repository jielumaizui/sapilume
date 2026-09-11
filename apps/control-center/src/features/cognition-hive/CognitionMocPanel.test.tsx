// @vitest-environment happy-dom

import { act, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hiveClient } from '../../api/hive-client';
import { InspectorProvider } from '../../inspector/InspectorProvider';
import { CognitionMocPanel } from './CognitionMocPanel';

const releasePending: Array<() => Promise<unknown>> = [];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  const settled = promise.catch(() => undefined);
  releasePending.push(() => {
    reject(new Error('MOC fixture disposed'));
    return settled;
  });
  return { promise, resolve };
}

const readModel = {
  schemaVersion: 1 as const,
  ownerWatermark: 1,
  latestWrittenOwnerWatermark: 1,
  displayCacheGeneration: 1,
  permissionGeneration: 1,
  deletionGeneration: 0,
  readiness: 'CURRENT' as const,
  backlogCount: 0,
  lastErrorCode: null,
};

function CurrentLocation() {
  const location = useLocation();
  return <output data-location={`${location.pathname}${location.search}`} />;
}

describe('CognitionMocPanel', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    const failures: unknown[] = [];
    try {
      await act(async () => root.unmount());
    } catch (error) {
      failures.push(error);
    }
    try {
      await act(async () => {
        await Promise.all(releasePending.splice(0).map((release) => release()));
      });
    } catch (error) {
      failures.push(error);
    } finally {
      container.remove();
      vi.restoreAllMocks();
    }
    if (failures.length > 0) throw new AggregateError(failures, 'MOC fixture cleanup failed');
  });

  it('hides the previous revision before effects while the replacement list is pending', async () => {
    const node = {
      nodeKind: 'COLLECTION' as const,
      nodeId: 'old',
      displayName: 'Old private collection',
      state: null,
      directCognitionCount: 1,
      updatedAtMs: 1,
    };
    const next = deferred<Awaited<ReturnType<typeof hiveClient.cognitionMoc>>>();
    const late = deferred<Awaited<ReturnType<typeof hiveClient.cognitionMocNode>>>();
    const listRequest = vi
      .spyOn(hiveClient, 'cognitionMoc')
      .mockResolvedValueOnce({ nodes: [node], nextCursor: 'old-page', readModel })
      .mockReturnValueOnce(next.promise);
    const detailRequest = vi.spyOn(hiveClient, 'cognitionMocNode').mockReturnValue(late.promise);
    const committedText: string[] = [];
    function ObserveCommit({ revision }: { revision: string }) {
      useLayoutEffect(() => {
        if (revision === 'two') committedText.push(container.textContent ?? '');
      }, [revision]);
      return null;
    }
    const render = (revision: string) =>
      root.render(
        <MemoryRouter>
          <InspectorProvider>
            <CognitionMocPanel locale="en" revision={revision} />
            <ObserveCommit revision={revision} />
          </InspectorProvider>
        </MemoryRouter>,
      );
    await act(async () => {
      render('one');
    });
    const oldButton = [...container.querySelectorAll('button')].find((button) => button.textContent?.includes(node.displayName))!;
    await act(async () => {
      oldButton.click();
    });
    await act(async () => {
      render('two');
    });
    expect(committedText).toHaveLength(1);
    expect(committedText[0]).not.toContain(node.displayName);
    expect(detailRequest.mock.calls[0]![3]!.aborted).toBe(true);
    const newSignal = listRequest.mock.calls[1]![1]!;
    expect(newSignal.aborted).toBe(false);
    await act(async () => {
      oldButton.click();
      late.resolve({ node, memberships: { rows: [], nextCursor: null }, collectionRelations: { rows: [], nextCursor: null }, readModel });
    });
    expect(newSignal.aborted).toBe(false);
    expect(detailRequest).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain(node.displayName);
    await act(async () => {
      next.resolve({ nodes: [], nextCursor: null, readModel });
    });
    expect(container.textContent).not.toContain(node.displayName);
  });

  it('keeps the node DOM bounded and consumes memberships and collection relations', async () => {
    vi.spyOn(hiveClient, 'cognitionMoc').mockResolvedValue({
      nodes: Array.from({ length: 100 }, (_, index) => ({
        nodeKind: 'COLLECTION' as const,
        nodeId: `collection-${index}`,
        displayName: `Collection ${index}`,
        state: null,
        directCognitionCount: index === 0 ? 1 : 0,
        updatedAtMs: index + 1,
      })),
      nextCursor: 'next-node-page',
      readModel,
    });
    vi.spyOn(hiveClient, 'cognitionMocNode').mockResolvedValue({
      node: {
        nodeKind: 'COLLECTION',
        nodeId: 'collection-0',
        displayName: 'Collection 0',
        state: null,
        directCognitionCount: 1,
        updatedAtMs: 1,
      },
      memberships: {
        rows: [
          {
            cognitionId: 'cognition-1',
            title: 'The mapped cognition',
            cognitionType: 'UserDecision',
            freshnessStatus: 'FRESH',
          },
        ],
        nextCursor: null,
      },
      collectionRelations: {
        rows: [{ direction: 'CHILD', collectionId: 'collection-child', displayName: 'Child' }],
        nextCursor: null,
      },
      readModel,
    });

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/hive']}>
          <InspectorProvider>
            <CognitionMocPanel locale="en" revision="one" />
            <CurrentLocation />
          </InspectorProvider>
        </MemoryRouter>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelectorAll('[aria-label="Topics and collections"] [role="listitem"]')).toHaveLength(9);
    const firstNode = [...container.querySelectorAll('button')].find((button) => button.textContent?.includes('Collection 0'));
    await act(async () => {
      firstNode?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain('The mapped cognition');
    expect(container.textContent).toContain('Child collection · Child');
    const cognition = [...container.querySelectorAll('button')].find((button) => button.textContent?.includes('The mapped cognition'));
    await act(async () => cognition?.click());
    expect(container.querySelector('output')?.getAttribute('data-location')).toBe('/hive?inspect=cognition&cognitionId=cognition-1');
  });

  it('lets one request owner reject late details after selection and revision changes', async () => {
    const nodes = (suffix: string) => ({
      nodes: ['A', 'B'].map((name, index) => ({
        nodeKind: 'TOPIC' as const,
        nodeId: `${suffix}-${name}`,
        displayName: `${suffix} ${name}`,
        state: 'CONFIRMED',
        directCognitionCount: 1,
        updatedAtMs: index + 1,
      })),
      nextCursor: null,
      readModel,
    });
    vi.spyOn(hiveClient, 'cognitionMoc').mockResolvedValueOnce(nodes('first')).mockResolvedValueOnce(nodes('second'));
    const lateA = deferred<Awaited<ReturnType<typeof hiveClient.cognitionMocNode>>>();
    vi.spyOn(hiveClient, 'cognitionMocNode').mockImplementation(async (_kind, nodeId) => {
      if (nodeId === 'first-A') return lateA.promise;
      return {
        node: nodes('first').nodes[1]!,
        memberships: {
          rows: [
            {
              cognitionId: 'current-b',
              title: 'Current B',
              cognitionType: 'UserDecision',
              freshnessStatus: 'FRESH',
            },
          ],
          nextCursor: null,
        },
        collectionRelations: { rows: [], nextCursor: null },
        readModel,
      };
    });
    const render = (revision: string) =>
      root.render(
        <MemoryRouter initialEntries={['/hive']}>
          <InspectorProvider>
            <CognitionMocPanel locale="en" revision={revision} />
          </InspectorProvider>
        </MemoryRouter>,
      );
    await act(async () => {
      render('one');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const button = (label: string) => [...container.querySelectorAll('button')].find((candidate) => candidate.textContent?.includes(label));
    await act(async () => {
      button('first A')?.click();
      button('first B')?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain('Current B');
    await act(async () => {
      lateA.resolve({
        node: nodes('first').nodes[0]!,
        memberships: {
          rows: [
            {
              cognitionId: 'stale-a',
              title: 'Stale A',
              cognitionType: 'WorldClaim',
              freshnessStatus: 'NEEDS_ATTENTION',
            },
          ],
          nextCursor: null,
        },
        collectionRelations: { rows: [], nextCursor: null },
        readModel,
      });
      await lateA.promise;
    });
    expect(container.textContent).not.toContain('Stale A');

    await act(async () => {
      render('two');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain('second A');
    expect(container.textContent).not.toContain('Current B');
  });
});
