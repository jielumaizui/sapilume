// @vitest-environment happy-dom

import type { SourceFoldersResponse, SourceLibraryResponse } from '@sapilume/core/control-center/sources-contract';
import { act, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiCommandError } from '../api/transport';
import { cacheProtection } from '../display-cache/read-model-cache';
import { sessionFixture } from '../test-support/session-fixture';
import SourcesPage from './SourcesPage';

const mocks = vi.hoisted(() => ({
  sources: vi.fn(),
  readCachedResponse: vi.fn(),
  sourceFolders: vi.fn(),
  openInspector: vi.fn(),
  createSourceFolder: vi.fn(),
  updateSourceFolder: vi.fn(),
  deleteSourceFolder: vi.fn(),
  refresh: vi.fn(),
  purge: vi.fn(),
}));
let currentSession = sessionFixture();
vi.mock('../session/SessionProvider', () => ({ useSession: () => ({ session: currentSession, refresh: mocks.refresh }) }));
vi.mock('../inspector/InspectorProvider', () => ({ useInspector: () => ({ openInspector: mocks.openInspector }) }));
vi.mock('../api/sources-client', () => ({
  sourcesClient: {
    sources: mocks.sources,
    sourceFolders: mocks.sourceFolders,
    createSourceFolder: mocks.createSourceFolder,
    updateSourceFolder: mocks.updateSourceFolder,
    deleteSourceFolder: mocks.deleteSourceFolder,
  },
}));
vi.mock('../display-cache/read-model-cache', async (original) => ({
  ...(await original<typeof import('../display-cache/read-model-cache')>()),
  readCachedResponse: mocks.readCachedResponse,
  cacheResponse: async () => undefined,
  purgeSessionCacheSpace: mocks.purge,
}));
vi.mock('../features/conversation-history/ConversationHistoryPanel', () => ({ ConversationHistoryPanel: () => null }));
vi.mock('../features/directory-sync/DirectorySyncPanel', () => ({ DirectorySyncPanel: () => null }));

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
    reject(new Error('Sources fixture disposed'));
    return settled;
  });
  return { promise, resolve, reject };
}

function sourcePage(index: number, nextCursor: string | null, totalCount = 3): SourceLibraryResponse {
  return {
    rows: [
      {
        sourceId: `source-${index}`,
        sourceKind: 'FILE',
        originAgentId: null,
        latestRevisionId: `revision-${index}`,
        latestRevisionSeq: 1,
        latestRevisionKind: 'FILE_IMPORT',
        displayName: index === 1 ? 'Private old Source' : `Page ${index}`,
        folderId: 'folder-1',
        folderPath: 'Private old folder',
        organizationRevision: 1,
        receivedAtMs: 1,
        sourceGeneration: 1,
        lifecycleState: 'ACTIVE',
        evidenceSpanCount: 1,
        referencedOperationCount: 0,
        coverageState: 'PROCESSED',
      },
    ],
    totalCount,
    nextCursor,
    exactQuoteReadiness: 'CURRENT',
    readModel: currentSession.readModels.sources,
  };
}

