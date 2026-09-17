// @vitest-environment happy-dom

import { type ConfigurationEntryView, type ConfigurationRevisionView, F1_CONFIGURATION_KEYS } from '@sapilume/core/control-center/user-control-contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiCommandError, ApiCommandOutcomeUnknown } from '../../api/transport';
import { evolutionClient } from '../../api/evolution-client';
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

function revisions(start: number, count: number, key: ConfigurationRevisionView['key'] = 'file.max_size_mib'): ConfigurationRevisionView[] {
  return Array.from({ length: count }, (_, index) => {
    const revision = start + index;
    return {
      revisionId: `revision-${revision}`,
      key,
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

const releasePending: Array<() => Promise<unknown>> = [];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  const settled = promise.catch(() => undefined);
  releasePending.push(() => {
    reject(new Error('configuration fixture disposed'));
    return settled;
  });
  return { promise, reject, resolve };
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
    vi.spyOn(evolutionClient, 'overview').mockResolvedValue({
      cognitionRetry: {
        userMaxRounds: 3,
        effectiveMaxRounds: 2,
        source: 'APPROVED_POLICY',
      },
    } as never);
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
    if (failures.length > 0) throw new AggregateError(failures, 'configuration fixture cleanup failed');
  });

  it('shows the user retry cap and the approved effective source separately', async () => {
    await act(async () => root.render(<ConfigurationCatalogPanel locale="en" />));
    const retry = container.querySelector('[data-configuration-key="cognition.interpretation.max_rounds"]');
    expect(retry?.textContent).toContain('Interpretation retry limit after failure (including first)');
    expect(retry?.textContent).toContain('Actual retry limit');
    expect(retry?.textContent).toContain('2 · Approved policy');
  });

  it.each(['save', 'reset'].flatMap((action) => ['success', 'conflict', 'unknown'].map((outcome) => ({ action, outcome }))))(
    'does not refresh history after unmount during $action $outcome',
    async ({ action, outcome }) => {
      const command = deferred<ConfigurationEntryView[]>();
      const mutation =
        action === 'save'
          ? vi.spyOn(userControlClient, 'changeConfiguration').mockReturnValue(command.promise)
          : vi.spyOn(userControlClient, 'resetConfiguration').mockReturnValue(command.promise);
      const history = vi.spyOn(userControlClient, 'configurationHistory').mockResolvedValue({ revisions: [], nextCursor: null });
      await act(async () => root.render(<ConfigurationCatalogPanel locale="en" />));
      const article = container.querySelector<HTMLElement>('[data-configuration-key]');
      if (article === null) throw new Error('configuration card missing');
      await act(async () => button(article, 'Show history').click());
      expect(history).toHaveBeenCalledTimes(1);
      if (action === 'save') {
        const input = article.querySelector('input');
        if (input === null) throw new Error('configuration input missing');
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, '2');
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
      }
      const submit = article.querySelectorAll('button')[action === 'save' ? 0 : 1];
      if (submit === undefined) throw new Error('configuration command missing');
      await act(async () => submit.click());
      expect(mutation).toHaveBeenCalledTimes(1);
      await act(async () => root.render(null));
      await act(async () => {
        if (outcome === 'success') command.resolve([...CATALOG]);
        else
          command.reject(
            outcome === 'conflict'
              ? new ApiCommandError('CONFIGURATION_REVISION_CONFLICT', 409, undefined)
              : new ApiCommandOutcomeUnknown(action === 'save' ? '/api/v1/configuration/changes' : '/api/v1/configuration/reset', new Error('response lost')),
          );
      });
      expect(history).toHaveBeenCalledTimes(1);
      expect(userControlClient.configurationCatalog).toHaveBeenCalledTimes(1);
      expect(container.textContent).toBe('');
    },
  );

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
    expect(history).toHaveBeenLastCalledWith('file.max_size_mib', { cursor: null, limit: 100 }, expect.any(AbortSignal));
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
    expect(history).toHaveBeenLastCalledWith('file.max_size_mib', { cursor: 'cursor-2', limit: 100 }, expect.any(AbortSignal));
    await act(async () => button(container, 'Hide history').click());
    expect(container.querySelectorAll('[data-configuration-revision-id]')).toHaveLength(0);
  });

  it('aborts an older key and never lets its late history replace the visible key', async () => {
    const firstKey = CATALOG[0]!.key;
    const secondKey = CATALOG[1]!.key;
    const first = deferred<{ revisions: ConfigurationRevisionView[]; nextCursor: null }>();
    const second = deferred<{ revisions: ConfigurationRevisionView[]; nextCursor: null }>();
    const history = vi.spyOn(userControlClient, 'configurationHistory').mockImplementation((key) => (key === firstKey ? first.promise : second.promise));

    await act(async () => root.render(<ConfigurationCatalogPanel locale="en" />));
    await act(async () => Promise.resolve());
    const firstArticle = container.querySelector<HTMLElement>(`[data-configuration-key="${firstKey}"]`);
    const secondArticle = container.querySelector<HTMLElement>(`[data-configuration-key="${secondKey}"]`);
    if (firstArticle === null || secondArticle === null) throw new Error('missing configuration cards');
    await act(async () => button(firstArticle, 'Show history').click());
    const firstSignal = history.mock.calls[0]?.[2];
    await act(async () => button(secondArticle, 'Show history').click());
    expect(firstSignal).toBeInstanceOf(AbortSignal);
    expect(firstSignal?.aborted).toBe(true);

    await act(async () => second.resolve({ revisions: revisions(201, 1, secondKey), nextCursor: null }));
    expect(container.querySelector('[data-configuration-revision-id="revision-201"]')).not.toBeNull();
    await act(async () => first.resolve({ revisions: revisions(101, 1, firstKey), nextCursor: null }));
    expect(container.querySelector('[data-configuration-revision-id="revision-201"]')).not.toBeNull();
    expect(container.querySelector('[data-configuration-revision-id="revision-101"]')).toBeNull();
  });

  it('ignores an obsolete history rejection after another key becomes current', async () => {
    const firstKey = CATALOG[0]!.key;
    const secondKey = CATALOG[1]!.key;
    const obsolete = deferred<never>();
    const current = deferred<{ revisions: ConfigurationRevisionView[]; nextCursor: null }>();
    const history = vi.spyOn(userControlClient, 'configurationHistory').mockImplementation((key) => (key === firstKey ? obsolete.promise : current.promise));

    await act(async () => root.render(<ConfigurationCatalogPanel locale="en" />));
    await act(async () => Promise.resolve());
    const firstArticle = container.querySelector<HTMLElement>(`[data-configuration-key="${firstKey}"]`);
    const secondArticle = container.querySelector<HTMLElement>(`[data-configuration-key="${secondKey}"]`);
    if (firstArticle === null || secondArticle === null) throw new Error('missing configuration cards');
    await act(async () => button(firstArticle, 'Show history').click());
    const obsoleteSignal = history.mock.calls[0]?.[2];
    await act(async () => button(secondArticle, 'Show history').click());
    expect(obsoleteSignal?.aborted).toBe(true);
    await act(async () => current.resolve({ revisions: revisions(301, 1, secondKey), nextCursor: null }));
    await act(async () => obsolete.reject(new Error('obsolete history failed')));
    expect(container.querySelector('[data-configuration-revision-id="revision-301"]')).not.toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('publishes a failure from the current catalog request', async () => {
    vi.mocked(userControlClient.configurationCatalog).mockRejectedValueOnce(new Error('catalog unavailable'));
    await act(async () => root.render(<ConfigurationCatalogPanel locale="en" />));
    await act(async () => vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull()));
    expect(container.querySelectorAll('[data-configuration-key]')).toHaveLength(0);
  });

  it('publishes a failure from the current history request', async () => {
    vi.spyOn(userControlClient, 'configurationHistory').mockRejectedValueOnce(new Error('history unavailable'));
    await act(async () => root.render(<ConfigurationCatalogPanel locale="en" />));
    await act(async () => Promise.resolve());
    await act(async () => button(container, 'Show history').click());
    await act(async () => vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull()));
    expect(container.querySelectorAll('[data-configuration-revision-id]')).toHaveLength(0);
  });

  it('cancels an obsolete conflict reload before a newer configuration command can commit', async () => {
    const secondKey = CATALOG[1]!.key;
    const staleReload = deferred<ConfigurationEntryView[]>();
    const updatedCatalog = CATALOG.map((entry) =>
      entry.key === secondKey ? { ...entry, savedValue: 9, effectiveValue: 9, revision: 9, updatedAtMs: 9 } : entry,
    );
    const catalog = vi.spyOn(userControlClient, 'configurationCatalog');
    catalog
      .mockReset()
      .mockResolvedValueOnce([...CATALOG])
      .mockReturnValueOnce(staleReload.promise);
    const history = vi.spyOn(userControlClient, 'configurationHistory').mockResolvedValue({ revisions: [], nextCursor: null });
    vi.spyOn(userControlClient, 'resetConfiguration')
      .mockRejectedValueOnce(new ApiCommandError('CONFIGURATION_REVISION_CONFLICT', 409, undefined))
      .mockResolvedValueOnce(updatedCatalog);

    await act(async () => root.render(<ConfigurationCatalogPanel locale="en" />));
    await act(async () => Promise.resolve());
    const firstArticle = container.querySelector<HTMLElement>(`[data-configuration-key="${CATALOG[0]!.key}"]`);
    const secondArticle = container.querySelector<HTMLElement>(`[data-configuration-key="${secondKey}"]`);
    if (firstArticle === null || secondArticle === null) throw new Error('missing configuration cards');
    await act(async () => button(firstArticle, 'Show history').click());
    await act(async () => vi.waitFor(() => expect(history).toHaveBeenCalledTimes(1)));
    await act(async () => button(firstArticle, 'Restore default').click());
    await act(async () => vi.waitFor(() => expect(history).toHaveBeenCalledTimes(2)));
    expect(container.textContent).toContain('Reload');
    const reload = button(container, 'Reload');
    const save = button(secondArticle, 'Check & save');
    await act(async () => {
      reload.click();
      save.click();
    });
    const reloadSignal = catalog.mock.calls[1]?.[0];
    expect(reloadSignal).toBeInstanceOf(AbortSignal);
    expect(reloadSignal?.aborted).toBe(true);
    expect(secondArticle.textContent).toContain('Revision9');

    await act(async () => staleReload.resolve([...CATALOG]));
    expect(secondArticle.textContent).toContain('Revision9');
  });

  it('ignores an obsolete catalog rejection after a newer configuration command commits', async () => {
    const secondKey = CATALOG[1]!.key;
    const staleReload = deferred<never>();
    const updatedCatalog = CATALOG.map((entry) =>
      entry.key === secondKey ? { ...entry, savedValue: 9, effectiveValue: 9, revision: 9, updatedAtMs: 9 } : entry,
    );
    const catalog = vi.spyOn(userControlClient, 'configurationCatalog');
    catalog
      .mockReset()
      .mockResolvedValueOnce([...CATALOG])
      .mockReturnValueOnce(staleReload.promise);
    const history = vi.spyOn(userControlClient, 'configurationHistory').mockResolvedValue({ revisions: [], nextCursor: null });
    vi.spyOn(userControlClient, 'resetConfiguration')
      .mockRejectedValueOnce(new ApiCommandError('CONFIGURATION_REVISION_CONFLICT', 409, undefined))
      .mockResolvedValueOnce(updatedCatalog);

    await act(async () => root.render(<ConfigurationCatalogPanel locale="en" />));
    await act(async () => Promise.resolve());
    const firstArticle = container.querySelector<HTMLElement>(`[data-configuration-key="${CATALOG[0]!.key}"]`);
    const secondArticle = container.querySelector<HTMLElement>(`[data-configuration-key="${secondKey}"]`);
    if (firstArticle === null || secondArticle === null) throw new Error('missing configuration cards');
    await act(async () => button(firstArticle, 'Show history').click());
    await act(async () => vi.waitFor(() => expect(history).toHaveBeenCalledTimes(1)));
    await act(async () => button(firstArticle, 'Restore default').click());
    await act(async () => vi.waitFor(() => expect(history).toHaveBeenCalledTimes(2)));
    const reload = button(container, 'Reload');
    const save = button(secondArticle, 'Check & save');
    await act(async () => {
      reload.click();
      save.click();
    });
    const reloadSignal = catalog.mock.calls[1]?.[0];
    expect(reloadSignal?.aborted).toBe(true);
    expect(secondArticle.textContent).toContain('Revision9');
    await act(async () => staleReload.reject(new Error('obsolete catalog failed')));
    expect(secondArticle.textContent).toContain('Revision9');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});
