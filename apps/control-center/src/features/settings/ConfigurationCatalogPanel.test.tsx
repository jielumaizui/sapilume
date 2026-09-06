// @vitest-environment happy-dom

import { type ConfigurationEntryView, type ConfigurationRevisionView, F1_CONFIGURATION_KEYS } from '@sapilume/core/control-center/user-control-contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userControlClient } from '../../api/user-control-client';
import { ConfigurationCatalogPanel } from './ConfigurationCatalogPanel';

const CATALOG: readonly ConfigurationEntryView[] = F1_CONFIGURATION_KEYS.map((key) => ({
  key,
  owner: 'fixture-owner',
  valueType: 'integer',
  unit: 'items',
  scope: 'USER_GLOBAL',
  visibility: 'STANDARD',
  applyMode: 'HOT',
  sensitivity: 'PUBLIC_CONFIG',
  defaultMode: 'FIXED',
  defaultValue: 1,
  hardMinimum: 0,
  hardMaximum: 100,
  savedValue: null,
  effectiveValue: 1,
  revision: 0,
  updatedAtMs: null,
}));

function revisions(start: number, count: number): ConfigurationRevisionView[] {
  return Array.from({ length: count }, (_, index) => {
    const revision = start + index;
    return {
      revisionId: `revision-${revision}`,
      key: 'file.max_size_mib',
      value: revision,
      previousValue: revision - 1,
      expectedRevision: revision - 1,
      appliedRevision: revision,
      applyMode: 'HOT',
      result: 'applied',
      reasonCode: 'APPLIED',
      createdAtMs: 1_725_000_000_000 + revision,
    };
  });
}

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === label);
  if (!(found instanceof HTMLButtonElement)) throw new Error(`button not found: ${label}`);
  return found;
}

describe('ConfigurationCatalogPanel history paging', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    vi.spyOn(userControlClient, 'configurationCatalog').mockResolvedValue([...CATALOG]);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('keeps one bounded page in the DOM while every history page remains reachable', async () => {
    const pages = new Map<string | null, { revisions: ConfigurationRevisionView[]; nextCursor: string | null }>([
      [null, { revisions: revisions(1, 100), nextCursor: 'cursor-2' }],
      ['cursor-2', { revisions: revisions(101, 100), nextCursor: 'cursor-3' }],
      ['cursor-3', { revisions: revisions(201, 5), nextCursor: null }],
    ]);
    const history = vi.spyOn(userControlClient, 'configurationHistory').mockImplementation(async (_key, input) => {
      const page = pages.get(input.cursor);
      if (page === undefined) throw new Error(`unexpected cursor: ${input.cursor}`);
      return page;
    });

    await act(async () => root.render(<ConfigurationCatalogPanel locale="en" />));
    await act(async () => Promise.resolve());
    expect(container.querySelectorAll('[data-configuration-key]')).toHaveLength(F1_CONFIGURATION_KEYS.length);
    await act(async () => button(container, 'Show history').click());
    await act(async () => Promise.resolve());
    expect(container.querySelectorAll('[data-configuration-revision-id]')).toHaveLength(100);
    expect(history).toHaveBeenLastCalledWith('file.max_size_mib', { cursor: null, limit: 100 });
    expect(container.querySelector('[data-configuration-revision-id="revision-1"]')).not.toBeNull();

    const observed = new Set(
      [...container.querySelectorAll<HTMLElement>('[data-configuration-revision-id]')].map((element) => element.dataset.configurationRevisionId),
    );
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="configuration-history-next-file.max_size_mib"]')!.click());
    await act(async () => Promise.resolve());
    expect(container.querySelector('[data-configuration-revision-id="revision-101"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-configuration-revision-id]')).toHaveLength(100);
    expect(container.querySelector('[data-configuration-revision-id="revision-1"]')).toBeNull();
    for (const element of container.querySelectorAll<HTMLElement>('[data-configuration-revision-id]')) {
      observed.add(element.dataset.configurationRevisionId);
    }

    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="configuration-history-next-file.max_size_mib"]')!.click());
    await act(async () => Promise.resolve());
    expect(container.querySelectorAll('[data-configuration-revision-id]')).toHaveLength(5);
    for (const element of container.querySelectorAll<HTMLElement>('[data-configuration-revision-id]')) {
      observed.add(element.dataset.configurationRevisionId);
    }
    expect(observed.size).toBe(205);

    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="configuration-history-previous-file.max_size_mib"]')!.click());
    await act(async () => Promise.resolve());
    expect(container.querySelector('[data-configuration-revision-id="revision-101"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-configuration-revision-id]')).toHaveLength(100);
    expect(history).toHaveBeenLastCalledWith('file.max_size_mib', { cursor: 'cursor-2', limit: 100 });
  });
});
