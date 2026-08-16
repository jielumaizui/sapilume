// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConversationHistoryPanel } from './ConversationHistoryPanel';

const mocks = vi.hoisted(() => ({
  conversationHistoryStreams: vi.fn(),
  conversationHistoryStream: vi.fn(),
  discoverSessions: vi.fn(),
}));

vi.mock('../../api/conversation-history-client', () => ({
  conversationHistoryClient: {
    ...mocks,
    discoverRanges: vi.fn(),
    requestHistoryImport: vi.fn(),
    createHistoryImportPreview: vi.fn(),
    confirmHistoryImportPreview: vi.fn(),
    historyImportOperation: vi.fn(),
  },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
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

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('never lets an older refresh overwrite the snapshot loaded after a command', async () => {
    const oldRefresh = deferred<{ streams: never[]; nextCursor: null }>();
    const newRefresh = deferred<{ streams: [typeof stream]; nextCursor: null }>();
    mocks.conversationHistoryStreams
      .mockReturnValueOnce(oldRefresh.promise)
      .mockReturnValueOnce(newRefresh.promise);
    mocks.discoverSessions.mockResolvedValue({ discoveredSessionCount: 1 });
    mocks.conversationHistoryStream.mockResolvedValue({
      stream,
      ranges: [],
      nextCursor: null,
      totalRanges: 0,
    });

    await act(async () => {
      root.render(<ConversationHistoryPanel
        locale="en"
        agents={[{ agentRegistrationId: 'agent-codex', displayName: 'Codex' }]}
      />);
    });
    const discover = [...container.querySelectorAll('button')]
      .find((button) => button.textContent === 'Find history sessions');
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
      root.render(<ConversationHistoryPanel
        locale="en"
        agents={[{ agentRegistrationId: 'agent-codex', displayName: 'Codex' }]}
      />);
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(container.textContent).toContain('new-session');
        expect(container.querySelector('[data-testid="history-streams-load-more"]')).not.toBeNull();
      });
    });
    const loadMore = container.querySelector<HTMLButtonElement>(
      '[data-testid="history-streams-load-more"]',
    );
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
      root.render(<ConversationHistoryPanel
        locale="en"
        agents={[{ agentRegistrationId: 'agent-codex', displayName: 'Codex' }]}
      />);
    });
    await act(async () => {
      await vi.waitFor(() => expect(container.textContent).toContain('session-0'));
    });
    expect(mocks.conversationHistoryStream).toHaveBeenCalledTimes(1);
    expect(container.querySelectorAll('[data-testid^="history-range-"]').length).toBeLessThanOrEqual(8);

    const sessionSelect = [...container.querySelectorAll('select')]
      .find((candidate) => candidate.value === 'stream-0');
    if (sessionSelect === undefined) throw new Error('missing native session selector');
    await act(async () => {
      sessionSelect.value = 'stream-1';
      sessionSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {
      await vi.waitFor(() => expect(mocks.conversationHistoryStream).toHaveBeenCalledTimes(2));
    });
    expect(mocks.conversationHistoryStream).toHaveBeenLastCalledWith(
      'stream-1',
      { limit: 100 },
      expect.any(AbortSignal),
    );
    expect(container.querySelectorAll('[data-testid^="history-range-"]').length).toBeLessThanOrEqual(8);
  });
});
