// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiCommandError, ApiCommandOutcomeUnknown } from '../../api/transport';
import { ConversationHistoryPanel } from './ConversationHistoryPanel';

const mocks = vi.hoisted(() => ({
  conversationHistoryStreams: vi.fn(),
  conversationHistoryStream: vi.fn(),
  discoverSessions: vi.fn(),
  discoverRanges: vi.fn(),
  createHistoryImportPreview: vi.fn(),
  confirmHistoryImportPreview: vi.fn(),
  requestHistoryImport: vi.fn(),
  historyImportOperation: vi.fn(),
}));

vi.mock('../../api/conversation-history-client', () => ({
  conversationHistoryClient: {
    ...mocks,
    requestHistoryImport: mocks.requestHistoryImport,
    createHistoryImportPreview: mocks.createHistoryImportPreview,
    confirmHistoryImportPreview: mocks.confirmHistoryImportPreview,
    historyImportOperation: mocks.historyImportOperation,
  },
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
    reject(new Error('history fixture disposed'));
    return settled;
  });
  return { promise, resolve, reject };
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

const historyRange = (id: string, importOperationId: string | null) => ({
  historyRangeId: `range-${id}`,
  nativeRangeKey: `turn:${id}`,
  rangeSeq: 1,
  fidelity: 'ORIGINAL_COMPLETE',
  missingReason: null,
  compressionSource: null,
  estimatedLossNote: null,
  plannedEventCount: 3,
  importedEventCount: 0,
  importState: 'PENDING',
  importOperationId,
});
const historyOperation = (id: string, state: string) => ({
  operationId: id,
  historyStreamId: stream.historyStreamId,
  state,
  plannedEventCount: 3,
  importedEventCount: state === 'COMPLETED' ? 3 : 0,
  lastErrorCode: null,
  startedAtMs: 1,
  finishedAtMs: state === 'PENDING' || state === 'RUNNING' ? null : 2,
});

describe('ConversationHistoryPanel refresh ownership', () => {
  let container: HTMLDivElement;
  let root: Root;
  let showModalDescriptor: PropertyDescriptor | undefined;
  let closeDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.resetAllMocks();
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
    }
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
    for (const [key, descriptor] of [
      ['showModal', showModalDescriptor],
      ['close', closeDescriptor],
    ] as const) {
      try {
        if (descriptor === undefined) delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>)[key];
        else Object.defineProperty(HTMLDialogElement.prototype, key, descriptor);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'history fixture cleanup failed');
  });

  it('explains an unavailable Hermes history range in the selected language', async () => {
    const hermesStream = { ...stream, readerId: 'hermes-session-export' };
    mocks.conversationHistoryStreams.mockResolvedValue({ streams: [hermesStream], nextCursor: null });
    mocks.conversationHistoryStream.mockResolvedValue({
      stream: hermesStream,
      nextCursor: null,
      totalRanges: 1,
      ranges: [
        {
          historyRangeId: 'range-hermes',
          nativeRangeKey: 'message:active-export-only',
          rangeSeq: 0,
          fidelity: 'UNAVAILABLE',
          missingReason: 'HERMES_EXPORT_OMITS_COMPACTED_MESSAGES',
          compressionSource: null,
          estimatedLossNote: null,
          plannedEventCount: 0,
          importedEventCount: 0,
          importState: 'SKIPPED_UNAVAILABLE',
          importOperationId: null,
        },
      ],
    });
    await act(async () => root.render(<ConversationHistoryPanel locale="en" agents={[{ agentRegistrationId: 'agent-codex', displayName: 'Hermes' }]} />));
    expect(container.textContent).toContain('Hermes currently omits compacted original messages');
    expect(container.textContent).not.toContain('HERMES_EXPORT_OMITS_COMPACTED_MESSAGES');
  });

  it.each(['success', 'unknown', 'conflict', 'observer', 'terminal', 'agent-change'] as const)(
    'does not refresh or observe a retired panel after import %s',
    async (outcome) => {
      const { promise: pending, resolve: complete, reject } = deferred<unknown>();
      const operation = { operationId: 'operation-1', historyStreamId: stream.historyStreamId, state: 'PENDING', plannedEventCount: 1, importedEventCount: 0 };
      let imported = false;
      mocks.requestHistoryImport.mockImplementation(() => {
        if (outcome === 'observer') {
          imported = true;
          return Promise.resolve({ operation });
        }
        return pending;
      });
      mocks.historyImportOperation.mockReturnValue(pending);
      mocks.conversationHistoryStreams.mockResolvedValue({ streams: [stream], nextCursor: null });
      mocks.conversationHistoryStream.mockImplementation(async () => ({
        stream,
        nextCursor: null,
        totalRanges: 1,
        ranges: [
          {
            historyRangeId: 'range-1',
            nativeRangeKey: 'turn:1',
            rangeSeq: 1,
            fidelity: 'ORIGINAL_COMPLETE',
            missingReason: null,
            compressionSource: null,
            estimatedLossNote: null,
            plannedEventCount: 1,
            importedEventCount: 0,
            importState: 'PENDING',
            importOperationId: imported ? operation.operationId : null,
          },
        ],
      }));
      await act(async () => root.render(<ConversationHistoryPanel locale="en" agents={[{ agentRegistrationId: 'agent-codex', displayName: 'Codex' }]} />));
      const submit = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Import this range');
      if (submit === undefined) throw new Error('history import button missing');
      await act(async () => submit.click());
      expect(mocks.requestHistoryImport).toHaveBeenCalledTimes(1);
      if (outcome === 'terminal') {
        imported = true;
        mocks.historyImportOperation.mockResolvedValue({ operation: { ...operation, state: 'COMPLETED' } });
        await act(async () => complete({ operation: { ...operation, state: 'COMPLETED' } }));
        expect(mocks.conversationHistoryStreams).toHaveBeenCalledTimes(2);
        expect(mocks.conversationHistoryStream).toHaveBeenCalledTimes(2);
        expect(mocks.historyImportOperation).toHaveBeenCalledTimes(1);
        return;
      }
      if (outcome === 'agent-change') {
        mocks.conversationHistoryStreams.mockResolvedValue({ streams: [], nextCursor: null });
        await act(async () => root.render(<ConversationHistoryPanel locale="en" agents={[{ agentRegistrationId: 'agent-cline', displayName: 'Cline' }]} />));
        expect(container.querySelector('select')?.value).toBe('agent-cline');
      } else {
        await act(async () => root.render(null));
      }
      const lists = mocks.conversationHistoryStreams.mock.calls.length;
      const details = mocks.conversationHistoryStream.mock.calls.length;
      if (outcome === 'observer') expect(mocks.historyImportOperation.mock.calls[0]?.[1].aborted).toBe(true);
      await act(async () => {
        if (outcome === 'success' || outcome === 'agent-change') complete({ operation });
        else if (outcome === 'observer') complete({ operation: { ...operation, state: 'COMPLETED' } });
        else
          reject(
            outcome === 'unknown'
              ? new ApiCommandOutcomeUnknown(`/api/v1/conversation-history/streams/${stream.historyStreamId}/imports`, new Error('response lost'))
              : new ApiCommandError('HISTORY_IMPORT_PREVIEW_INVALID', 409, undefined),
          );
      });
      expect(mocks.historyImportOperation).toHaveBeenCalledTimes(outcome === 'observer' ? 1 : 0);
      expect(mocks.conversationHistoryStreams).toHaveBeenCalledTimes(lists);
      expect(mocks.conversationHistoryStream).toHaveBeenCalledTimes(details);
      if (outcome === 'agent-change') expect(container.querySelector('[data-testid="history-import-operation"]')).toBeNull();
    },
  );

  it('never lets an older refresh overwrite the snapshot loaded after a command', async () => {
    const oldRefresh = deferred<{ streams: never[]; nextCursor: null }>();
    const newRefresh = deferred<{ streams: [typeof stream]; nextCursor: null }>();
    mocks.conversationHistoryStreams.mockReturnValueOnce(oldRefresh.promise).mockReturnValueOnce(newRefresh.promise);
    mocks.discoverSessions.mockResolvedValue({ discoveredSessionCount: 1, readerDriftSessionCount: 0 });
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

  it('shows reader drift while making newly discovered sessions available', async () => {
    mocks.conversationHistoryStreams.mockResolvedValueOnce({ streams: [], nextCursor: null }).mockResolvedValueOnce({ streams: [stream], nextCursor: null });
    mocks.conversationHistoryStream.mockResolvedValue({ stream, ranges: [], nextCursor: null, totalRanges: 0 });
    mocks.discoverSessions.mockResolvedValue({ discoveredSessionCount: 2, readerDriftSessionCount: 1 });

    await act(async () => {
      root.render(<ConversationHistoryPanel locale="en" agents={[{ agentRegistrationId: 'agent-codex', displayName: 'Codex' }]} />);
    });
    const discover = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Find history sessions');
    if (discover === undefined) throw new Error('missing history discovery command');
    await act(async () => discover.click());

    expect(container.querySelector('[data-testid="history-reader-drift-sessions"]')?.textContent).toContain('1 of the listed sessions');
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

  it('keeps a replacement stream page busy when the cancelled range page rejects', async () => {
    const range = {
      historyRangeId: 'range-0',
      nativeRangeKey: 'turn:0',
      rangeSeq: 0,
      fidelity: 'ORIGINAL_COMPLETE' as const,
      missingReason: null,
      compressionSource: null,
      estimatedLossNote: null,
      plannedEventCount: 1,
      importedEventCount: 0,
      importState: 'PENDING' as const,
      importOperationId: null,
    };
    const { promise: pendingRange, reject: rejectRange } = deferred<never>();
    const pendingStreams = deferred<{ streams: (typeof stream)[]; nextCursor: string | null }>();
    mocks.conversationHistoryStreams.mockResolvedValueOnce({ streams: [stream], nextCursor: 'streams-next' }).mockReturnValueOnce(pendingStreams.promise);
    mocks.conversationHistoryStream
      .mockResolvedValueOnce({ stream, ranges: [range], nextCursor: 'ranges-next', totalRanges: 2 })
      .mockReturnValueOnce(pendingRange);
    try {
      await act(async () => root.render(<ConversationHistoryPanel locale="en" agents={[{ agentRegistrationId: 'agent-codex', displayName: 'Codex' }]} />));
      const first = container.querySelector<HTMLElement>('[data-testid="history-range-turn:0"]');
      const more = container.querySelector<HTMLButtonElement>('[data-testid="history-streams-load-more"]');
      if (first === null || more === null) throw new Error('missing history pagination controls');
      await act(async () => {
        first.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
        more.click();
      });
      expect(mocks.conversationHistoryStreams).toHaveBeenCalledTimes(2);
      expect(mocks.conversationHistoryStream).toHaveBeenCalledTimes(2);
      expect(mocks.conversationHistoryStream.mock.calls[1]?.[2].aborted).toBe(true);
      await act(async () => {
        rejectRange(new Error('cancelled range failed late'));
        await pendingRange.catch(() => undefined);
      });
      expect(more.disabled).toBe(true);
      expect(container.textContent).not.toContain('cancelled range failed late');
      await act(async () => pendingStreams.resolve({ streams: [], nextCursor: null }));
      expect(container.querySelector('select')?.disabled).toBe(false);
    } finally {
      await act(async () => {
        rejectRange(new Error('fixture range cleanup'));
        pendingStreams.resolve({ streams: [], nextCursor: null });
        await Promise.allSettled([pendingRange, pendingStreams.promise]);
      });
    }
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

  it.each(['close', 'success', 'conflict', 'unknown'] as const)('keeps compressed preview lifetime bounded for %s', async (outcome) => {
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
    if (outcome !== 'close') {
      await act(async () => refresh.resolve({ streams: [stream], nextCursor: null }));
      const { promise: pending, resolve: complete, reject } = deferred<unknown>();
      mocks.confirmHistoryImportPreview.mockReturnValue(pending);
      const confirm = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Confirm compressed import');
      if (confirm === undefined) throw new Error('missing compressed confirmation');
      expect(confirm.disabled).toBe(false);
      await act(async () => confirm.click());
      expect(mocks.confirmHistoryImportPreview).toHaveBeenCalledExactlyOnceWith('request-1');
      const reads = mocks.conversationHistoryStreams.mock.calls.length;
      await act(async () => root.render(null));
      await act(async () => {
        if (outcome === 'success') complete({ operation: { operationId: 'operation-1', state: 'PENDING', plannedEventCount: 3, importedEventCount: 0 } });
        else
          reject(
            outcome === 'conflict'
              ? new ApiCommandError('HISTORY_IMPORT_PREVIEW_INVALID', 409, undefined)
              : new ApiCommandOutcomeUnknown('/api/v1/conversation-history/import-previews/request-1/confirm', new Error('response lost')),
          );
      });
      expect(mocks.historyImportOperation).not.toHaveBeenCalled();
      expect(mocks.conversationHistoryStreams).toHaveBeenCalledTimes(reads);
      return;
    }
    const cancel = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Cancel');
    if (cancel === undefined) throw new Error('missing history preview cancel button');
    expect(cancel.disabled).toBe(false);
    await act(async () => cancel.click());
    expect(container.querySelector('dialog[open]')).toBeNull();
    await act(async () => refresh.resolve({ streams: [stream], nextCursor: null }));
  });
  it.each(['PENDING', 'RUNNING', 'COMPLETED', 'REVOKED', 'FAILED', null])(
    'recovers the first loaded range %s receipt without replaying import',
    async (state) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
      mocks.conversationHistoryStreams.mockResolvedValue({ streams: [stream], nextCursor: null });
      mocks.conversationHistoryStream.mockResolvedValue({
        stream,
        ranges: [historyRange('a', state === null ? null : 'operation-a')],
        nextCursor: null,
        totalRanges: 1,
      });
      mocks.historyImportOperation.mockResolvedValue({ operation: historyOperation('operation-a', state ?? 'PENDING') });
      await act(async () => root.render(<ConversationHistoryPanel locale="en" agents={[{ agentRegistrationId: 'agent-codex', displayName: 'Codex' }]} />));
      expect(mocks.historyImportOperation).toHaveBeenCalledTimes(state === null ? 0 : 1);
      await act(async () => vi.advanceTimersByTimeAsync(250));
      expect(mocks.historyImportOperation).toHaveBeenCalledTimes(state === null ? 0 : state === 'PENDING' || state === 'RUNNING' ? 2 : 1);
      if (state !== null) expect(container.querySelector('[data-testid="history-import-operation"]')?.textContent).toContain('turn:a');
      expect(mocks.requestHistoryImport).not.toHaveBeenCalled();
      expect(mocks.createHistoryImportPreview).not.toHaveBeenCalled();
      expect(mocks.confirmHistoryImportPreview).not.toHaveBeenCalled();
      expect(mocks.discoverRanges).not.toHaveBeenCalled();
    },
  );

  it.each(['success', 'failure'])('ignores a late %s after switching the selected range', async (outcome) => {
    const previous = deferred<unknown>();
    mocks.conversationHistoryStreams.mockResolvedValue({ streams: [stream], nextCursor: null });
    mocks.conversationHistoryStream.mockResolvedValue({
      stream,
      ranges: [historyRange('a', 'operation-a'), historyRange('b', 'operation-b')],
      nextCursor: null,
      totalRanges: 2,
    });
    mocks.historyImportOperation.mockImplementation((id: string) =>
      id === 'operation-a' ? previous.promise : Promise.resolve({ operation: historyOperation(id, 'COMPLETED') }),
    );
    await act(async () => root.render(<ConversationHistoryPanel locale="en" agents={[{ agentRegistrationId: 'agent-codex', displayName: 'Codex' }]} />));
    const firstSignal = mocks.historyImportOperation.mock.calls[0]?.[1] as AbortSignal;
    const choices = [...container.querySelectorAll('button')].filter((button) => button.textContent === 'View this range progress');
    expect(choices).toHaveLength(2);
    await act(async () => choices[1]!.click());
    expect(firstSignal.aborted).toBe(true);
    await act(async () => {
      if (outcome === 'success') previous.resolve({ operation: historyOperation('operation-a', 'FAILED') });
      else previous.reject(new ApiCommandError('HISTORY_IMPORT_OPERATION_NOT_FOUND', 404, undefined));
    });
    expect(mocks.historyImportOperation.mock.calls.map(([id]) => id)).toEqual(['operation-a', 'operation-b']);
    expect(container.querySelector('[data-testid="history-import-operation"]')?.textContent).toContain('turn:b');
    expect(container.querySelector('[data-testid="history-import-operation"]')?.textContent).toContain('3/3');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(mocks.requestHistoryImport).not.toHaveBeenCalled();
  });

  it('pauses hidden reads, restores visibility, and requires explicit continuation after exhaustion', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    mocks.conversationHistoryStreams.mockResolvedValue({ streams: [stream], nextCursor: null });
    mocks.conversationHistoryStream.mockResolvedValue({ stream, ranges: [historyRange('a', 'operation-a')], nextCursor: null, totalRanges: 1 });
    mocks.historyImportOperation.mockResolvedValue({ operation: historyOperation('operation-a', 'RUNNING') });
    await act(async () => root.render(<ConversationHistoryPanel locale="en" agents={[{ agentRegistrationId: 'agent-codex', displayName: 'Codex' }]} />));
    expect(mocks.historyImportOperation).not.toHaveBeenCalled();
    visibility.mockReturnValue('visible');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(mocks.historyImportOperation).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    const count = mocks.historyImportOperation.mock.calls.length;
    expect(count).toBeLessThan(40);
    expect(container.querySelector('[data-testid="history-observation-paused"]')).not.toBeNull();
    visibility.mockReturnValue('hidden');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    visibility.mockReturnValue('visible');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(mocks.historyImportOperation).toHaveBeenCalledTimes(count);
    mocks.historyImportOperation.mockResolvedValue({ operation: historyOperation('operation-a', 'COMPLETED') });
    const resume = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Check current status');
    if (resume === undefined) throw new Error('history continuation missing');
    await act(async () => resume.click());
    expect(mocks.historyImportOperation).toHaveBeenCalledTimes(count + 1);
    expect(container.querySelector('[data-testid="history-observation-paused"]')).toBeNull();
    expect(container.querySelector('[data-testid="history-import-operation"]')?.textContent).toContain('3/3');
    expect(mocks.requestHistoryImport).not.toHaveBeenCalled();
  });
  it.each(['selection', 'hidden'] as const)('discards a terminal history metadata refresh after %s', async (boundary) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    const obsolete = deferred<unknown>();
    mocks.conversationHistoryStreams.mockResolvedValueOnce({ streams: [stream], nextCursor: null }).mockReturnValue(obsolete.promise);
    mocks.conversationHistoryStream.mockResolvedValue({
      stream,
      ranges: [historyRange('a', 'operation-a'), historyRange('b', 'operation-b')],
      nextCursor: null,
      totalRanges: 2,
    });
    mocks.historyImportOperation.mockImplementation(async (id: string) => ({
      operation: historyOperation(id, id === 'operation-a' ? 'COMPLETED' : 'RUNNING'),
    }));
    await act(async () => root.render(<ConversationHistoryPanel locale="en" agents={[{ agentRegistrationId: 'agent-codex', displayName: 'Codex' }]} />));
    expect(mocks.conversationHistoryStreams).toHaveBeenCalledTimes(2);
    const metadataSignal = mocks.conversationHistoryStreams.mock.calls[1]?.[1] as AbortSignal;
    if (boundary === 'selection') {
      const choices = [...container.querySelectorAll('button')].filter((button) => button.textContent === 'View this range progress');
      await act(async () => choices[1]!.click());
    } else {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    }
    await act(async () => obsolete.resolve({ streams: [stream], nextCursor: null }));
    expect.soft(metadataSignal.aborted).toBe(true);
    expect(mocks.conversationHistoryStream).toHaveBeenCalledTimes(1);
    expect(mocks.requestHistoryImport).not.toHaveBeenCalled();
  });
  it.each([null, 'past-operation'])('only offers unavailable-range progress when its receipt identity exists: %s', async (operationId) => {
    mocks.conversationHistoryStreams.mockResolvedValue({ streams: [stream], nextCursor: null });
    mocks.conversationHistoryStream.mockResolvedValue({
      stream,
      ranges: [{ ...historyRange('unavailable', operationId), fidelity: 'UNAVAILABLE', importState: 'SKIPPED_UNAVAILABLE' }],
      nextCursor: null,
      totalRanges: 1,
    });
    mocks.historyImportOperation.mockResolvedValue({ operation: historyOperation('past-operation', 'FAILED') });
    await act(async () => root.render(<ConversationHistoryPanel locale="en" agents={[{ agentRegistrationId: 'agent-codex', displayName: 'Codex' }]} />));
    const range = container.querySelector('[data-testid="history-range-turn:unavailable"]');
    expect(range?.querySelectorAll('button')).toHaveLength(operationId === null ? 0 : 1);
    expect(mocks.historyImportOperation).toHaveBeenCalledTimes(operationId === null ? 0 : 1);
    expect(mocks.requestHistoryImport).not.toHaveBeenCalled();
    expect(mocks.createHistoryImportPreview).not.toHaveBeenCalled();
  });
});
