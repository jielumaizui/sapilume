// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiCommandError, ApiCommandOutcomeUnknown } from '../../api/transport';
import { DirectorySyncPanel } from './DirectorySyncPanel';

const mocks = vi.hoisted(() => ({
  directoryBindings: vi.fn(),
  directoryBindingByRoot: vi.fn(),
  directoryBinding: vi.fn(),
  previewDirectoryBinding: vi.fn(),
  bindDirectory: vi.fn(),
  requestDirectoryScan: vi.fn(),
  retireDirectoryBinding: vi.fn(),
  scanStatusRead: vi.fn(),
  refresh: vi.fn(),
  replaceDataUses: vi.fn(),
}));

vi.mock('../../api/directory-bindings-client', () => ({
  directoryBindingsClient: {
    directoryBindings: mocks.directoryBindings,
    directoryBindingByRoot: mocks.directoryBindingByRoot,
    directoryBinding: (id: string, query: { limit?: number }, signal: AbortSignal) =>
      query.limit === 1 ? mocks.scanStatusRead(id, query, signal) : mocks.directoryBinding(id, query, signal),
    previewDirectoryBinding: mocks.previewDirectoryBinding,
    bindDirectory: mocks.bindDirectory,
    requestDirectoryScan: mocks.requestDirectoryScan,
    retireDirectoryBinding: mocks.retireDirectoryBinding,
  },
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

const scan = (state: string, operationId = 'scan-1') => ({
  operationId,
  scanGeneration: 1,
  state,
  counts: { new: 0, changed: 0, moved: 0, missing: 0, unsupported: 0, gap: 0 },
  lastErrorCode: null,
  startedAtMs: 1,
  finishedAtMs: state === 'RUNNING' || state === 'PENDING' ? null : 2,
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
    mocks.directoryBindingByRoot.mockResolvedValue({ bindingId: null });
    mocks.directoryBindings.mockResolvedValue({ bindings: [binding('binding-a', 'C:\\notes-a'), binding('binding-b', 'C:\\notes-b')], nextCursor: null });
    mocks.scanStatusRead.mockImplementation(async (id: string) => ({
      binding: binding(id, `C:\\notes-${id}`),
      entries: [],
      nextCursor: null,
      totalEntries: 0,
    }));
    mocks.directoryBinding.mockImplementation(async (id: string) => ({
      binding: binding(id, `C:\\notes-${id}`),
      entries: [],
      nextCursor: null,
      totalEntries: 0,
    }));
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
      vi.useRealTimers();
    }
    if (failures.length > 0) throw new AggregateError(failures, 'directory fixture cleanup failed');
  });

  const submitUncertainBinding = async () => {
    mocks.previewDirectoryBinding.mockResolvedValue({
      rootPath: 'canonical-new-root',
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
    mocks.bindDirectory.mockRejectedValue(new ApiCommandOutcomeUnknown('/api/v1/directory-bindings', new Error('response lost')));
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => enterPath(container.querySelector<HTMLInputElement>('input[aria-label="Directory path"]')!, 'submitted-alias'));
    await act(async () => button(container, 'Preview directory').click());
    await act(async () => button(container, 'Authorize and bind').click());
  };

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
      expect(mocks.scanStatusRead).not.toHaveBeenCalled();
      expect(mocks.refresh).not.toHaveBeenCalled();
      expect(mocks.replaceDataUses).not.toHaveBeenCalled();
    },
  );

  it('ignores a terminal scan receipt delivered after unmount', async () => {
    const pending = deferred<unknown>();
    mocks.requestDirectoryScan.mockResolvedValue({ scan: { operationId: 'scan-1' } });
    mocks.scanStatusRead.mockReturnValue(pending.promise);
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => button(container, 'Scan now').click());
    expect(mocks.scanStatusRead).toHaveBeenCalledTimes(1);
    const signal = mocks.scanStatusRead.mock.calls[0]?.[2] as AbortSignal;
    const calls = mocks.directoryBindings.mock.calls.length;
    await act(async () => root.render(null));
    expect(signal.aborted).toBe(true);
    await act(async () => pending.resolve({ binding: { ...binding('binding-a', 'C:\\notes-a'), latestScan: scan('COMPLETED') } }));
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
    const observation = deferred<unknown>();
    mocks.directoryBindings
      .mockResolvedValueOnce({ bindings: [first], nextCursor: 'page-2' })
      .mockResolvedValueOnce({ bindings: [first], nextCursor: 'page-2' })
      .mockReturnValueOnce(oldPage.promise)
      .mockReturnValueOnce(refreshPage.promise);
    mocks.requestDirectoryScan.mockResolvedValue({ scan: { operationId: 'scan-1' } });
    mocks.scanStatusRead.mockReturnValue(observation.promise);

    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => Promise.resolve());
    await act(async () => button(container, 'Scan now').click());
    await act(async () => button(container, 'Load more directories').click());
    const oldSignal = mocks.directoryBindings.mock.calls[2]?.[1] as AbortSignal | undefined;
    await act(async () => observation.resolve({ binding: { ...first, latestScan: scan('COMPLETED') } }));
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
    const observation = deferred<unknown>();
    mocks.directoryBindings
      .mockResolvedValueOnce({ bindings: [first], nextCursor: 'page-2' })
      .mockResolvedValueOnce({ bindings: [first], nextCursor: 'page-2' })
      .mockReturnValueOnce(obsoletePage.promise)
      .mockReturnValueOnce(refreshPage.promise);
    mocks.requestDirectoryScan.mockResolvedValue({ scan: { operationId: 'scan-1' } });
    mocks.scanStatusRead.mockReturnValue(observation.promise);

    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => Promise.resolve());
    await act(async () => button(container, 'Scan now').click());
    await act(async () => button(container, 'Load more directories').click());
    const obsoleteSignal = mocks.directoryBindings.mock.calls[2]?.[1] as AbortSignal | undefined;
    await act(async () => observation.resolve({ binding: { ...first, latestScan: scan('COMPLETED') } }));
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

  it.each([
    ['en', 'This scan could not verify that the directory stayed unchanged. Scan again when the directory is stable.', 'Scan now'],
    ['zh', '本轮未能确认目录在扫描期间保持不变。目录稳定后可重新扫描。', '立即扫描'],
  ] as const)('explains an incomplete directory scan and leaves retry available in %s', async (locale, description, retry) => {
    const selected = {
      ...binding('binding-a', 'C:\\notes-a'),
      latestScan: {
        ...scan('COMPLETED_WITH_GAPS'),
        counts: { ...scan('COMPLETED_WITH_GAPS').counts, gap: 1 },
        lastErrorCode: 'DIRECTORY_ENTRY_CHANGED_MID_SCAN',
      },
    };
    mocks.directoryBindings.mockResolvedValue({ bindings: [selected], nextCursor: null });
    await act(async () => root.render(<DirectorySyncPanel locale={locale} />));
    expect(container.textContent).toContain(description);
    expect(button(container, retry).disabled).toBe(false);
    expect(mocks.requestDirectoryScan).not.toHaveBeenCalled();
  });

  it.each(['PENDING', 'RUNNING', 'COMPLETED', 'COMPLETED_WITH_GAPS', 'REVOKED', 'FAILED', null])(
    'recovers only the expanded binding latest %s receipt without starting another scan',
    async (state) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
      const selected = { ...binding('binding-a', 'C:\\notes-a'), latestScan: state === null ? null : scan(state) };
      mocks.directoryBindings.mockResolvedValue({ bindings: [selected, binding('binding-b', 'C:\\notes-b')], nextCursor: null });
      mocks.scanStatusRead.mockResolvedValue({ binding: selected });
      await act(async () => root.render(<DirectorySyncPanel locale="en" />));
      expect(mocks.scanStatusRead).not.toHaveBeenCalled();
      await act(async () => button(container, 'Show entries').click());
      expect(mocks.scanStatusRead).toHaveBeenCalledTimes(1);
      expect(mocks.scanStatusRead.mock.calls[0]?.slice(0, 2)).toEqual(['binding-a', { limit: 1 }]);
      await act(async () => vi.advanceTimersByTimeAsync(250));
      expect(mocks.scanStatusRead).toHaveBeenCalledTimes(state === 'PENDING' || state === 'RUNNING' ? 2 : 1);
      expect(mocks.requestDirectoryScan).not.toHaveBeenCalled();
      expect(mocks.bindDirectory).not.toHaveBeenCalled();
      expect(mocks.retireDirectoryBinding).not.toHaveBeenCalled();
    },
  );

  it('adopts a newer latest operation and refreshes entries only for the current expansion', async () => {
    mocks.directoryBindings
      .mockResolvedValueOnce({ bindings: [binding('binding-a', 'C:\\notes-a')], nextCursor: null })
      .mockResolvedValue({ bindings: [{ ...binding('binding-a', 'C:\\notes-a'), latestScan: scan('COMPLETED', 'new') }], nextCursor: null });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    mocks.scanStatusRead
      .mockResolvedValueOnce({ binding: { ...binding('binding-a', 'C:\\notes-a'), latestScan: scan('RUNNING', 'old') } })
      .mockResolvedValue({ binding: { ...binding('binding-a', 'C:\\notes-a'), latestScan: scan('COMPLETED', 'new') } });
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => button(container, 'Show entries').click());
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(mocks.scanStatusRead).toHaveBeenCalledTimes(2);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(mocks.directoryBinding).toHaveBeenCalledTimes(2);
    expect(mocks.directoryBinding.mock.calls.every(([id]) => id === 'binding-a')).toBe(true);
    expect(container.querySelector('[data-testid="directory-scan-summary"]')?.textContent).toContain('scan completed');
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(mocks.scanStatusRead).toHaveBeenCalledTimes(2);
  });

  it('keeps exhaustion explicit and rechecks the current receipt after manual continuation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    const receipt = { binding: { ...binding('binding-a', 'C:\\notes-a'), latestScan: scan('RUNNING') } };
    mocks.scanStatusRead.mockResolvedValue(receipt);
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => button(container, 'Show entries').click());
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(container.querySelector('[data-testid="directory-observation-paused"]')).not.toBeNull();
    const calls = mocks.scanStatusRead.mock.calls.length;
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    visibility.mockReturnValue('visible');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(mocks.scanStatusRead).toHaveBeenCalledTimes(calls);
    mocks.scanStatusRead.mockResolvedValue({ binding: { ...receipt.binding, latestScan: scan('COMPLETED') } });
    await act(async () => button(container, 'Check current status').click());
    expect(mocks.scanStatusRead).toHaveBeenCalledTimes(calls + 1);
    expect(container.querySelector('[data-testid="directory-observation-paused"]')).toBeNull();
    expect(mocks.requestDirectoryScan).not.toHaveBeenCalled();
  });
  it.each(['selection', 'hidden'] as const)('discards a terminal scan metadata refresh after %s invalidates its observation', async (boundary) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    const oldA = { ...binding('binding-a', 'root-a'), latestScan: scan('RUNNING', 'a-1') };
    const completedA = { ...oldA, latestScan: scan('COMPLETED', 'a-1') };
    const oldB = { ...binding('binding-b', 'root-b'), latestScan: scan('COMPLETED', 'b-1') };
    const currentB = { ...oldB, scanGeneration: 2, latestScan: { ...scan('RUNNING', 'b-2'), scanGeneration: 2 } };
    const obsolete = deferred<unknown>();
    mocks.directoryBindings.mockResolvedValueOnce({ bindings: [oldA, oldB], nextCursor: null }).mockReturnValue(obsolete.promise);
    mocks.scanStatusRead.mockImplementation(async (id: string) => ({ binding: id === 'binding-a' ? completedA : currentB }));
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => button(container, 'Show entries').click());
    expect(mocks.directoryBindings).toHaveBeenCalledTimes(2);
    const metadataSignal = mocks.directoryBindings.mock.calls[1]?.[1] as AbortSignal;
    if (boundary === 'selection') {
      await act(async () => button(container, 'Show entries').click());
      expect(container.querySelectorAll('[data-testid="directory-scan-summary"]')[1]?.textContent).toContain('#2');
    } else {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    }
    await act(async () =>
      obsolete.resolve({
        bindings: [boundary === 'selection' ? completedA : { ...oldA, latestScan: { ...scan('RUNNING', 'a-2'), scanGeneration: 2 } }, oldB],
        nextCursor: null,
      }),
    );
    expect.soft(metadataSignal.aborted).toBe(true);
    const summaries = container.querySelectorAll('[data-testid="directory-scan-summary"]');
    if (boundary === 'selection') expect(summaries[1]?.textContent).toContain('#2');
    else expect(summaries[0]?.textContent).toContain('scan completed');
    expect(mocks.requestDirectoryScan).not.toHaveBeenCalled();
  });
  it('discards a terminal scan entry refresh after the page is hidden', async () => {
    const obsolete = deferred<unknown>();
    const old = { ...binding('binding-a', 'root-a'), latestScan: scan('RUNNING') };
    const current = { ...old, latestScan: scan('COMPLETED') };
    mocks.directoryBindings.mockResolvedValueOnce({ bindings: [old], nextCursor: null }).mockResolvedValue({ bindings: [current], nextCursor: null });
    mocks.scanStatusRead.mockResolvedValue({ binding: current });
    mocks.directoryBinding.mockResolvedValueOnce({ binding: old, entries: [], nextCursor: null, totalEntries: 0 }).mockReturnValue(obsolete.promise);
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => button(container, 'Show entries').click());
    expect(mocks.directoryBinding).toHaveBeenCalledTimes(2);
    const entrySignal = mocks.directoryBinding.mock.calls[1]?.[2] as AbortSignal;
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    await act(async () => obsolete.resolve({ binding: current, entries: [entry('late.md')], nextCursor: null, totalEntries: 1 }));
    expect.soft(entrySignal.aborted).toBe(true);
    expect(container.textContent).not.toContain('late.md');
    expect(mocks.requestDirectoryScan).not.toHaveBeenCalled();
  });
  it.each(['lost-response', 'server-error'] as const)('observes the requested binding after a scan %s without replay', async (failure) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    mocks.scanStatusRead.mockImplementation(async (id: string) => ({ binding: { ...binding(id, id), latestScan: scan('RUNNING', `scan-${id}`) } }));
    mocks.requestDirectoryScan.mockRejectedValue(
      failure === 'lost-response'
        ? new ApiCommandOutcomeUnknown('/api/v1/directory-bindings/binding-b/scan', new Error('response lost'))
        : new ApiCommandError('INTERNAL_ERROR', 500, undefined),
    );
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => button(container, 'Show entries').click());
    await act(async () => button(container, 'Scan now', 1).click());
    expect(mocks.requestDirectoryScan).toHaveBeenCalledExactlyOnceWith('binding-b');
    expect(mocks.scanStatusRead).toHaveBeenLastCalledWith('binding-b', { limit: 1 }, expect.any(AbortSignal));
    expect(container.querySelectorAll('[data-testid="directory-binding-row"]')[1]?.textContent).toContain('Hide entries');
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });
  it('retains the selected later-page binding across terminal refresh without duplicating its later page', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    const first = binding('binding-a', 'root-a');
    const selected = { ...binding('binding-b', 'root-b'), latestScan: scan('RUNNING', 'scan-b') };
    mocks.directoryBindings.mockImplementation(async (query: { cursor?: string }) =>
      query.cursor === undefined ? { bindings: [first], nextCursor: 'page-b' } : { bindings: [selected], nextCursor: null },
    );
    mocks.scanStatusRead.mockResolvedValue({ binding: selected });
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => button(container, 'Load more directories').click());
    await act(async () => button(container, 'Show entries', 1).click());
    mocks.scanStatusRead.mockResolvedValue({ binding: { ...selected, latestScan: scan('COMPLETED', 'scan-b') } });
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(container.querySelectorAll('[data-testid="directory-binding-row"]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-testid="directory-scan-summary"]')[1]?.textContent).toContain('scan completed');
    await act(async () => button(container, 'Load more directories').click());
    expect(container.querySelectorAll('[data-testid="directory-binding-row"]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-testid="directory-scan-summary"]')[1]?.textContent).toContain('scan completed');
    expect(mocks.requestDirectoryScan).not.toHaveBeenCalled();
  });
  it.each(['lost-response', 'server-error'] as const)('observes the newly bound canonical root after a bind %s without replay', async (failure) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    mocks.directoryBindings.mockResolvedValue({ bindings: [binding('binding-a', 'old-root')], nextCursor: 'more-bindings' });
    mocks.previewDirectoryBinding.mockResolvedValue({
      rootPath: 'canonical-new-root',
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
    mocks.bindDirectory.mockRejectedValue(
      failure === 'lost-response'
        ? new ApiCommandOutcomeUnknown('/api/v1/directory-bindings', new Error('response lost'))
        : new ApiCommandError('INTERNAL_ERROR', 500, undefined),
    );
    mocks.directoryBindingByRoot.mockResolvedValue({ bindingId: 'new-binding' });
    mocks.scanStatusRead.mockImplementation(async (id: string) => ({
      binding: { ...binding(id, id === 'new-binding' ? 'canonical-new-root' : 'old-root'), latestScan: scan('RUNNING', `scan-${id}`) },
    }));
    await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    await act(async () => button(container, 'Show entries').click());
    await act(async () => enterPath(container.querySelector<HTMLInputElement>('input[aria-label="Directory path"]')!, 'submitted-alias'));
    await act(async () => button(container, 'Preview directory').click());
    await act(async () => button(container, 'Authorize and bind').click());
    expect(mocks.directoryBindingByRoot).toHaveBeenCalledExactlyOnceWith('canonical-new-root', expect.any(AbortSignal));
    expect(mocks.scanStatusRead).toHaveBeenLastCalledWith('new-binding', { limit: 1 }, expect.any(AbortSignal));
    const selected = [...container.querySelectorAll('[data-testid="directory-binding-row"]')].find((row) => row.textContent?.includes('canonical-new-root'));
    expect(selected?.textContent).toContain('Hide entries');
    expect(mocks.bindDirectory).toHaveBeenCalledExactlyOnceWith({ rootPath: 'submitted-alias' });
    expect(mocks.requestDirectoryScan).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('keeps an unmatched root unconfirmed and only re-reads it on manual continuation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    await submitUncertainBinding();
    expect(container.querySelector('[data-testid="directory-binding-unconfirmed"]')?.textContent).toContain('canonical-new-root');
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(mocks.directoryBindingByRoot).toHaveBeenCalledTimes(1);
    expect(mocks.bindDirectory).toHaveBeenCalledTimes(1);
    mocks.directoryBindingByRoot.mockResolvedValue({ bindingId: 'binding-b' });
    await act(async () => button(container, 'Check current status').click());
    expect(mocks.directoryBindingByRoot).toHaveBeenCalledTimes(2);
    expect(mocks.scanStatusRead).toHaveBeenLastCalledWith('binding-b', { limit: 1 }, expect.any(AbortSignal));
    expect(mocks.requestDirectoryScan).not.toHaveBeenCalled();
  });
  it('retries a transient root read without repeating the binding command', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    mocks.directoryBindingByRoot.mockRejectedValueOnce(new TypeError('temporary read failure')).mockResolvedValue({ bindingId: 'binding-b' });
    await submitUncertainBinding();
    expect(mocks.directoryBindingByRoot).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(mocks.directoryBindingByRoot).toHaveBeenCalledTimes(2);
    expect(mocks.scanStatusRead).toHaveBeenLastCalledWith('binding-b', { limit: 1 }, expect.any(AbortSignal));
    expect(mocks.bindDirectory).toHaveBeenCalledTimes(1);
    expect(mocks.requestDirectoryScan).not.toHaveBeenCalled();
  });
  it.each(['hidden', 'selection', 'unmount'] as const)('discards a late root lookup after %s invalidates its selection', async (reason) => {
    const pending = deferred<{ bindingId: string | null }>();
    mocks.directoryBindingByRoot.mockReturnValue(pending.promise);
    await submitUncertainBinding();
    const signal = mocks.directoryBindingByRoot.mock.calls[0]![1] as AbortSignal;
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    if (reason === 'hidden') {
      visibility.mockReturnValue('hidden');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    } else if (reason === 'selection') {
      await act(async () => button(container, 'Show entries').click());
    } else {
      await act(async () => root.unmount());
      root = createRoot(container);
      await act(async () => root.render(<DirectorySyncPanel locale="en" />));
    }
    expect(signal.aborted).toBe(true);
    await act(async () => pending.resolve({ bindingId: 'late-binding' }));
    expect(mocks.scanStatusRead.mock.calls.some(([id]) => id === 'late-binding')).toBe(false);
    expect(mocks.bindDirectory).toHaveBeenCalledTimes(1);
    if (reason === 'hidden') {
      mocks.directoryBindingByRoot.mockResolvedValue({ bindingId: 'binding-b' });
      visibility.mockReturnValue('visible');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      expect(mocks.scanStatusRead).toHaveBeenLastCalledWith('binding-b', { limit: 1 }, expect.any(AbortSignal));
    }
  });
});
