// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiCommandError } from '../../api/transport';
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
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
    vi.clearAllMocks();
    mocks.refresh.mockResolvedValue(undefined);
    mocks.directoryBindings.mockResolvedValue({ bindings: [binding('binding-a', 'C:\\notes-a'), binding('binding-b', 'C:\\notes-b')], nextCursor: null });
    mocks.observeDurableOperation.mockResolvedValue({ kind: 'PAUSED', reason: 'AUTOMATIC_WINDOW_EXHAUSTED' });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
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
