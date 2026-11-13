// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SourceInspectorContent } from './SourceInspectorContent';

const mocks = vi.hoisted(() => ({
  sourceDeleteStatus: vi.fn(),
  sourceDetail: vi.fn(),
  sourceFolders: vi.fn(),
  sourceDeletePreview: vi.fn(),
  sourceDeletePreviewItems: vi.fn(),
  deleteSource: vi.fn(),
}));

vi.mock('../../api/sources-client', () => ({
  sourcesClient: {
    ...mocks,
    retrySourceDelete: vi.fn(),
    organizeSource: vi.fn(),
    importSourceFile: vi.fn(),
  },
}));

vi.mock('../../session/SessionProvider', () => ({
  useSession: () => ({
    refresh: vi.fn().mockResolvedValue(undefined),
    session: { sessionId: 'session-1', userControl: { locale: 'en' } },
  }),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, reject, resolve };
}

describe('SourceInspectorContent delete preview ownership', () => {
  let container: HTMLDivElement;
  let root: Root;
  let showModalDescriptor: PropertyDescriptor | undefined;
  let closeDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    showModalDescriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal');
    closeDescriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close');
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = true;
      },
    });
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = false;
      },
    });
    mocks.sourceDeleteStatus.mockResolvedValue(null);
    mocks.sourceDetail.mockResolvedValue({
      sourceId: 'source-1',
      sourceKind: 'USER_COMMAND',
      lifecycleState: 'ACTIVE',
      sourceGeneration: 7,
      latestRevision: null,
      representation: null,
      web: null,
      organization: null,
      spans: [],
      evidenceSpanCount: 0,
      nextSpanCursor: null,
      focusedSpanId: null,
    });
    mocks.sourceFolders.mockResolvedValue({ folders: [] });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    if (showModalDescriptor === undefined) delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).showModal;
    else Object.defineProperty(HTMLDialogElement.prototype, 'showModal', showModalDescriptor);
    if (closeDescriptor === undefined) delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).close;
    else Object.defineProperty(HTMLDialogElement.prototype, 'close', closeDescriptor);
  });

  it.each(['LIVE_RECEIPT', 'PORTABLE_UNTRUSTED'] as const)('shows %s WEB provenance and the exact retention deadline', async (provenance) => {
    mocks.sourceDetail.mockResolvedValueOnce({
      sourceId: 'web-1',
      sourceKind: 'WEB',
      lifecycleState: 'ACTIVE',
      sourceGeneration: 1,
      latestRevision: null,
      representation: null,
      web: {
        provenance,
        canonicalUrl: 'https://evidence.example/report',
        retrievedAtMs: 1000,
        publishedAtMs: null,
        author: 'Researcher',
        publisher: 'Publisher',
        licensingClass: provenance === 'LIVE_RECEIPT' ? 'DECLARED_CC0' : null,
        retentionClass: 'EXCERPT',
        expiresAtMs: 86_401_000,
      },
      organization: null,
      spans: [],
      evidenceSpanCount: 0,
      nextSpanCursor: null,
      focusedSpanId: null,
    });
    await act(async () => root.render(<SourceInspectorContent sourceId="web-1" />));
    await act(async () => {
      await vi.waitFor(() => expect(container.textContent).toContain('Public-readable excerpt'));
    });
    expect(container.querySelector<HTMLAnchorElement>('a[href="https://evidence.example/report"]')?.rel).toContain('noreferrer');
    expect(container.textContent).toContain('Researcher');
    expect(container.textContent).toContain('Publisher');
    const license = [...container.querySelectorAll('dt')].find((item) => item.textContent === 'License');
    expect(license?.nextElementSibling?.textContent).toBe(
      provenance === 'LIVE_RECEIPT' ? 'Source declares CC0' : 'License declaration not carried by the archive',
    );
    expect(container.textContent).toContain(provenance === 'LIVE_RECEIPT' ? 'Fetched on this installation' : 'Imported from archive for inspection');
    expect(container.textContent).toContain('Expires');
  });

  it('closes a pending preview and never lets its late response reopen the dialog', async () => {
    const preview = deferred<{
      mode: 'DELETE_SOURCE_KEEP_COGNITION';
      sourceId: string;
      sourceGeneration: number;
      cognitionPolicy: 'KEEP_COGNITION';
      provenanceAfterDeletion: 'DEGRADED_OR_MISSING';
      physicalCleanup: 'BACKGROUND';
    }>();
    mocks.sourceDeletePreview.mockReturnValue(preview.promise);

    await act(async () => root.render(<SourceInspectorContent sourceId="source-1" />));
    await act(async () => {
      await vi.waitFor(() => expect(container.textContent).toContain('Delete source'));
    });
    const open = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Delete source');
    if (open === undefined) throw new Error('missing Delete source button');
    await act(async () => open.click());

    const dialog = container.querySelector<HTMLDialogElement>('dialog[open]');
    const close = container.querySelector<HTMLButtonElement>('button[aria-label="Close dialog"]');
    if (dialog === null || close === null) throw new Error('missing pending delete dialog');
    expect(close.disabled).toBe(false);
    const signal = mocks.sourceDeletePreview.mock.calls[0]?.[1] as AbortSignal | undefined;
    expect(signal).toBeInstanceOf(AbortSignal);

    await act(async () => dialog.dispatchEvent(new Event('cancel', { bubbles: true, cancelable: true })));
    expect(signal?.aborted).toBe(true);
    expect(container.querySelector('dialog[open]')).toBeNull();

    await act(async () =>
      preview.resolve({
        mode: 'DELETE_SOURCE_KEEP_COGNITION',
        sourceId: 'source-1',
        sourceGeneration: 7,
        cognitionPolicy: 'KEEP_COGNITION',
        provenanceAfterDeletion: 'DEGRADED_OR_MISSING',
        physicalCleanup: 'BACKGROUND',
      }),
    );
    expect(container.querySelector('dialog[open]')).toBeNull();
  });

  it('keeps a newer delete dialog clean when an older preview rejects after close', async () => {
    const obsolete = deferred<never>();
    const current = deferred<never>();
    mocks.sourceDeletePreview.mockReturnValueOnce(obsolete.promise).mockReturnValueOnce(current.promise);

    await act(async () => root.render(<SourceInspectorContent sourceId="source-1" />));
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Delete source')));
    const open = () => [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Delete source');
    const firstOpen = open();
    if (firstOpen === undefined) throw new Error('missing first Delete source button');
    await act(async () => firstOpen.click());
    const firstDialog = container.querySelector<HTMLDialogElement>('dialog[open]');
    if (firstDialog === null) throw new Error('missing first pending delete dialog');
    await act(async () => firstDialog.dispatchEvent(new Event('cancel', { bubbles: true, cancelable: true })));

    const secondOpen = open();
    if (secondOpen === undefined) throw new Error('missing second Delete source button');
    await act(async () => secondOpen.click());
    await act(async () => obsolete.reject(new Error('obsolete preview failed')));

    expect(container.querySelector('dialog[open]')).not.toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('publishes a rejection from the current delete preview', async () => {
    mocks.sourceDeletePreview.mockRejectedValueOnce(new Error('current preview failed'));

    await act(async () => root.render(<SourceInspectorContent sourceId="source-1" />));
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Delete source')));
    const open = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Delete source');
    if (open === undefined) throw new Error('missing Delete source button');
    await act(async () => open.click());

    await act(async () => vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull()));
    expect(container.querySelector('dialog[open]')).not.toBeNull();
  });

  it('cancels a pending candidate page when the delete dialog closes', async () => {
    mocks.sourceDeletePreview
      .mockResolvedValueOnce({
        mode: 'DELETE_SOURCE_KEEP_COGNITION',
        sourceId: 'source-1',
        sourceGeneration: 7,
        cognitionPolicy: 'KEEP_COGNITION',
        provenanceAfterDeletion: 'DEGRADED_OR_MISSING',
        physicalCleanup: 'BACKGROUND',
      })
      .mockResolvedValueOnce({
        mode: 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS',
        previewId: 'preview-1',
        requestId: 'request-1',
        sourceId: 'source-1',
        sourceGeneration: 7,
        candidateSetDigest: '0'.repeat(64),
        deleteCount: 1,
        degradeCount: 0,
        keepCount: 0,
        expiresAtMs: Date.now() + 60_000,
        items: [
          {
            ordinal: 0,
            cognitionId: 'cognition-1',
            currentRevisionId: 'revision-1',
            cognitionType: 'FACT',
            statementExcerpt: 'Only this source supports the statement.',
            action: 'RETRACT',
            provenanceHealth: 'HEALTHY',
            basisCount: 1,
          },
        ],
        nextOrdinal: 0,
        physicalCleanup: 'BACKGROUND',
      });
    const page = deferred<{ items: never[]; nextOrdinal: null }>();
    mocks.sourceDeletePreviewItems.mockReturnValue(page.promise);

    await act(async () => root.render(<SourceInspectorContent sourceId="source-1" />));
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Delete source')));
    const open = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Delete source');
    if (open === undefined) throw new Error('missing Delete source button');
    await act(async () => open.click());
    await act(async () => vi.waitFor(() => expect(container.querySelectorAll('input[type="radio"]')).toHaveLength(2)));
    const exclusive = container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1];
    if (exclusive === undefined) throw new Error('missing exclusive deletion mode');
    await act(async () => exclusive.click());
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Next candidates')));
    const next = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Next candidates');
    if (next === undefined) throw new Error('missing candidate page button');
    await act(async () => next.click());
    const signal = mocks.sourceDeletePreviewItems.mock.calls[0]?.[1] as AbortSignal | undefined;
    expect(signal).toBeInstanceOf(AbortSignal);
    const dialog = container.querySelector<HTMLDialogElement>('dialog[open]');
    if (dialog === null) throw new Error('missing delete dialog');
    await act(async () => dialog.dispatchEvent(new Event('cancel', { bubbles: true, cancelable: true })));
    expect(signal?.aborted).toBe(true);
    expect(container.querySelector('dialog[open]')).toBeNull();
    await act(async () => page.resolve({ items: [], nextOrdinal: null }));
    expect(container.querySelector('dialog[open]')).toBeNull();
  });

  it('publishes a current candidate page and closes its settled dialog without an active request', async () => {
    mocks.sourceDeletePreview
      .mockResolvedValueOnce({
        mode: 'DELETE_SOURCE_KEEP_COGNITION',
        sourceId: 'source-1',
        sourceGeneration: 7,
        cognitionPolicy: 'KEEP_COGNITION',
        provenanceAfterDeletion: 'DEGRADED_OR_MISSING',
        physicalCleanup: 'BACKGROUND',
      })
      .mockResolvedValueOnce({
        mode: 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS',
        previewId: 'preview-1',
        requestId: 'request-1',
        sourceId: 'source-1',
        sourceGeneration: 7,
        candidateSetDigest: '0'.repeat(64),
        deleteCount: 1,
        degradeCount: 0,
        keepCount: 0,
        expiresAtMs: Date.now() + 60_000,
        items: [
          {
            ordinal: 0,
            cognitionId: 'cognition-1',
            currentRevisionId: 'revision-1',
            cognitionType: 'FACT',
            statementExcerpt: 'First candidate',
            action: 'RETRACT',
            provenanceHealth: 'HEALTHY',
            basisCount: 1,
          },
        ],
        nextOrdinal: 0,
        physicalCleanup: 'BACKGROUND',
      });
    mocks.sourceDeletePreviewItems.mockResolvedValueOnce({
      items: [
        {
          ordinal: 1,
          cognitionId: 'cognition-2',
          currentRevisionId: 'revision-2',
          cognitionType: 'FACT',
          statementExcerpt: 'Second candidate',
          action: 'RETRACT',
          provenanceHealth: 'HEALTHY',
          basisCount: 1,
        },
      ],
      nextOrdinal: null,
    });

    await act(async () => root.render(<SourceInspectorContent sourceId="source-1" />));
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Delete source')));
    const open = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Delete source');
    if (open === undefined) throw new Error('missing Delete source button');
    await act(async () => open.click());
    await act(async () => vi.waitFor(() => expect(container.querySelectorAll('input[type="radio"]')).toHaveLength(2)));
    const exclusive = container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1];
    if (exclusive === undefined) throw new Error('missing exclusive deletion mode');
    await act(async () => exclusive.click());
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Next candidates')));
    const next = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Next candidates');
    if (next === undefined) throw new Error('missing candidate page button');
    await act(async () => next.click());
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Second candidate')));
    expect(container.textContent).not.toContain('First candidate');

    const dialog = container.querySelector<HTMLDialogElement>('dialog[open]');
    if (dialog === null) throw new Error('missing settled delete dialog');
    await act(async () => dialog.dispatchEvent(new Event('cancel', { bubbles: true, cancelable: true })));
    expect(container.querySelector('dialog[open]')).toBeNull();
  });

  it('publishes a rejection from the current candidate page', async () => {
    mocks.sourceDeletePreview
      .mockResolvedValueOnce({
        mode: 'DELETE_SOURCE_KEEP_COGNITION',
        sourceId: 'source-1',
        sourceGeneration: 7,
        cognitionPolicy: 'KEEP_COGNITION',
        provenanceAfterDeletion: 'DEGRADED_OR_MISSING',
        physicalCleanup: 'BACKGROUND',
      })
      .mockResolvedValueOnce({
        mode: 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS',
        previewId: 'preview-1',
        requestId: 'request-1',
        sourceId: 'source-1',
        sourceGeneration: 7,
        candidateSetDigest: '0'.repeat(64),
        deleteCount: 1,
        degradeCount: 0,
        keepCount: 0,
        expiresAtMs: Date.now() + 60_000,
        items: [
          {
            ordinal: 0,
            cognitionId: 'cognition-1',
            currentRevisionId: 'revision-1',
            cognitionType: 'FACT',
            statementExcerpt: 'First candidate',
            action: 'RETRACT',
            provenanceHealth: 'HEALTHY',
            basisCount: 1,
          },
        ],
        nextOrdinal: 0,
        physicalCleanup: 'BACKGROUND',
      });
    mocks.sourceDeletePreviewItems.mockRejectedValueOnce(new Error('current candidate page failed'));

    await act(async () => root.render(<SourceInspectorContent sourceId="source-1" />));
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Delete source')));
    const open = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Delete source');
    if (open === undefined) throw new Error('missing Delete source button');
    await act(async () => open.click());
    await act(async () => vi.waitFor(() => expect(container.querySelectorAll('input[type="radio"]')).toHaveLength(2)));
    const exclusive = container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1];
    if (exclusive === undefined) throw new Error('missing exclusive deletion mode');
    await act(async () => exclusive.click());
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Next candidates')));
    const next = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Next candidates');
    if (next === undefined) throw new Error('missing candidate page button');
    await act(async () => next.click());

    await act(async () => vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull()));
    expect(container.querySelector('dialog[open]')).not.toBeNull();
  });

  it('keeps a replacement preview clean when an older candidate page rejects', async () => {
    const obsoletePage = deferred<never>();
    const currentPreview = deferred<never>();
    mocks.sourceDeletePreview
      .mockResolvedValueOnce({
        mode: 'DELETE_SOURCE_KEEP_COGNITION',
        sourceId: 'source-1',
        sourceGeneration: 7,
        cognitionPolicy: 'KEEP_COGNITION',
        provenanceAfterDeletion: 'DEGRADED_OR_MISSING',
        physicalCleanup: 'BACKGROUND',
      })
      .mockResolvedValueOnce({
        mode: 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS',
        previewId: 'preview-1',
        requestId: 'request-1',
        sourceId: 'source-1',
        sourceGeneration: 7,
        candidateSetDigest: '0'.repeat(64),
        deleteCount: 1,
        degradeCount: 0,
        keepCount: 0,
        expiresAtMs: Date.now() + 60_000,
        items: [
          {
            ordinal: 0,
            cognitionId: 'cognition-1',
            currentRevisionId: 'revision-1',
            cognitionType: 'FACT',
            statementExcerpt: 'First candidate',
            action: 'RETRACT',
            provenanceHealth: 'HEALTHY',
            basisCount: 1,
          },
        ],
        nextOrdinal: 0,
        physicalCleanup: 'BACKGROUND',
      })
      .mockReturnValueOnce(currentPreview.promise);
    mocks.sourceDeletePreviewItems.mockReturnValueOnce(obsoletePage.promise);

    await act(async () => root.render(<SourceInspectorContent sourceId="source-1" />));
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Delete source')));
    const open = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Delete source');
    if (open === undefined) throw new Error('missing Delete source button');
    await act(async () => open.click());
    await act(async () => vi.waitFor(() => expect(container.querySelectorAll('input[type="radio"]')).toHaveLength(2)));
    const exclusive = container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1];
    if (exclusive === undefined) throw new Error('missing exclusive deletion mode');
    await act(async () => exclusive.click());
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Next candidates')));
    const next = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Next candidates');
    if (next === undefined) throw new Error('missing candidate page button');
    await act(async () => next.click());
    const obsoleteSignal = mocks.sourceDeletePreviewItems.mock.calls[0]?.[1] as AbortSignal | undefined;
    const obsoleteDialog = container.querySelector<HTMLDialogElement>('dialog[open]');
    if (obsoleteDialog === null) throw new Error('missing obsolete candidate dialog');
    await act(async () => obsoleteDialog.dispatchEvent(new Event('cancel', { bubbles: true, cancelable: true })));
    expect(obsoleteSignal?.aborted).toBe(true);
    const reopen = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Delete source');
    if (reopen === undefined) throw new Error('missing replacement Delete source button');
    await act(async () => reopen.click());
    await act(async () => obsoletePage.reject(new Error('obsolete candidate page failed')));

    expect(container.querySelector('dialog[open]')).not.toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('blocks every close surface during delete commit and restores close after rejection', async () => {
    const commit = deferred<never>();
    mocks.sourceDeletePreview.mockResolvedValueOnce({
      mode: 'DELETE_SOURCE_KEEP_COGNITION',
      sourceId: 'source-1',
      sourceGeneration: 7,
      cognitionPolicy: 'KEEP_COGNITION',
      provenanceAfterDeletion: 'DEGRADED_OR_MISSING',
      physicalCleanup: 'BACKGROUND',
    });
    mocks.deleteSource.mockReturnValueOnce(commit.promise);

    await act(async () => root.render(<SourceInspectorContent sourceId="source-1" />));
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Delete source')));
    const open = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Delete source');
    if (open === undefined) throw new Error('missing Delete source button');
    await act(async () => open.click());
    const confirm = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Confirm deletion');
    if (confirm === undefined) throw new Error('missing confirm deletion button');
    await act(async () => vi.waitFor(() => expect(confirm.disabled).toBe(false)));
    await act(async () => confirm.click());

    const dialog = container.querySelector<HTMLDialogElement>('dialog[open]');
    const close = container.querySelector<HTMLButtonElement>('button[aria-label="Close dialog"]');
    const cancel = [...container.querySelectorAll<HTMLButtonElement>('button')].find((candidate) => candidate.textContent === 'Cancel');
    if (dialog === null || close === null || cancel === undefined) throw new Error('missing delete commit close surfaces');
    expect(close.disabled).toBe(true);
    expect(cancel.disabled).toBe(true);
    await act(async () => dialog.dispatchEvent(new Event('cancel', { bubbles: true, cancelable: true })));
    expect(container.querySelector('dialog[open]')).not.toBeNull();

    await act(async () => commit.reject(new Error('delete commit failed')));
    await act(async () => vi.waitFor(() => expect(close.disabled).toBe(false)));
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    await act(async () => dialog.dispatchEvent(new Event('cancel', { bubbles: true, cancelable: true })));
    expect(container.querySelector('dialog[open]')).toBeNull();
  });
});
