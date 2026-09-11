// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiCommandError, ApiCommandOutcomeUnknown } from '../../api/transport';
import { DirectorySyncPanel } from './DirectorySyncPanel';

const mocks = vi.hoisted(() => ({
  directoryBindings: vi.fn(),
  directoryBinding: vi.fn(),
  previewDirectoryBinding: vi.fn(),
  bindDirectory: vi.fn(),
  requestDirectoryScan: vi.fn(),
  retireDirectoryBinding: vi.fn(),
  observeDurableOperation: vi.fn(),
  refresh: vi.fn(),
  replaceDataUses: vi.fn(),
}));

vi.mock('../../api/directory-bindings-client', () => ({
  directoryBindingsClient: {
    directoryBindings: mocks.directoryBindings,
    directoryBinding: mocks.directoryBinding,
    previewDirectoryBinding: mocks.previewDirectoryBinding,
    bindDirectory: mocks.bindDirectory,
    requestDirectoryScan: mocks.requestDirectoryScan,
    retireDirectoryBinding: mocks.retireDirectoryBinding,
  },
}));

vi.mock('../durable-operation-observation', () => ({
  observeDurableOperation: mocks.observeDurableOperation,
}));

vi.mock('../../session/SessionProvider', () => ({
  useSession: () => ({ refresh: mocks.refresh, replaceDataUses: mocks.replaceDataUses, session: null }),
}));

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
    reject(new Error('directory fixture disposed'));
    return settled;
  });
  return { promise, resolve, reject };
}

const binding = (bindingId: string, rootPath: string) => ({
  bindingId,
  rootPath,
  state: 'ACTIVE' as const,
  scanGeneration: 0,
  grantPermissionId: `grant-${bindingId}`,
  activeSourceCount: 0,
  createdAtMs: 1,
  updatedAtMs: 1,
  latestScan: null,
});

const entry = (relativePath: string) => ({
  relativePath,
  identityQuality: 'STABLE' as const,
  byteLength: 12,
  contentSha256: '0'.repeat(64),
  sourceId: 'source-1',
  lastOutcome: 'NEW_COMMITTED' as const,
  lastScanGeneration: 1,
  updatedAtMs: 1,
});

function button(container: HTMLElement, label: string, index = 0): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].filter((candidate) => candidate.textContent === label)[index];
  if (!(found instanceof HTMLButtonElement)) throw new Error(`button not found: ${label} #${index}`);
  return found;
}