describe('SourcesPage read revision', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    currentSession = sessionFixture();
    mocks.readCachedResponse.mockReset().mockImplementation(async () => ({ protection: cacheProtection(currentSession, 'sources'), value: null }));
    mocks.sources.mockReset();
    mocks.sourceFolders.mockReset();
    mocks.openInspector.mockReset();
    mocks.createSourceFolder.mockReset();
    mocks.updateSourceFolder.mockReset();
    mocks.deleteSourceFolder.mockReset();
    mocks.refresh.mockReset().mockResolvedValue(undefined);
    mocks.purge.mockReset().mockResolvedValue(undefined);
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
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Sources fixture cleanup failed');
  });

  const renderPage = () =>
    root.render(
      <MemoryRouter>
        <SourcesPage eyebrow="Sources" title="Sources" displayTitle="Sources" gardenPath="/" dataPrivacyPath="/data-privacy" />
      </MemoryRouter>,
    );
  const requestEnd = () => container.querySelector('[role="list"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
  const field = (name: string) => {
    const control = [...container.querySelectorAll('label')].find((label) => label.querySelector('span')?.textContent === name)?.querySelector('input, select');
    if (!(control instanceof HTMLInputElement) && !(control instanceof HTMLSelectElement)) throw new Error(`missing field ${name}`);
    return control;
  };
  const changeField = (name: string, value: string) => {
    const control = field(name);
    if (control instanceof HTMLInputElement) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(control, value);
      control.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      control.value = value;
      control.dispatchEvent(new Event('change', { bubbles: true }));
    }
  };
  const clickCommand = (name: string) => {
    const button = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === name);
    if (button === undefined || button.disabled) throw new Error(`unavailable command ${name}`);
    button.click();
  };
  const folder = { folderId: 'folder-1', parentFolderId: null, displayName: 'First folder', folderRevision: 1 };
  const prepareFolders = () => {
    mocks.sources.mockResolvedValue({ ...sourcePage(2, null), rows: [], totalCount: 0 });
    mocks.sourceFolders.mockResolvedValue({ folders: [folder, { ...folder, folderId: 'folder-2', displayName: 'Second folder' }] });
  };

  it.each(['permissionGeneration', 'deletionGeneration', 'schemaVersion', 'identity', 'unconfirmed'] as const)(
    'clears old rows and folder options on a fresh %s confirmation while Provider is unchanged',
    async (change) => {
      vi.useFakeTimers();
      const foldersPending = deferred<{ folders: (typeof folder)[] }>();
      mocks.sourceFolders.mockResolvedValueOnce({ folders: [folder] }).mockReturnValue(foldersPending.promise);
      const first = sourcePage(1, null, 1);
      const updating = { ...first, readModel: { ...first.readModel, readiness: 'UPDATING' as const, backlogCount: 1 } };
      let release!: (value: typeof first) => void;
      const pending = new Promise<typeof first>((resolve) => {
        release = resolve;
      });
      mocks.sources.mockResolvedValueOnce(updating).mockReturnValue(pending);
      try {
        await act(async () => renderPage());
        expect(container.querySelectorAll('[role="listitem"]')).toHaveLength(1);
        expect(container.textContent).toContain('First folder');
        const oldFolderSignal = mocks.sourceFolders.mock.calls[0]![0] as AbortSignal;
        if (change === 'unconfirmed') mocks.readCachedResponse.mockRejectedValueOnce(new Error('SESSION_UNCONFIRMED'));
        else
          mocks.readCachedResponse.mockResolvedValueOnce({
            protection: {
              ...cacheProtection(currentSession, 'sources'),
              ...(change === 'identity' ? { sessionId: 'replaced-session' } : { [change]: currentSession.readModels.sources[change] + 1 }),
            },
            value: null,
          });
        await act(async () => vi.advanceTimersByTime(250));
        expect(container.querySelectorAll('[role="listitem"]')).toHaveLength(0);
        expect(container.textContent).not.toContain('First folder');
        expect(oldFolderSignal.aborted).toBe(true);
        expect(mocks.sourceFolders).toHaveBeenCalledTimes(change === 'identity' || change === 'unconfirmed' ? 1 : 2);
        expect(mocks.sources).toHaveBeenCalledTimes(change === 'identity' || change === 'unconfirmed' ? 1 : 2);
      } finally {
        await act(async () => release({ ...first, rows: [], totalCount: 0 }));
        vi.useRealTimers();
      }
    },
  );

  it('retains newly protected Source rows and folders across repeated confirmation while Provider stays old', async () => {
    vi.useFakeTimers();
    const first = sourcePage(1, null, 1);
    const next = {
      ...sourcePage(2, null, 1),
      readModel: {
        ...first.readModel,
        permissionGeneration: currentSession.readModels.sources.permissionGeneration + 1,
        readiness: 'UPDATING' as const,
        backlogCount: 1,
      },
    };
    const pending = deferred<typeof first>();
    mocks.sourceFolders.mockResolvedValue({ folders: [folder] });
    mocks.sources.mockResolvedValueOnce(next).mockReturnValue(pending.promise);
    mocks.readCachedResponse.mockResolvedValue({
      protection: { ...cacheProtection(currentSession, 'sources'), permissionGeneration: currentSession.readModels.sources.permissionGeneration + 1 },
      value: null,
    });
    try {
      await act(async () => renderPage());
      expect(container.textContent).toContain('Page 2');
      expect(mocks.sourceFolders).toHaveBeenCalledTimes(2);
      await act(async () => vi.advanceTimersByTime(250));
      expect(mocks.sources).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain('Page 2');
      expect(container.textContent).toContain('First folder');
      expect(mocks.sourceFolders).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => pending.resolve({ ...next, readModel: { ...next.readModel, readiness: 'CURRENT', backlogCount: 0 } }));
      vi.useRealTimers();
    }
  });

  it('discards a late old folder read and automatically adopts one read at the confirmed protection', async () => {
    vi.useFakeTimers();
    const first = sourcePage(1, null, 1);
    const oldFolders = deferred<{ folders: (typeof folder)[] }>(),
      newFolders = deferred<{ folders: (typeof folder)[] }>();
    mocks.sourceFolders.mockReturnValueOnce(oldFolders.promise).mockReturnValue(newFolders.promise);
    mocks.sources.mockResolvedValue({ ...first, readModel: { ...first.readModel, readiness: 'UPDATING', backlogCount: 1 } });
    try {
      await act(async () => renderPage());
      const oldSignal = mocks.sourceFolders.mock.calls[0]![0] as AbortSignal;
      mocks.readCachedResponse.mockResolvedValue({ protection: { ...cacheProtection(currentSession, 'sources'), deletionGeneration: 1 }, value: null });
      await act(async () => vi.advanceTimersByTime(250));
      expect(oldSignal.aborted).toBe(true);
      await act(async () => oldFolders.resolve({ folders: [folder] }));
      expect(container.textContent).not.toContain('First folder');
      await act(async () => newFolders.resolve({ folders: [{ ...folder, displayName: 'Confirmed folder' }] }));
      expect(container.textContent).toContain('Confirmed folder');
      await act(async () => vi.advanceTimersByTime(250));
      expect(mocks.sourceFolders).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retires a folder command UI receipt when an in-flight session confirmation changes protection', async () => {
    vi.useFakeTimers();
    const first = sourcePage(1, null, 1);
    const protection = { ...cacheProtection(currentSession, 'sources'), permissionGeneration: currentSession.readModels.sources.permissionGeneration + 1 };
    const confirmation = deferred<{ protection: typeof protection; value: null }>();
    const command = deferred<typeof folder>();
    mocks.sourceFolders.mockResolvedValue({ folders: [folder] });
    mocks.sources.mockResolvedValue({ ...first, readModel: { ...first.readModel, readiness: 'UPDATING', backlogCount: 1 } });
    mocks.createSourceFolder.mockReturnValue(command.promise);
    try {
      await act(async () => renderPage());
      await act(async () => changeField('New folder name', 'Submitted old command'));
      await act(async () => clickCommand('New folder'));
      expect(mocks.createSourceFolder).toHaveBeenCalledOnce();
      mocks.readCachedResponse.mockReturnValueOnce(confirmation.promise);
      currentSession = { ...currentSession };
      await act(async () => renderPage());
      await act(async () => confirmation.resolve({ protection, value: null }));
      await act(async () => command.resolve({ ...folder, folderId: 'late-created', displayName: 'Late committed folder' }));
      expect(container.textContent).not.toContain('Late committed folder');
      expect(mocks.purge).not.toHaveBeenCalled();
      expect(mocks.refresh).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles native folder navigation without consuming modified shortcuts', async () => {
    prepareFolders();
    await act(async () => renderPage());
    const selector = field('Folder');
    for (const key of ['End', 'Home', 'ArrowDown', 'ArrowUp', 'PageDown', 'PageUp']) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      await act(async () => selector.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(true);
      expect(selector.value).toBe(['End', 'PageDown'].includes(key) ? 'folder-2' : key === 'ArrowDown' ? 'folder-1' : '');
    }
    for (const modifier of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey']) {
      const event = new KeyboardEvent('keydown', { key: 'End', [modifier]: true, bubbles: true, cancelable: true });
      await act(async () => selector.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
      expect(selector.value).toBe('');
    }
  });

  it.each([100, 1_000, 10_000])(
    'renders and selects a %i-level folder tree without a stack or descendant-scan failure',
    async (depth) => {
      const folders = Array.from({ length: depth }, (_, index) => ({
        folderId: `deep-${index}`,
        parentFolderId: index === 0 ? null : `deep-${index - 1}`,
        displayName: `Folder ${String(index).padStart(5, '0')}`,
        folderRevision: 1,
      }));
      mocks.sourceFolders.mockResolvedValue({ folders });
      mocks.sources.mockResolvedValue({ ...sourcePage(0, null), rows: [], totalCount: 0 });
      await act(async () => renderPage());
      if (depth <= 1_000) {
        const selector = field('Folder') as HTMLSelectElement;
        expect(selector.options).toHaveLength(depth + 1);
        expect(selector.options[1]?.value).toBe('deep-0');
        expect(selector.options[depth]?.value).toBe(`deep-${depth - 1}`);
        await act(async () => changeField('Folder', 'deep-0'));
      } else {
        const selector = container.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
        expect(selector.textContent).toBe('All Sources');
        const press = (key: string) => selector.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        await act(async () => press('End'));
        expect(field('Name').value).toBe('Folder 09999');
        await act(async () => press('Home'));
        await act(async () => press('ArrowDown'));
        expect(container.querySelectorAll('option').length).toBeLessThan(30);
      }
      expect((field('Parent folder') as HTMLSelectElement).options).toHaveLength(1);
      expect(field('Name').value).toBe('Folder 00000');
    },
    20_000,
  );

  it('reports invalid hierarchy data while keeping affected Sources filterable and healthy folders editable', async () => {
    const invalid = { ...folder, folderId: 'cycle', parentFolderId: 'cycle', displayName: 'Cyclic folder' };
    mocks.sourceFolders.mockResolvedValue({ folders: [folder, invalid] });
    const page = sourcePage(0, null);
    mocks.sources.mockResolvedValue({ ...page, rows: [{ ...page.rows[0]!, folderId: invalid.folderId }] });
    await act(async () => renderPage());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('1 folders have invalid hierarchy data');
    expect(container.textContent).toContain('Folder path unavailable');
    await act(async () => changeField('Folder', invalid.folderId));
    expect(mocks.sources.mock.calls.at(-1)?.[0]).toMatchObject({ folderId: invalid.folderId });
    await act(async () => changeField('New folder name', 'Child'));
    for (const name of ['New child', 'Save name and location', 'Delete folder']) {
      expect([...container.querySelectorAll('button')].find((button) => button.textContent === name)?.disabled).toBe(true);
    }
    await act(async () => changeField('Folder', folder.folderId));
    expect((field('Parent folder') as HTMLSelectElement).options).toHaveLength(1);
    expect([...container.querySelectorAll('button')].find((button) => button.textContent === 'Save name and location')?.disabled).toBe(false);
  });

  it.each(
    ['create', 'update', 'delete'].flatMap((action) =>
      ['session', 'unmount'].flatMap((cut) => ['success', 'conflict'].map((outcome) => ({ action, cut, outcome }))),
    ),
  )('ignores retired folder command $action $outcome after $cut', async ({ action, cut, outcome }) => {
    prepareFolders();
    const pending = deferred<unknown>();
    const command = action === 'create' ? mocks.createSourceFolder : action === 'update' ? mocks.updateSourceFolder : mocks.deleteSourceFolder;
    command.mockReturnValue(pending.promise);
    try {
      await act(async () => renderPage());
      await act(async () => changeField('Folder', 'folder-1'));
      await act(async () => changeField('New folder name', 'Submitted name'));
      await act(async () => clickCommand(action === 'create' ? 'New child' : action === 'update' ? 'Save name and location' : 'Delete folder'));
      expect(command).toHaveBeenCalledTimes(1);
      await act(async () => {
        if (cut === 'unmount') root.render(null);
        else {
          currentSession = { ...currentSession, sessionId: 'replacement-session' };
          renderPage();
        }
      });
      if (cut === 'session') await act(async () => changeField('New folder name', 'Current draft'));
      await act(async () => {
        if (outcome === 'conflict') pending.reject(new ApiCommandError('SOURCE_FOLDER_REVISION_CONFLICT', 409, undefined));
        else pending.resolve(action === 'delete' ? { reparentedFolders: [] } : { ...folder, displayName: 'Old command result' });
        await pending.promise.catch(() => undefined);
      });
      expect(mocks.purge).not.toHaveBeenCalled();
      expect(mocks.refresh).not.toHaveBeenCalled();
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.textContent).not.toContain('Old command result');
      if (cut === 'session') expect(field('New folder name').value).toBe('Current draft');
    } finally {
      await act(async () => {
        pending.resolve({ ...folder, reparentedFolders: [] });
        await pending.promise.catch(() => undefined);
      });
    }
  });

  it('preserves a newer create draft when the submitted folder commits', async () => {
    prepareFolders();
    const pending = deferred<unknown>();
    mocks.createSourceFolder.mockReturnValue(pending.promise);
    try {
      await act(async () => renderPage());
      await act(async () => changeField('New folder name', 'Submitted'));
      await act(async () => clickCommand('New folder'));
      await act(async () => changeField('New folder name', 'New draft'));
      await act(async () => pending.resolve({ ...folder, folderId: 'created', displayName: 'Submitted' }));
      expect(field('New folder name').value).toBe('New draft');
      expect(container.textContent).toContain('Submitted');
    } finally {
      await act(async () => {
        pending.resolve(folder);
        await pending.promise;
      });
    }
  });

  it('preserves a newer folder selection while invalidating a completed delete', async () => {
    prepareFolders();
    const pending = deferred<unknown>();
    mocks.deleteSourceFolder.mockReturnValue(pending.promise);
    try {
      await act(async () => renderPage());
      await act(async () => changeField('Folder', 'folder-1'));
      await act(async () => clickCommand('Delete folder'));
      await act(async () => changeField('Folder', 'folder-2'));
      await act(async () => pending.resolve({ reparentedFolders: [] }));
      expect(field('Folder').value).toBe('folder-2');
      expect(field('Name').value).toBe('Second folder');
      expect(mocks.purge).toHaveBeenCalledExactlyOnceWith(currentSession, 'sources');
      expect(mocks.refresh).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        pending.resolve({ reparentedFolders: [] });
        await pending.promise;
      });
    }
  });

  it('does not refresh the retired session after its cache purge settles', async () => {
    prepareFolders();
    const purge = deferred<void>();
    mocks.purge.mockReturnValue(purge.promise);
    mocks.updateSourceFolder.mockResolvedValue({ ...folder, folderRevision: 2 });
    try {
      await act(async () => renderPage());
      await act(async () => changeField('Folder', 'folder-1'));
      await act(async () => clickCommand('Save name and location'));
      expect(mocks.purge).toHaveBeenCalledTimes(1);
      await act(async () => {
        currentSession = { ...currentSession, sessionId: 'new-session' };
        renderPage();
      });
      await act(async () => purge.resolve());
      expect(mocks.refresh).not.toHaveBeenCalled();
      expect(container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      await act(async () => {
        purge.resolve();
        await purge.promise;
      });
    }
  });

  it('sends the active Source filters and renders the current nested folder path', async () => {
    const parent = { ...folder, folderId: 'parent', displayName: 'Parent' };
    const child = { ...folder, folderId: 'child', parentFolderId: parent.folderId, displayName: 'Child' };
    const filtered = sourcePage(1, null, 1);
    mocks.sources.mockResolvedValue({
      ...filtered,
      rows: [{ ...filtered.rows[0]!, displayName: null, folderId: child.folderId }],
    });
    mocks.sourceFolders.mockResolvedValue({ folders: [parent, child] });

    await act(async () => renderPage());
    await act(async () => {
      changeField('Sources', 'FILE');
      changeField('Processing status', 'FAILED');
      changeField('Folder', child.folderId);
      changeField('Received after', '2026-09-10T08:00');
      changeField('Received before', '2026-09-10T09:00');
    });

    expect(mocks.sources.mock.calls.at(-1)?.[0]).toMatchObject({
      sourceKind: 'FILE',
      coverageState: 'FAILED',
      folderId: child.folderId,
      receivedAfterMs: Date.parse('2026-09-10T08:00'),
      receivedBeforeMs: Date.parse('2026-09-10T09:00'),
    });
    expect(container.textContent).toContain('FILE');
    expect(container.textContent).toContain('Parent / Child');
  });

  it('includes Web Sources in the type filter', async () => {
    mocks.sources.mockResolvedValue({ ...sourcePage(0, null), rows: [], totalCount: 0 });
    mocks.sourceFolders.mockResolvedValue({ folders: [] });
    await act(async () => renderPage());
    await act(async () => changeField('Sources', 'WEB'));
    expect(mocks.sources.mock.calls.at(-1)?.[0]).toMatchObject({ sourceKind: 'WEB' });
  });

  it('installs a delete response before the next child CAS command without refetching folders', async () => {
    const parent = { ...folder, folderId: 'parent', displayName: 'Parent' };
    const child = { ...folder, folderId: 'child', parentFolderId: parent.folderId, displayName: 'Child' };
    const other = { ...folder, folderId: 'other', displayName: 'Other' };
    const page = sourcePage(1, null, 2);
    mocks.sources.mockResolvedValue({
      ...page,
      rows: [
        { ...page.rows[0]!, folderId: parent.folderId },
        { ...page.rows[0]!, sourceId: 'source-other', folderId: other.folderId },
      ],
    });
    mocks.sourceFolders.mockResolvedValue({ folders: [parent, child, other] });
    mocks.deleteSourceFolder.mockImplementation(async () => {
      mocks.sources.mockResolvedValue({
        ...page,
        rows: [
          { ...page.rows[0]!, folderId: null },
          { ...page.rows[0]!, sourceId: 'source-other', folderId: other.folderId },
        ],
      });
      return { deleted: true, reparentedFolders: [{ ...child, parentFolderId: null, folderRevision: 2 }] };
    });
    mocks.updateSourceFolder.mockResolvedValue({ ...child, parentFolderId: null, displayName: 'Renamed child', folderRevision: 3 });

    await act(async () => renderPage());
    await act(async () => changeField('Folder', parent.folderId));
    await act(async () => clickCommand('Delete folder'));

    expect(mocks.deleteSourceFolder).toHaveBeenCalledExactlyOnceWith({ folderId: parent.folderId, expectedFolderRevision: 1 });
    expect(mocks.sourceFolders).toHaveBeenCalledTimes(1);
    expect(field('Folder').value).toBe('');
    expect(container.textContent).toContain('Unfiled');
    expect(container.textContent).toContain('Other');

    await act(async () => changeField('Folder', child.folderId));
    await act(async () => changeField('Name', 'Renamed child'));
    await act(async () => clickCommand('Save name and location'));
    expect(mocks.updateSourceFolder).toHaveBeenCalledExactlyOnceWith({
      folderId: child.folderId,
      parentFolderId: null,
      displayName: 'Renamed child',
      expectedFolderRevision: 2,
    });
    expect(field('Name').value).toBe('Renamed child');
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });

  it('returns delete focus after the folder count crosses from the large picker to a native selector', async () => {
    mocks.sourceFolders.mockResolvedValue({
      folders: Array.from({ length: 1_001 }, (_, index) => ({
        ...folder,
        folderId: `f-${index}`,
        displayName: `Folder ${String(index).padStart(5, '0')}`,
      })),
    });
    mocks.sources.mockResolvedValue({ ...sourcePage(0, null), rows: [], totalCount: 0 });
    mocks.deleteSourceFolder.mockResolvedValue({ deleted: true, reparentedFolders: [] });
    await act(async () => renderPage());
    const picker = container.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
    await act(async () => picker.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })));
    const remove = [...container.querySelectorAll('button')].find((item) => item.textContent === 'Delete folder')!;
    remove.focus();
    await act(async () => remove.click());
    expect(field('Folder')).toBeInstanceOf(HTMLSelectElement);
    expect(document.activeElement).toBe(field('Folder'));
    expect((field('Folder') as HTMLSelectElement).options).toHaveLength(1_001);
  });

  it.each([false, true])('restores delete focus without stealing a newer focus choice: %s', async (moveFocus) => {
    prepareFolders();
    const pending = deferred<unknown>();
    mocks.deleteSourceFolder.mockReturnValue(pending.promise);
    await act(async () => renderPage());
    await act(async () => changeField('Folder', folder.folderId));
    const button = [...container.querySelectorAll('button')].find((item) => item.textContent === 'Delete folder')!;
    button.focus();
    await act(async () => button.click());
    const other = field('New folder name');
    if (moveFocus) other.focus();
    await act(async () => pending.resolve({ deleted: true, reparentedFolders: [] }));
    expect(document.activeElement).toBe(moveFocus ? other : field('Folder'));
  });

  it.each(['create', 'update', 'delete'] as const)('publishes a current %s failure and releases the folder command owner', async (action) => {
    prepareFolders();
    const command = action === 'create' ? mocks.createSourceFolder : action === 'update' ? mocks.updateSourceFolder : mocks.deleteSourceFolder;
    command.mockRejectedValue(new ApiCommandError('SOURCE_FOLDER_REVISION_CONFLICT', 409, undefined));
    await act(async () => renderPage());
    await act(async () => changeField('Folder', folder.folderId));
    await act(async () => changeField('New folder name', 'Current name'));

    const label = action === 'create' ? 'New child' : action === 'update' ? 'Save name and location' : 'Delete folder';
    await act(async () => clickCommand(label));
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    await act(async () => clickCommand(label));
    expect(command).toHaveBeenCalledTimes(2);
  });

  it('reports a cache purge failure, still refreshes, and permits the next folder command', async () => {
    prepareFolders();
    mocks.updateSourceFolder.mockResolvedValue({ ...folder, displayName: 'Renamed', folderRevision: 2 });
    mocks.purge.mockRejectedValueOnce(new Error('cache purge failed'));
    await act(async () => renderPage());
    await act(async () => changeField('Folder', folder.folderId));
    await act(async () => changeField('Name', 'Renamed'));

    await act(async () => clickCommand('Save name and location'));
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('browser cache cleanup failed');

    await act(async () => clickCommand('Save name and location'));
    expect(mocks.updateSourceFolder).toHaveBeenCalledTimes(2);
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });

  it.each([30_000, 300_000])(
    'reaches End and returns Home across %i rows without changing any response page',
    async (count) => {
      const responses: SourceLibraryResponse[] = [];
      const template = sourcePage(0, null, count);
      mocks.sourceFolders.mockResolvedValue({ folders: [] });
      mocks.sources.mockImplementation((input: { cursor?: string }) => {
        const offset = Number(input.cursor ?? 0);
        const page = {
          ...template,
          rows: Array.from({ length: 100 }, (_, index) => ({
            ...template.rows[0]!,
            sourceId: `source-${offset + index}`,
            displayName: `Record ${String(offset + index).padStart(6, '0')}`,
            folderId: null,
          })),
          nextCursor: offset + 100 < count ? String(offset + 100) : null,
        };
        Object.freeze(page.rows);
        Object.freeze(page);
        responses.push(page);
        return Promise.resolve(page);
      });
      await act(async () => renderPage());
      await act(async () => requestEnd());
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      expect(document.activeElement?.getAttribute('data-virtual-index')).toBe(String(count - 1));
      expect(container.textContent).toContain(`Record ${String(count - 1).padStart(6, '0')}`);
      expect(container.querySelectorAll('[role="listitem"]').length).toBeLessThan(20);
      expect(mocks.sources).toHaveBeenCalledTimes(count / 100);
      expect(responses.every((page, index) => page.rows.length === 100 && page.rows[0]?.sourceId === `source-${index * 100}`)).toBe(true);
      await act(async () => container.querySelector('[role="list"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true })));
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      expect(document.activeElement?.getAttribute('data-virtual-index')).toBe('0');
      expect(container.textContent).toContain('Record 000000');
      expect(mocks.sources).toHaveBeenCalledTimes(count / 100);
    },
    20_000,
  );

  it.each(['request-error', 'cursor-loop'] as const)('keeps the prior rows after a partially accumulated pagination %s', async (failure) => {
    const initial = sourcePage(1, 'second', 4);
    Object.freeze(initial.rows);
    mocks.sourceFolders.mockResolvedValue({ folders: [] });
    mocks.sources.mockImplementation((input: { cursor?: string }) => {
      if (input.cursor === undefined) return Promise.resolve(initial);
      if (input.cursor === 'second') return Promise.resolve(sourcePage(2, 'third', 4));
      if (failure === 'request-error') return Promise.reject(new Error('third page failed'));
      return Promise.resolve({ ...sourcePage(3, 'third', 4), rows: [] });
    });
    await act(async () => renderPage());
    await act(async () => requestEnd());
    expect(mocks.sources).toHaveBeenCalledTimes(3);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.textContent).toContain('1 records in the current window');
    expect(container.textContent).not.toContain('Page 2');
    expect(initial.rows).toHaveLength(1);
  });

  it.each(['unmount', 'filter'] as const)('cancels the entire End pagination chain on %s', async (change) => {
    const second = deferred<SourceLibraryResponse>();
    mocks.sourceFolders.mockResolvedValue({ folders: [] });
    mocks.sources.mockImplementation((input: { cursor?: string; sourceKind?: string }) => {
      if (input.cursor === 'second') return second.promise;
      if (input.cursor !== undefined) throw new Error('cancelled pagination requested another page');
      return Promise.resolve(input.sourceKind === 'FILE' ? { ...sourcePage(1, null), rows: [], totalCount: 0 } : sourcePage(1, 'second'));
    });
    await act(async () => {
      renderPage();
    });
    await act(async () => {
      requestEnd();
    });
    const pagination = mocks.sources.mock.calls.find(([input]) => input.cursor === 'second')!;
    expect(pagination).toBeDefined();
    const signal = pagination[1] as AbortSignal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal.aborted).toBe(false);
    await act(async () => {
      if (change === 'unmount') root.render(null);
      else {
        const filter = container.querySelector('select')!;
        filter.value = 'FILE';
        filter.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    expect(signal.aborted).toBe(true);
    await act(async () => {
      second.resolve(sourcePage(2, 'third'));
    });
    expect(mocks.sources.mock.calls.filter(([input]) => input.cursor !== undefined)).toHaveLength(1);
    expect(container.textContent).not.toContain('Page 2');
  });

  it.each(['unmount', 'filter'] as const)('discards locally accumulated pages when %s cancels a later request', async (change) => {
    const third = deferred<SourceLibraryResponse>();
    const initial = sourcePage(1, 'second', 4);
    Object.freeze(initial.rows);
    mocks.sourceFolders.mockResolvedValue({ folders: [] });
    mocks.sources.mockImplementation((input: { cursor?: string; sourceKind?: string }) => {
      if (input.sourceKind === 'FILE') return Promise.resolve({ ...sourcePage(0, null), rows: [], totalCount: 0 });
      if (input.cursor === undefined) return Promise.resolve(initial);
      if (input.cursor === 'second') return Promise.resolve(sourcePage(2, 'third', 4));
      if (input.cursor === 'third') return third.promise;
      throw new Error('cancelled chain requested a fourth page');
    });
    await act(async () => renderPage());
    await act(async () => requestEnd());
    expect(container.textContent).toContain('1 records in the current window');
    expect(container.textContent).not.toContain('Page 2');
    const signal = mocks.sources.mock.calls.find(([input]) => input.cursor === 'third')![1] as AbortSignal;
    await act(async () => {
      if (change === 'unmount') root.render(null);
      else changeField('Sources', 'FILE');
    });
    expect(signal.aborted).toBe(true);
    await act(async () => third.resolve(sourcePage(3, 'fourth', 4)));
    expect(mocks.sources.mock.calls.filter(([input]) => input.cursor !== undefined)).toHaveLength(2);
    expect(container.textContent).not.toContain('Page 2');
    expect(container.textContent).not.toContain('Page 3');
    expect(initial.rows).toHaveLength(1);
  });

  it('loads End through the final page after a failed attempt and a filter refresh', async () => {
    mocks.sourceFolders.mockResolvedValue({ folders: [] });
    let fail = true;
    mocks.sources.mockImplementation((input: { cursor?: string }) => {
      if (input.cursor === undefined) return Promise.resolve(sourcePage(1, 'second'));
      if (input.cursor === 'second') {
        if (fail) {
          fail = false;
          return Promise.reject(new Error('temporary read failure'));
        }
        return Promise.resolve(sourcePage(2, 'third'));
      }
      if (input.cursor === 'third') return Promise.resolve(sourcePage(3, null));
      throw new Error('unexpected cursor');
    });
    await act(async () => {
      renderPage();
    });
    await act(async () => {
      requestEnd();
    });
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    await act(async () => {
      const filter = container.querySelector('select')!;
      filter.value = 'FILE';
      filter.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {
      requestEnd();
    });
    expect(container.textContent).toContain('Page 3');
    expect(container.querySelectorAll('[role="listitem"]')).toHaveLength(3);
  });

  it.each(['session', 'permissionGeneration', 'deletionGeneration', 'displayCacheGeneration'] as const)(
    'removes old Source rows and folder options at commit when %s changes',
    async (changed) => {
      const first = sourcePage(1, null, 1);
      const sourcePending = deferred<SourceLibraryResponse>();
      const folderPending = deferred<SourceFoldersResponse>();
      mocks.sources.mockResolvedValueOnce(first).mockReturnValue(sourcePending.promise);
      mocks.sourceFolders
        .mockResolvedValueOnce({ folders: [{ folderId: 'folder-1', parentFolderId: null, displayName: 'Private old folder', folderRevision: 1 }] })
        .mockReturnValue(folderPending.promise);
      const commits: string[] = [];
      function ObserveCommit({ changed }: { changed: boolean }) {
        useLayoutEffect(() => {
          if (changed) commits.push(container.textContent ?? '');
        }, [changed]);
        return null;
      }
      const render = (changed: boolean) =>
        root.render(
          <MemoryRouter>
            <SourcesPage eyebrow="Sources" title="Sources" displayTitle="Sources" gardenPath="/" dataPrivacyPath="/data-privacy" />
            <ObserveCommit changed={changed} />
          </MemoryRouter>,
        );
      await act(async () => {
        render(false);
      });
      expect(container.textContent).toContain('Private old Source');
      expect(container.textContent).toContain('Private old folder');
      currentSession = { ...currentSession, csrfToken: 'rotated' };
      await act(async () => {
        render(false);
      });
      expect(container.textContent).toContain('Private old Source');
      expect(mocks.sourceFolders).toHaveBeenCalledTimes(1);
      currentSession =
        changed === 'session'
          ? { ...currentSession, sessionId: 'next-session' }
          : {
              ...currentSession,
              readModels: {
                ...currentSession.readModels,
                sources: {
                  ...currentSession.readModels.sources,
                  [changed]: currentSession.readModels.sources[changed] + 1,
                },
              },
            };
      await act(async () => {
        render(true);
      });
      expect(commits).toHaveLength(1);
      expect(commits[0]).not.toContain('Private old Source');
      expect(commits[0]).not.toContain('Private old folder');
      expect(mocks.sourceFolders).toHaveBeenCalledTimes(2);
      expect(mocks.sourceFolders.mock.calls[0]![0].aborted).toBe(true);
      await act(async () => {
        sourcePending.resolve({ ...first, rows: [], totalCount: 0, readModel: currentSession.readModels.sources });
        folderPending.resolve({ folders: [] });
      });
      expect(container.textContent).not.toContain('Private old Source');
      expect(container.textContent).not.toContain('Private old folder');
    },
  );
});
