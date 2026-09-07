// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiCommandError } from '../../api/transport';
import { ConversationHistoryPanel } from './ConversationHistoryPanel';

const mocks = vi.hoisted(() => ({
  conversationHistoryStreams: vi.fn(),
  conversationHistoryStream: vi.fn(),
  discoverSessions: vi.fn(),
  discoverRanges: vi.fn(),
  createHistoryImportPreview: vi.fn(),
  confirmHistoryImportPreview: vi.fn(),
}));

vi.mock('../../api/conversation-history-client', () => ({
  conversationHistoryClient: {
    ...mocks,
    requestHistoryImport: vi.fn(),
    createHistoryImportPreview: mocks.createHistoryImportPreview,
    confirmHistoryImportPreview: mocks.confirmHistoryImportPreview,
    historyImportOperation: vi.fn(),
  },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const stream = {
  historyStreamId: 'stream-new',
  agentRegistrationId: 'agent-codex',
  connectorInstallationId: 'installation-codex',
  surfaceId: 'tui',
  nativeSessionId: 'new-session',
  readerId: 'codex-thread-history',
  readerVersion: 147_000,
  state: 'ACTIVE' as const,
  createdAtMs: 2,
  updatedAtMs: 2,
};

describe('ConversationHistoryPanel refresh ownership', () => {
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

  it('never lets an older refresh overwrite the snapshot loaded after a command', async () => {
    const oldRefresh = deferred<{ streams: never[]; nextCursor: null }>();
    const newRefresh = deferred<{ streams: [typeof stream]; nextCursor: null }>();
    mocks.conversationHistoryStreams.mockReturnValueOnce(oldRefresh.promise).mockReturnValueOnce(newRefresh.promise);
    mocks.discoverSessions.mockResolvedValue({ discoveredSessionCount: 1 });
    mocks.conversationHistoryStream.mockResolvedValue({
      stream,
      ranges: [],
      nextCursor: null,
      totalRanges: 0,
    });

    await act(async () => {
      root.render(<ConversationHistoryPanel locale="en" agents={[{ agentRegistrationId: 'agent-codex', displayName: 'Codex' }]} />);
    });
    const discover = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Find history sessions');
    if (discover === undefined) throw new Error('missing history discovery command');
    await act(async () => discover.click());
    await act(async () => newRefresh.resolve({ streams: [stream], nextCursor: null }));
    expect(container.textContent).toContain('new-session');

    await act(async () => oldRefresh.resolve({ streams: [], nextCursor: null }));
    expect(container.textContent).toContain('new-session');
  });

  it('consumes the server stream cursor instead of hiding sessions after the first page', async () => {
    const nextStream = {
      ...stream,
      historyStreamId: 'stream-next',
      nativeSessionId: 'next-session',
    };
    mocks.conversationHistoryStreams
      .mockResolvedValueOnce({ streams: [stream], nextCursor: 'next-page' })
      .mockResolvedValueOnce({ streams: [nextStream], nextCursor: null });
    mocks.conversationHistoryStream.mockImplementation(async (streamId: string) => ({
      stream: streamId === nextStream.historyStreamId ? nextStream : stream,
      ranges: [],
      nextCursor: null,
      totalRanges: 0,
    }));

    await act(async () => {
      root.render(<ConversationHistoryPanel locale="en" agents={[{ agentRegistrationId: 'agent-codex', displayName: 'Codex' }]} />);
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(container.textContent).toContain('new-session');
        expect(container.querySelector('[data-testid="history-streams-load-more"]')).not.toBeNull();
      });
    });
    const loadMore = container.querySelector<HTMLButtonElement>('[data-testid="history-streams-load-more"]');
    if (loadMore === null) throw new Error('missing stream pagination command');

    await act(async () => loadMore.click());

    expect(container.textContent).toContain('next-session');
    expect(mocks.conversationHistoryStreams).toHaveBeenLastCalledWith(
      { agentRegistrationId: 'agent-codex', cursor: 'next-page', limit: 50 },
      expect.any(AbortSignal),
    );
  });

  it('loads details only for the selected session and keeps a large range list DOM-bounded', async () => {
    const listedStreams = Array.from({ length: 50 }, (_, index) => ({
      ...stream,
      historyStreamId: `stream-${index}`,
      nativeSessionId: `session-${index}`,
    }));
    const ranges = Array.from({ length: 100 }, (_, index) => ({
      historyRangeId: `range-${index}`,
      nativeRangeKey: `turn:${index}`,
      rangeSeq: index,
      fidelity: 'ORIGINAL_COMPLETE' as const,
      missingReason: null,
      compressionSource: null,
      estimatedLossNote: null,
      plannedEventCount: 1,
      importedEventCount: 0,
      importState: 'PENDING' as const,
      importOperationId: null,
    }));
    mocks.conversationHistoryStreams.mockResolvedValue({ streams: listedStreams, nextCursor: null });
    mocks.conversationHistoryStream.mockImplementation(async (streamId: string) => ({
      stream: listedStreams.find((candidate) => candidate.historyStreamId === streamId)!,
      ranges,
      nextCursor: 'range-page-2',
      totalRanges: 5_000,
    }));

    await act(async () => {
      root.render(<ConversationHistoryPanel locale="en" agents={[{ agentRegistrationId: 'agent-codex', displayName: 'Codex' }]} />);
    });
    await act(async () => {
      await vi.waitFor(() => expect(container.textContent).toContain('session-0'));
    });
    expect(mocks.conversationHistoryStream).toHaveBeenCalledTimes(1);
    expect(container.querySelectorAll('[data-testid^="history-range-"]').length).toBeLessThanOrEqual(8);

    const sessionSelect = [...container.querySelectorAll('select')].find((candidate) => candidate.value === 'stream-0');
    if (sessionSelect === undefined) throw new Error('missing native session selector');
    await act(async () => {
      sessionSelect.value = 'stream-1';
      sessionSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {
      await vi.waitFor(() => expect(mocks.conversationHistoryStream).toHaveBeenCalledTimes(2));
    });
    expect(mocks.conversationHistoryStream).toHaveBeenLastCalledWith('stream-1', { limit: 100 }, expect.any(AbortSignal));
    expect(container.querySelectorAll('[data-testid^="history-range-"]').length).toBeLessThanOrEqual(8);
  });

  it('preserves a selected session beyond page 1 across command refreshes by reading it exactly', async () => {
    const firstPage = Array.from({ length: 50 }, (_, index) => ({
      ...stream,
      historyStreamId: `stream-${index}`,
      nativeSessionId: `session-${index}`,
      createdAtMs: 100 - index,
    }));
    const pageTwoStream = {
      ...stream,
      historyStreamId: 'stream-50',
      nativeSessionId: 'session-50',
      createdAtMs: 50,
    };
    mocks.conversationHistoryStreams
      .mockResolvedValueOnce({ streams: firstPage, nextCursor: 'page-2' })
      .mockResolvedValueOnce({ streams: [pageTwoStream], nextCursor: null })
      .mockResolvedValueOnce({ streams: firstPage, nextCursor: 'page-2' });
    mocks.conversationHistoryStream.mockImplementation(async (streamId: string) => ({
      stream: streamId === pageTwoStream.historyStreamId ? pageTwoStream : firstPage[0]!,
      ranges: [],
      nextCursor: null,
      totalRanges: 0,
    }));
    mocks.discoverRanges.mockResolvedValue({ stream: pageTwoStream, discoveredRangeCount: 0 });

    await act(async () => {
      root.render(<ConversationHistoryPanel locale="en" agents={[{ agentRegistrationId: 'agent-codex', displayName: 'Codex' }]} />);
    });
    await act(async () => {
      await vi.waitFor(() => expect(container.querySelector('[data-testid="history-streams-load-more"]')).not.toBeNull());
    });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="history-streams-load-more"]')!.click());

    const sessionSelect = [...container.querySelectorAll('select')].find((candidate) => candidate.value === 'stream-0');
    if (sessionSelect === undefined) throw new Error('missing native session selector');
    await act(async () => {
      sessionSelect.value = pageTwoStream.historyStreamId;
      sessionSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {
      await vi.waitFor(() => expect(container.textContent).toContain('session-50'));
    });

    const discoverRanges = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Read next page');
    if (discoverRanges === undefined) throw new Error('missing range discovery command');
    await act(async () => discoverRanges.click());
    await act(async () => {
      await vi.waitFor(() => expect(mocks.conversationHistoryStreams).toHaveBeenCalledTimes(3));
    });

    expect(sessionSelect.value).toBe(pageTwoStream.historyStreamId);
    expect(sessionSelect.querySelectorAll('option')).toHaveLength(51);
    expect(container.textContent).toContain('session-50');
    expect(container.querySelector('[data-testid="history-streams-load-more"]')).toBeNull();
    expect(mocks.conversationHistoryStream).toHaveBeenLastCalledWith(pageTwoStream.historyStreamId, { limit: 100 }, expect.any(AbortSignal));
  });

  it('falls back from the selected session only when the exact read reports not found', async () => {
    const replacement = { ...stream, historyStreamId: 'stream-replacement', nativeSessionId: 'replacement-session' };
    mocks.conversationHistoryStreams
      .mockResolvedValueOnce({ streams: [stream], nextCursor: null })
      .mockResolvedValueOnce({ streams: [replacement], nextCursor: null });
    mocks.conversationHistoryStream
      .mockResolvedValueOnce({ stream, ranges: [], nextCursor: null, totalRanges: 0 })
      .mockRejectedValueOnce(new ApiCommandError('CONVERSATION_HISTORY_STREAM_UNKNOWN', 404, undefined))
      .mockResolvedValueOnce({ stream: replacement, ranges: [], nextCursor: null, totalRanges: 0 });
    mocks.discoverRanges.mockResolvedValue({ stream, discoveredRangeCount: 0 });

    await act(async () => {
      root.render(<ConversationHistoryPanel locale="en" agents={[{ agentRegistrationId: 'agent-codex', displayName: 'Codex' }]} />);
    });
    await act(async () => {
      await vi.waitFor(() => expect(container.textContent).toContain('new-session'));
    });
    const discoverRanges = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Read next page');
    if (discoverRanges === undefined) throw new Error('missing range discovery command');
    await act(async () => discoverRanges.click());
    await act(async () => {
      await vi.waitFor(() => expect(container.textContent).toContain('replacement-session'));
    });

    const sessionSelect = [...container.querySelectorAll('select')].find((candidate) => candidate.value === replacement.historyStreamId);
    expect(sessionSelect).not.toBeUndefined();
    expect(sessionSelect?.querySelector('option[value="stream-new"]')).toBeNull();
  });

  it('loads every required range page for End while keeping the rendered window bounded', async () => {
    const range = (index: number) => ({
      historyRangeId: `range-${index}`,
      nativeRangeKey: `turn:${index}`,
      rangeSeq: index,
      fidelity: 'ORIGINAL_COMPLETE' as const,
      missingReason: null,
      compressionSource: null,
      estimatedLossNote: null,
      plannedEventCount: 1,
      importedEventCount: 0,
      importState: 'PENDING' as const,
      importOperationId: null,
    });
    mocks.conversationHistoryStreams.mockResolvedValue({ streams: [stream], nextCursor: null });
    mocks.conversationHistoryStream.mockImplementation(async (_streamId: string, options: { cursor?: string; limit: number }) => {
      const start = options.cursor === undefined ? 0 : Number(options.cursor);
      const end = Math.min(5_000, start + 100);
      return {
        stream,
        ranges: Array.from({ length: end - start }, (_, offset) => range(start + offset)),
        nextCursor: end === 5_000 ? null : String(end),
        totalRanges: 5_000,
      };
    });

    await act(async () => {
      root.render(<ConversationHistoryPanel locale="en" agents={[{ agentRegistrationId: 'agent-codex', displayName: 'Codex' }]} />);
    });
    await act(async () => {
      await vi.waitFor(() => expect(container.querySelector('[data-testid="history-range-turn:0"]')).not.toBeNull());
    });
    const first = container.querySelector<HTMLElement>('[data-testid="history-range-turn:0"]')!;
    first.focus();
    await act(async () => first.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })));
    await act(async () => vi.waitFor(() => expect(mocks.conversationHistoryStream).toHaveBeenCalledTimes(50)));
    await act(async () => Promise.resolve());
    expect(container.querySelector<HTMLElement>('[role="list"]')?.firstElementChild?.getAttribute('style')).toContain('720000px');
    expect(container.querySelector('[data-virtual-index="4999"]')).not.toBeNull();
    await act(async () => new Promise<void>((resolve) => globalThis.requestAnimationFrame(() => resolve())));

    expect(mocks.conversationHistoryStream).toHaveBeenLastCalledWith('stream-new', { cursor: '4900', limit: 100 }, expect.any(AbortSignal));
    expect(document.activeElement?.getAttribute('data-virtual-index')).toBe('4999');
    expect(container.querySelectorAll('[data-testid^="history-range-"]').length).toBeLessThanOrEqual(8);
  });

  it('allows a preview to close while the trailing command refresh is still pending', async () => {
    const refresh = deferred<{ streams: [typeof stream]; nextCursor: null }>();
    const compressedRange = {
      historyRangeId: 'range-compressed',
      nativeRangeKey: 'summary:1',
      rangeSeq: 1,
      fidelity: 'COMPRESSED' as const,
      missingReason: null,
      compressionSource: 'native-summary',
      estimatedLossNote: 'Some detail may be absent.',
      plannedEventCount: 3,
      importedEventCount: 0,
      importState: 'AWAITING_CONFIRMATION' as const,
      importOperationId: null,
    };
    mocks.conversationHistoryStreams.mockResolvedValueOnce({ streams: [stream], nextCursor: null }).mockReturnValueOnce(refresh.promise);
    mocks.conversationHistoryStream.mockResolvedValue({
      stream,
      ranges: [compressedRange],
      nextCursor: null,
      totalRanges: 1,
    });
    mocks.createHistoryImportPreview.mockResolvedValue({
      preview: {
        previewId: 'preview-1',
        requestId: 'request-1',
        historyStreamId: stream.historyStreamId,
        rangeSetDigest: '0'.repeat(64),
        compressedRangeCount: 1,
        plannedEventCount: 3,
        display: {
          agentRegistrationId: stream.agentRegistrationId,
          connectorInstallationId: stream.connectorInstallationId,
          surfaceId: stream.surfaceId,
          nativeSessionId: stream.nativeSessionId,
          ranges: [
            {
              nativeRangeKey: compressedRange.nativeRangeKey,
              fidelity: compressedRange.fidelity,
              missingReason: compressedRange.missingReason,
              compressionSource: compressedRange.compressionSource,
              estimatedLossNote: compressedRange.estimatedLossNote,
              plannedEventCount: compressedRange.plannedEventCount,
            },
          ],
        },
        status: 'ACTIVE',
        createdAtMs: 1,
        expiresAtMs: 2,
        importOperationId: null,
      },
    });

    await act(async () => root.render(<ConversationHistoryPanel locale="en" agents={[{ agentRegistrationId: 'agent-codex', displayName: 'Codex' }]} />));
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain('Review compressed import')));
    const review = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Review compressed import');
    if (review === undefined) throw new Error('missing compressed history review button');
    await act(async () => review.click());
    await act(async () => vi.waitFor(() => expect(container.querySelector('dialog[open]')).not.toBeNull()));
    const cancel = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Cancel');
    if (cancel === undefined) throw new Error('missing history preview cancel button');
    expect(cancel.disabled).toBe(false);
    await act(async () => cancel.click());
    expect(container.querySelector('dialog[open]')).toBeNull();
    await act(async () => refresh.resolve({ streams: [stream], nextCursor: null }));
  });
});
