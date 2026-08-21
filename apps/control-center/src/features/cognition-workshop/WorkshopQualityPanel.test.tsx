// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workshopClient } from '../../api/workshop-client';
import { InspectorProvider } from '../../inspector/InspectorProvider';
import { WorkshopQualityPanel } from './WorkshopQualityPanel';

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

describe('WorkshopQualityPanel', () => {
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

  it('localizes a bounded finding page and opens its related cognition', async () => {
    vi.spyOn(workshopClient, 'cognitionQualityFindings').mockResolvedValue({
      rows: Array.from({ length: 50 }, (_, index) => ({
        findingKey: index.toString(16).padStart(64, '0'),
        findingVersion: 1,
        findingKind: 'UNRESOLVED_CONFLICT' as const,
        objectKind: 'RELATION' as const,
        objectId: `relation-${index}`,
        cognitionIds: [`cognition-${index}`],
        detail: {},
        status: 'OPEN' as const,
        activeFromMs: 0,
        evaluatedAtMs: 1,
      })),
      nextCursor: 'next-quality-page',
      readModel,
    });

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/workshop']}>
          <InspectorProvider>
            <WorkshopQualityPanel locale="en" revision="one" />
            <CurrentLocation />
          </InspectorProvider>
        </MemoryRouter>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelectorAll('[aria-label="Quality finding timeline"] [role="listitem"]')).toHaveLength(9);
    expect(container.textContent).toContain('Unresolved cognition conflict · Cognition relation');
    expect(container.textContent).not.toContain('UNRESOLVED_CONFLICT');
    const first = [...container.querySelectorAll('button')].find((button) => button.textContent?.includes('Unresolved cognition conflict'));
    await act(async () => first?.click());
    expect(container.querySelector('output')?.getAttribute('data-location')).toBe('/hive?inspect=cognition&cognitionId=cognition-0');
  });

  it('pages forward and back through the owner cursor without requiring a cognition link', async () => {
    const finding = {
      findingKey: 'a'.repeat(64),
      findingVersion: 1,
      findingKind: 'COVERAGE_GAP' as const,
      objectKind: 'COVERAGE_SEGMENT' as const,
      objectId: 'detached-finding',
      cognitionIds: [],
      detail: {},
      status: 'OPEN' as const,
      activeFromMs: 0,
      evaluatedAtMs: 1,
    };
    const request = vi
      .spyOn(workshopClient, 'cognitionQualityFindings')
      .mockResolvedValueOnce({ rows: [finding], nextCursor: 'page-2', readModel })
      .mockResolvedValueOnce({ rows: [finding], nextCursor: null, readModel })
      .mockResolvedValueOnce({ rows: [finding], nextCursor: 'page-2', readModel });

    await act(async () => {
      root.render(
        <MemoryRouter>
          <InspectorProvider>
            <WorkshopQualityPanel locale="en" revision="one" />
          </InspectorProvider>
        </MemoryRouter>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const next = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Next page');
    await act(async () => {
      next?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(request).toHaveBeenNthCalledWith(2, { cursor: 'page-2', limit: 50, statuses: 'OPEN,RESOLVED' }, expect.any(AbortSignal));
    expect(container.textContent).toContain('Previous page');
    expect(container.querySelector('[role="listitem"] span')).not.toBeNull();

    const previous = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Previous page');
    await act(async () => {
      previous?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(request).toHaveBeenNthCalledWith(3, { limit: 50, statuses: 'OPEN,RESOLVED' }, expect.any(AbortSignal));
  });
});