function enterPath(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  if (setter === undefined) throw new Error('missing native input value setter');
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('DirectorySyncPanel replaceable request ownership', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.resetAllMocks();
    mocks.refresh.mockResolvedValue(undefined);
    mocks.directoryBindings.mockResolvedValue({ bindings: [binding('binding-a', 'C:\\notes-a'), binding('binding-b', 'C:\\notes-b')], nextCursor: null });
    mocks.observeDurableOperation.mockResolvedValue({ kind: 'PAUSED', reason: 'AUTOMATIC_WINDOW_EXHAUSTED' });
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
    }
    if (failures.length > 0) throw new AggregateError(failures, 'directory fixture cleanup failed');
  });

  it.each(['bind', 'scan'].flatMap((action) => ['success', 'conflict', 'unknown'].map((outcome) => ({ action, outcome }))))(
    'starts no reads or observer after unmount during $action $outcome',
    async ({ action, outcome }) => {
      const pending = deferred<unknown>();
      const command = action === 'bind' ? mocks.bindDirectory : mocks.requestDirectoryScan;
      command.mockReturnValue(pending.promise);
      await act(async () => root.render(<DirectorySyncPanel locale="en" />));
      if (action === 'bind') {
        mocks.previewDirectoryBinding.mockResolvedValue({
          rootPath: 'C:\\new',
          identityAvailable: true,
          existingBindingId: null,
          totalFiles: 1,
          totalDirectories: 0,
          supportedFiles: 1,
          unsupportedFiles: 0,
          oversizeFiles: 0,
          unreadableDirectories: 0,
          truncated: false,
        });
        const input = container.querySelector<HTMLInputElement>('input[aria-label="Directory path"]');
        if (input === null) throw new Error('directory path missing');
        await act(async () => enterPath(input, 'C:\\new'));
        await act(async () => button(container, 'Preview directory').click());
        const confirm = container.querySelector<HTMLButtonElement>('[data-testid="directory-preview"] button');
        if (confirm === null) throw new Error('binding confirmation missing');
        await act(async () => confirm.click());
      } else {
        await act(async () => button(container, 'Scan now').click());
      }
      expect(command).toHaveBeenCalledTimes(1);
      await act(async () => root.render(null));
      await act(async () => {
        if (outcome === 'success') pending.resolve({ binding: binding('binding-a', 'C:\\new'), dataUses: [], scan: { operationId: 'scan-1' } });
        else
          pending.reject(
            outcome === 'conflict'
              ? new ApiCommandError('CONFLICT', 409, undefined)
              : new ApiCommandOutcomeUnknown(
                  action === 'bind' ? '/api/v1/directory-bindings' : '/api/v1/directory-bindings/binding-a/scans',
                  new Error('response lost'),
                ),
          );
      });
      expect(mocks.directoryBindings).toHaveBeenCalledTimes(1);
      expect(mocks.directoryBinding).not.toHaveBeenCalled();
      expect(mocks.observeDurableOperation).not.toHaveBeenCalled();
      expect(mocks.refresh).not.toHaveBeenCalled();
      expect(mocks.replaceDataUses).not.toHaveBeenCalled();
    },
  );

  it('ignores a scan observer FINAL delivered after unmount', async () => {
    const pending = deferred<{ kind: 'FINAL' }>();
    mocks.requestDirectoryScan.mockResolvedValue({ scan: { operationId: 'scan-1' } });
    mocks.observeDurableOperation.mockReturnValue(pending.promise);
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => button(container, 'Scan now').click());
    expect(mocks.observeDurableOperation).toHaveBeenCalledTimes(1);
    const signal = mocks.observeDurableOperation.mock.calls[0]?.[0].signal as AbortSignal;
    const calls = mocks.directoryBindings.mock.calls.length;
    await act(async () => root.render(null));
    expect(signal.aborted).toBe(true);
    await act(async () => pending.resolve({ kind: 'FINAL' }));
    expect(mocks.directoryBindings).toHaveBeenCalledTimes(calls);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it('aborts an obsolete path preview and ignores its late result', async () => {
    const oldPreview = deferred<{
      rootPath: string;
      identityAvailable: boolean;
      existingBindingId: null;
      totalFiles: number;
      totalDirectories: number;
      supportedFiles: number;
      unsupportedFiles: number;
      oversizeFiles: number;
      unreadableDirectories: number;
      truncated: boolean;
    }>();
    mocks.previewDirectoryBinding.mockReturnValue(oldPreview.promise);
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => Promise.resolve());
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Directory path"]');
    if (input === null) throw new Error('missing directory path input');
    await act(async () => {
      enterPath(input, 'C:\\old');
    });
    await act(async () => button(container, 'Preview directory').click());
    const signal = mocks.previewDirectoryBinding.mock.calls[0]?.[1] as AbortSignal | undefined;
    expect(signal).toBeInstanceOf(AbortSignal);
    await act(async () => {
      enterPath(input, 'C:\\new');
    });
    expect(signal?.aborted).toBe(true);
    await act(async () =>
      oldPreview.resolve({
        rootPath: 'C:\\old',
        identityAvailable: true,
        existingBindingId: null,
        totalFiles: 1,
        totalDirectories: 0,
        supportedFiles: 1,
        unsupportedFiles: 0,
        oversizeFiles: 0,
        unreadableDirectories: 0,
        truncated: false,
      }),
    );
    expect(container.querySelector('[data-testid="directory-preview"]')).toBeNull();
  });

  it('ignores an obsolete path preview rejection after the input is replaced', async () => {
    const obsolete = deferred<never>();
    mocks.previewDirectoryBinding.mockReturnValue(obsolete.promise);
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => Promise.resolve());
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Directory path"]');
    if (input === null) throw new Error('missing directory path input');
    await act(async () => enterPath(input, 'C:\\obsolete'));
    await act(async () => button(container, 'Preview directory').click());
    const signal = mocks.previewDirectoryBinding.mock.calls[0]?.[1] as AbortSignal | undefined;
    await act(async () => enterPath(input, 'C:\\current'));
    expect(signal?.aborted).toBe(true);
    await act(async () => obsolete.reject(new Error('obsolete preview failed')));
    expect(container.querySelector('[data-testid="directory-preview"]')).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('keeps entries bound to the live expansion when an older binding resolves last', async () => {
    const oldEntries = deferred<unknown>();
    const newEntries = deferred<unknown>();
    mocks.directoryBinding.mockImplementation((bindingId: string) => (bindingId === 'binding-a' ? oldEntries.promise : newEntries.promise));
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => Promise.resolve());
    await act(async () => button(container, 'Show entries', 0).click());
    const oldSignal = mocks.directoryBinding.mock.calls[0]?.[2] as AbortSignal | undefined;
    await act(async () => button(container, 'Show entries').click());
    expect(oldSignal?.aborted).toBe(true);
    await act(async () =>
      newEntries.resolve({
        binding: binding('binding-b', 'C:\\notes-b'),
        entries: [entry('b.md')],
        cursorState: 'CURRENT',
        nextCursor: null,
        totalEntries: 1,
      }),
    );
    expect(container.textContent).toContain('b.md');
    await act(async () =>
      oldEntries.resolve({
        binding: binding('binding-a', 'C:\\notes-a'),
        entries: [entry('a.md')],
        cursorState: 'CURRENT',
        nextCursor: null,
        totalEntries: 1,
      }),
    );
    expect(container.textContent).toContain('b.md');
    expect(container.textContent).not.toContain('a.md');
  });

  it('ends stale virtual navigation at the fresh page and uses its cursor on the next intent', async () => {
    const detail = { binding: binding('binding-a', 'C:\\notes-a'), totalEntries: 3 };
    mocks.directoryBinding
      .mockResolvedValueOnce({ ...detail, entries: [entry('old.md')], cursorState: 'CURRENT', nextCursor: 'old-page' })
      .mockResolvedValueOnce({ ...detail, entries: [entry('fresh.md')], cursorState: 'STALE_RESTARTED', nextCursor: 'fresh-page' })
      .mockRejectedValue(new Error('navigation must not restart itself'));
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => button(container, 'Show entries', 0).click());
    const first = container.querySelector<HTMLElement>('[data-virtual-index="0"]');
    if (first === null) throw new Error('missing directory entry');
    await act(async () => first.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })));
    expect(mocks.directoryBinding).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('fresh.md');
    expect(container.textContent).not.toContain('old.md');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[role="list"]')?.getAttribute('aria-busy')).toBe('false');
    mocks.directoryBinding.mockResolvedValueOnce({
      ...detail,
      entries: [entry('second.md'), entry('last.md')],
      cursorState: 'CURRENT',
      nextCursor: null,
    });
    const fresh = container.querySelector<HTMLElement>('[data-virtual-index="0"]');
    if (fresh === null) throw new Error('missing fresh directory entry');
    await act(async () => fresh.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })));
    expect(mocks.directoryBinding).toHaveBeenCalledTimes(3);
    expect(mocks.directoryBinding).toHaveBeenLastCalledWith('binding-a', { cursor: 'fresh-page' }, expect.any(AbortSignal));
    expect(container.textContent).toContain('last.md');
  });

  it('drops an obsolete page append when a scan observer replaces the binding list', async () => {
    const first = binding('binding-a', 'C:\\first');
    const refreshed = binding('binding-a', 'C:\\refreshed');
    const oldPage = deferred<unknown>();
    const refreshPage = deferred<unknown>();
    const observation = deferred<{ kind: 'FINAL' }>();
    mocks.directoryBindings
      .mockResolvedValueOnce({ bindings: [first], nextCursor: 'page-2' })
      .mockResolvedValueOnce({ bindings: [first], nextCursor: 'page-2' })
      .mockReturnValueOnce(oldPage.promise)
      .mockReturnValueOnce(refreshPage.promise);
    mocks.requestDirectoryScan.mockResolvedValue({ scan: { operationId: 'scan-1' } });
    mocks.observeDurableOperation.mockReturnValue(observation.promise);

    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => Promise.resolve());
    await act(async () => button(container, 'Scan now').click());
    await act(async () => button(container, 'Load more directories').click());
    const oldSignal = mocks.directoryBindings.mock.calls[2]?.[1] as AbortSignal | undefined;
    await act(async () => observation.resolve({ kind: 'FINAL' }));
    await act(async () => vi.waitFor(() => expect(mocks.directoryBindings).toHaveBeenCalledTimes(4)));
    expect(oldSignal?.aborted).toBe(true);
    await act(async () => refreshPage.resolve({ bindings: [refreshed], nextCursor: null }));
    await act(async () => oldPage.resolve({ bindings: [binding('binding-old', 'C:\\obsolete')], nextCursor: null }));
    expect(container.textContent).toContain('C:\\refreshed');
    expect(container.textContent).not.toContain('C:\\obsolete');
  });

  it('does not start a stale 409 refresh after Escape closes a retired target', async () => {
    const confirm = deferred<unknown>();
    mocks.retireDirectoryBinding.mockResolvedValueOnce({ executed: false, drainSourceCount: 1 }).mockReturnValueOnce(confirm.promise);
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => Promise.resolve());
    await act(async () => button(container, 'Retire binding', 0).click());
    const dialog = container.querySelector<HTMLElement>('[role="alertdialog"]');
    if (dialog === null) throw new Error('missing retire confirmation');
    await act(async () => button(container, 'Confirm retire').click());
    expect(button(container, 'Cancel').disabled).toBe(false);
    await act(async () => dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    await act(async () => confirm.reject(new ApiCommandError('DIRECTORY_RETIRE_STALE', 409, undefined)));
    expect(mocks.retireDirectoryBinding).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it.each(['success', 'conflict'] as const)('does not refresh a retired binding after unmount with %s', async (outcome) => {
    const pending = deferred<unknown>();
    mocks.retireDirectoryBinding.mockResolvedValueOnce({ executed: false, drainSourceCount: 1 }).mockReturnValueOnce(pending.promise);
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => button(container, 'Retire binding').click());
    await act(async () => button(container, 'Confirm retire').click());
    expect(mocks.retireDirectoryBinding).toHaveBeenCalledTimes(2);
    await act(async () => root.render(null));
    await act(async () => {
      if (outcome === 'success') pending.resolve({ executed: true, drainSourceCount: 1 });
      else pending.reject(new ApiCommandError('DIRECTORY_RETIRE_STALE', 409, undefined));
    });
    expect(mocks.retireDirectoryBinding).toHaveBeenCalledTimes(2);
    expect(mocks.directoryBindings).toHaveBeenCalledTimes(1);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it('publishes a failure from the current binding list request', async () => {
    mocks.directoryBindings.mockRejectedValueOnce(new Error('binding list failed'));
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull()));
    expect(container.querySelectorAll('[data-testid="directory-binding-row"]')).toHaveLength(0);
  });

  it('publishes a failure from the current binding page request', async () => {
    mocks.directoryBindings
      .mockResolvedValueOnce({ bindings: [binding('binding-a', 'C:\\notes-a')], nextCursor: 'page-2' })
      .mockRejectedValueOnce(new Error('binding page failed'));
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Load more directories')));
    await act(async () => button(container, 'Load more directories').click());
    await act(async () => vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull()));
    expect(container.textContent).toContain('C:\\notes-a');
  });

  it('ignores an obsolete binding page rejection after a scan refresh', async () => {
    const first = binding('binding-a', 'C:\\first');
    const refreshed = binding('binding-a', 'C:\\refreshed');
    const obsoletePage = deferred<never>();
    const refreshPage = deferred<unknown>();
    const observation = deferred<{ kind: 'FINAL' }>();
    mocks.directoryBindings
      .mockResolvedValueOnce({ bindings: [first], nextCursor: 'page-2' })
      .mockResolvedValueOnce({ bindings: [first], nextCursor: 'page-2' })
      .mockReturnValueOnce(obsoletePage.promise)
      .mockReturnValueOnce(refreshPage.promise);
    mocks.requestDirectoryScan.mockResolvedValue({ scan: { operationId: 'scan-1' } });
    mocks.observeDurableOperation.mockReturnValue(observation.promise);

    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => Promise.resolve());
    await act(async () => button(container, 'Scan now').click());
    await act(async () => button(container, 'Load more directories').click());
    const obsoleteSignal = mocks.directoryBindings.mock.calls[2]?.[1] as AbortSignal | undefined;
    await act(async () => observation.resolve({ kind: 'FINAL' }));
    await act(async () => vi.waitFor(() => expect(mocks.directoryBindings).toHaveBeenCalledTimes(4)));
    expect(obsoleteSignal?.aborted).toBe(true);
    await act(async () => refreshPage.resolve({ bindings: [refreshed], nextCursor: null }));
    await act(async () => obsoletePage.reject(new Error('obsolete binding page failed')));
    expect(container.textContent).toContain('C:\\refreshed');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('publishes a failure from the current path preview', async () => {
    mocks.previewDirectoryBinding.mockRejectedValueOnce(new Error('path preview failed'));
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => Promise.resolve());
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Directory path"]');
    if (input === null) throw new Error('missing directory path input');
    await act(async () => enterPath(input, 'C:\\failed-preview'));
    await act(async () => button(container, 'Preview directory').click());
    await act(async () => vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull()));
    expect(container.querySelector('[data-testid="directory-preview"]')).toBeNull();
  });

  it('isolates an obsolete entry rejection and publishes the current one', async () => {
    const obsoleteEntries = deferred<never>();
    const currentEntries = deferred<never>();
    mocks.directoryBinding.mockImplementation((bindingId: string) => (bindingId === 'binding-a' ? obsoleteEntries.promise : currentEntries.promise));
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => Promise.resolve());
    await act(async () => button(container, 'Show entries', 0).click());
    const obsoleteSignal = mocks.directoryBinding.mock.calls[0]?.[2] as AbortSignal | undefined;
    await act(async () => button(container, 'Show entries').click());
    expect(obsoleteSignal?.aborted).toBe(true);
    await act(async () => obsoleteEntries.reject(new Error('obsolete entries failed')));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => currentEntries.reject(new Error('current entries failed')));
    await act(async () => vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull()));
  });

  it('publishes a failure from the current retire preview', async () => {
    mocks.retireDirectoryBinding.mockRejectedValueOnce(new Error('retire preview failed'));
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => Promise.resolve());
    await act(async () => button(container, 'Retire binding', 0).click());
    await act(async () => vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull()));
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('closes a successfully retired target and publishes its completion notice', async () => {
    mocks.retireDirectoryBinding.mockResolvedValueOnce({ executed: false, drainSourceCount: 1 }).mockResolvedValueOnce({ executed: true, drainSourceCount: 1 });
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => Promise.resolve());
    await act(async () => button(container, 'Retire binding', 0).click());
    await act(async () => button(container, 'Confirm retire').click());
    await act(async () => vi.waitFor(() => expect(container.querySelector('[role="alertdialog"]')).toBeNull()));
    expect(container.textContent).toContain('Binding retired; Sources drained.');
  });

  it('keeps a current stale-retire conflict open with its refreshed drain denominator', async () => {
    mocks.retireDirectoryBinding
      .mockResolvedValueOnce({ executed: false, drainSourceCount: 1 })
      .mockRejectedValueOnce(new ApiCommandError('DIRECTORY_RETIRE_STALE', 409, undefined))
      .mockResolvedValueOnce({ executed: false, drainSourceCount: 3 });
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => Promise.resolve());
    await act(async () => button(container, 'Retire binding', 0).click());
    await act(async () => button(container, 'Confirm retire').click());
    await act(async () => vi.waitFor(() => expect(mocks.retireDirectoryBinding).toHaveBeenCalledTimes(3)));
    const dialog = container.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(dialog?.textContent).toContain('3');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('publishes a non-conflict failure from the current retire confirmation', async () => {
    mocks.retireDirectoryBinding.mockResolvedValueOnce({ executed: false, drainSourceCount: 1 }).mockRejectedValueOnce(new Error('retire confirmation failed'));
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => Promise.resolve());
    await act(async () => button(container, 'Retire binding', 0).click());
    await act(async () => button(container, 'Confirm retire').click());
    await act(async () => vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull()));
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
  });
});
