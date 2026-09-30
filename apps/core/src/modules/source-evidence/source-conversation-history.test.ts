import { describe, expect, it } from 'vitest';
import { createNativeHistoryIntegration } from '../../adapters/agent-connector/native-history-integration.js';
import {
  CLINE_HISTORY_READER_VERSION,
  ClineConversationHistoryReader,
  clineTurnsFromMessages,
} from '../../adapters/cline/cline-conversation-history-reader.js';
import { CodexConversationHistoryReader } from '../../adapters/codex/codex-conversation-history-reader.js';
import { CodexNativeHistorySource } from '../../adapters/codex/codex-native-history-source.js';
import { createHermesHistoryIntegration } from '../../adapters/hermes/hermes-history-integration.js';
import { createOpenCodeHistoryIntegration } from '../../adapters/opencode/opencode-history-integration.js';
import {
  acceptLiveTurn,
  driveHistoryImport,
  conversationHistoryHarness as harness,
  historyEvent,
  rangeReport,
  registerSyntheticStream,
  revisionFacts,
  SyntheticHistoryReader,
} from '../../test-support/conversation-history-fixture.js';
import {
  ConversationHistoryDiscoveryGap,
  ConversationHistoryReaderCancelled,
  ConversationHistoryReaderDrift,
  ConversationHistoryReaderReportInvalid,
  ConversationHistoryReadUnauthorized,
  historyEventContentCut,
} from './source-conversation-history-contract.js';
import '../../test-support/source-conversation-history-import-cases.js';
import '../../test-support/source-conversation-history-compressed-cases.js';
import '../../test-support/source-conversation-history-audit-cases.js';

describe('conversation history discovery', () => {
  it('reconciles a Cline tool loop with its live user and terminal answer', async () => {
    const { database, history, sourceEvidence, drainer, readers } = harness();
    database.run('UPDATE uc_agent_registrations SET agent_type = ? WHERE agent_registration_id = ?', 'cline', 'agent-1');
    const messages = {
      sessionId: 'session-1',
      messages: [
        { id: 'user-1', role: 'user', content: [{ type: 'text', text: 'prompt' }], ts: 1_000 },
        { id: 'assistant-tool', role: 'assistant', content: [{ type: 'tool_use' }], ts: 2_000 },
        { id: 'tool-result', role: 'user', content: [{ type: 'tool_result' }], ts: 3_000 },
        { id: 'assistant-final', role: 'assistant', content: [{ type: 'text', text: 'answer' }], ts: 4_000 },
      ],
    };
    const reader = new ClineConversationHistoryReader({
      listSessions: async () => [{ nativeSessionId: 'session-1', updatedAtMs: null }],
      read: async () => ({ nativeSessionId: 'session-1', source: 'SESSION_MESSAGES', turns: clineTurnsFromMessages('session-1', messages) }),
    });
    readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = history.registerHistoryStream({
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      surfaceId: 'tui',
      nativeSessionId: 'session-1',
      readerId: reader.readerId,
      readerVersion: CLINE_HISTORY_READER_VERSION,
    });
    expect(acceptLiveTurn(sourceEvidence, drainer, { nativeTurnId: 'user-1', eventKind: 'USER_PROMPT_SUBMITTED', payload: 'prompt' }).drained).toBe(
      'committed',
    );
    expect(acceptLiveTurn(sourceEvidence, drainer, { nativeTurnId: 'user-1', eventKind: 'ASSISTANT_STOP_OBSERVED', payload: 'answer' }).drained).toBe(
      'committed',
    );
    await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    const ranges = history.listHistoryRanges(stream.historyStreamId);
    expect(ranges).toHaveLength(2);
    expect(ranges.map((range) => range.fidelity)).toEqual(['ORIGINAL_COMPLETE', 'ORIGINAL_COMPLETE']);
    const operation = history.requestHistoryImport({
      userId: 'user-1',
      historyStreamId: stream.historyStreamId,
      historyRangeIds: ranges.map((range) => range.historyRangeId),
    });
    await driveHistoryImport(history);
    expect(history.historyImportOperation(operation.operationId)?.state).toBe('COMPLETED');
    expect(revisionFacts(database)).toEqual([
      expect.objectContaining({ origin: 'LIVE', native_turn_id: 'user-1' }),
      expect.objectContaining({ origin: 'LIVE', native_turn_id: 'user-1' }),
    ]);
    await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: true });
    expect(history.listHistoryRanges(stream.historyStreamId)).toHaveLength(2);
  });

  it.each([
    ['hermes', 'late-sessions'],
    ['hermes', 'cleanup-failure'],
    ['opencode', 'late-sessions'],
    ['opencode', 'cleanup-failure'],
  ] as const)('settles Windows %s session discovery before accepting %s', async (agentType, outcome) => {
    const { database, history } = harness();
    database.run('UPDATE uc_agent_registrations SET agent_type = ? WHERE agent_registration_id = ?', agentType, 'agent-1');
    let release!: () => void;
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((resolve, fail) => {
      release = resolve;
      reject = fail;
    });
    let nativeSignal!: AbortSignal;
    const input = {
      history,
      userId: () => 'user-1',
      readerCancellationSettlementMs: 1_000,
      registration: () => ({ agentType, connectorInstallationId: 'installation-1' }),
      source: {
        listSessions: async ({ signal }: { signal: AbortSignal }) => {
          nativeSignal = signal;
          await pending;
          return [{ nativeSessionId: 'late-session', updatedAtMs: null }];
        },
        read: async () => {
          throw new Error('unexpected transcript read');
        },
      },
    };
    const integration = agentType === 'hermes' ? createHermesHistoryIntegration(input) : createOpenCodeHistoryIntegration(input);
    const controller = new AbortController();
    let settled = false;
    const discovery = integration
      .discoverSessions({ agentRegistrationId: 'agent-1', signal: controller.signal, deadlineAtMs: Date.now() + 10_000 })
      .catch((error: unknown) => {
        settled = true;
        return error;
      });
    controller.abort();
    try {
      await Promise.resolve();
      await Promise.resolve();
      expect(nativeSignal.aborted).toBe(true);
      expect(settled).toBe(false);
      const failure = new Error('AGENT_CLI_PROCESS_CLOSE_TIMEOUT');
      if (outcome === 'late-sessions') release();
      else reject(failure);
      const result = await discovery;
      if (outcome === 'late-sessions') expect(result).toBeInstanceOf(ConversationHistoryReaderCancelled);
      else {
        expect(result).toBeInstanceOf(AggregateError);
        expect((result as AggregateError).errors).toEqual([expect.any(ConversationHistoryReaderCancelled), failure]);
      }
      expect(history.listHistoryStreams('user-1')).toEqual([]);
    } finally {
      release();
      await discovery;
    }
  });

  it.each([
    ['discover', 'late-content'],
    ['discover', 'cleanup-failure'],
    ['import', 'late-content'],
    ['import', 'cleanup-failure'],
  ] as const)('settles Windows %s cancellation without persisting %s', async (operation, outcome) => {
    const { database, history, readers } = harness({ readerCancellationSettlementMs: 1_000 });
    const reader = new SyntheticHistoryReader();
    readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = registerSyntheticStream(history, reader);
    const event = historyEvent('turn-1', 'USER_PROMPT_SUBMITTED', 'late original content');
    const page = { ranges: [rangeReport('range-1', 'ORIGINAL_COMPLETE', 1, historyEventContentCut([event]))], nextCursor: null, complete: true };
    if (operation === 'import') {
      reader.pushPage(page);
      await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
      history.requestHistoryImport({
        userId: 'user-1',
        historyStreamId: stream.historyStreamId,
        historyRangeIds: history.listHistoryRanges(stream.historyStreamId).map((range) => range.historyRangeId),
      });
    }
    const beforeRanges = history.listHistoryRanges(stream.historyStreamId);
    const beforeStream = history.historyStream(stream.historyStreamId);
    let release!: () => void;
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((resolve, fail) => {
      release = resolve;
      reject = fail;
    });
    reader.describeOverride = async () => {
      await pending;
      return page;
    };
    reader.readOverride = async () => {
      await pending;
      return { events: [event], nextCursor: null, complete: true };
    };
    const controller = new AbortController();
    let settled = false;
    const execution = (
      operation === 'discover'
        ? history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false, signal: controller.signal })
        : history.executeClaim(history.claimDue(Date.now(), 1)[0]!, controller.signal)
    ).catch((error: unknown) => {
      settled = true;
      return error;
    });
    controller.abort();
    try {
      await Promise.resolve();
      await Promise.resolve();
      expect(settled).toBe(false);
      const failure = new Error('AGENT_CLI_PROCESS_CLOSE_TIMEOUT', { cause: new Error('child remains owned') });
      if (outcome === 'late-content') release();
      else reject(failure);
      const result = await execution;
      if (outcome === 'late-content') expect(result).toBeInstanceOf(ConversationHistoryReaderCancelled);
      else {
        expect(result).toBeInstanceOf(AggregateError);
        expect((result as AggregateError).errors).toEqual([expect.any(ConversationHistoryReaderCancelled), failure]);
      }
      expect(history.listHistoryRanges(stream.historyStreamId)).toEqual(beforeRanges);
      expect(history.historyStream(stream.historyStreamId)).toEqual(beforeStream);
      expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM se_sources')?.count).toBe(0);
      expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM se_content_objects')?.count).toBe(0);
    } finally {
      release();
      await execution;
    }
  });

  it('persists no ranges or source content from malformed Codex native dialogue', async () => {
    const { database, history, readers } = harness();
    const reader = new CodexConversationHistoryReader(
      new CodexNativeHistorySource(
        {
          list: async () => [],
          read: async () => ({
            thread: {
              id: 'session-1',
              cliVersion: '0.146.0',
              turns: [
                {
                  id: 'turn-1',
                  items: [
                    { id: 'user-1', type: 'userMessage', content: 'malformed' },
                    { id: 'agent-1', type: 'agentMessage', text: 'surviving answer' },
                  ],
                },
              ],
            },
          }),
        },
        {
          listSessions: async () => [],
          read: async () => {
            throw new Error('unexpected fallback');
          },
        },
        '0.146.0',
      ),
    );
    readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = history.registerHistoryStream({
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      surfaceId: 'tui',
      nativeSessionId: 'session-1',
      readerId: reader.readerId,
      readerVersion: reader.readerVersion,
    });
    await expect(history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false })).rejects.toThrow('CODEX_THREAD_READ_INVALID');
    expect(history.listHistoryRanges(stream.historyStreamId)).toEqual([]);
    expect(history.historyStream(stream.historyStreamId)).toEqual(stream);
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM se_sources')?.count).toBe(0);
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM se_content_objects')?.count).toBe(0);
  });

  it('reads no native history and mutates no discovery state without the exact Agent grant', async () => {
    const { history, dataLifecycle, historyGrant } = harness();
    const reader = new SyntheticHistoryReader();
    const stream = registerSyntheticStream(history, reader);
    dataLifecycle.revokeGrant(historyGrant.permissionId);
    reader.pushPage({
      ranges: [rangeReport('range-a', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: null,
      complete: true,
    });

    await expect(
      history.discoverHistoryRanges({
        historyStreamId: stream.historyStreamId,
        restart: true,
      }),
    ).rejects.toBeInstanceOf(ConversationHistoryReadUnauthorized);
    expect(reader.describeCalls).toEqual([]);
    expect(history.historyStream(stream.historyStreamId)).toMatchObject({
      state: 'ACTIVE',
      discoveryGeneration: 1,
      cursorJson: null,
    });
    expect(history.listHistoryRanges(stream.historyStreamId)).toEqual([]);
  });

  it('commits no discovery facts when the exact grant generation changes in flight', async () => {
    const { database, history, readers, historyGrant } = harness();
    const reader = new SyntheticHistoryReader();
    readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = registerSyntheticStream(history, reader);
    reader.describeOverride = async () => {
      database.run(
        `UPDATE dl_data_use_grants SET generation = generation + 1
         WHERE permission_id = ?`,
        historyGrant.permissionId,
      );
      return {
        ranges: [rangeReport('range-a', 'ORIGINAL_COMPLETE', 1)],
        nextCursor: null,
        complete: true,
      };
    };

    await expect(
      history.discoverHistoryRanges({
        historyStreamId: stream.historyStreamId,
        restart: false,
      }),
    ).rejects.toThrow(ConversationHistoryReadUnauthorized);
    expect(history.listHistoryRanges(stream.historyStreamId)).toEqual([]);
    expect(history.historyStream(stream.historyStreamId)).toMatchObject({
      state: 'ACTIVE',
      cursorJson: null,
    });
  });

  it('registers a stream idempotently and rejects a different reader identity', () => {
    const { history } = harness();
    const reader = new SyntheticHistoryReader();
    const stream = registerSyntheticStream(history, reader);
    const again = registerSyntheticStream(history, reader);
    expect(again.historyStreamId).toBe(stream.historyStreamId);
    expect(again.state).toBe('ACTIVE');
    expect(() =>
      history.registerHistoryStream({
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        surfaceId: 'tui',
        nativeSessionId: 'session-1',
        readerId: 'another-reader',
        readerVersion: 1,
      }),
    ).toThrowError(ConversationHistoryReaderDrift);
  });

  it('advances a reader version only before any range or import receipt exists', async () => {
    const { history } = harness();
    const reader = new SyntheticHistoryReader();
    const initial = registerSyntheticStream(history, reader);
    const identity = {
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      surfaceId: 'tui',
      nativeSessionId: 'session-1',
      readerId: reader.readerId,
    };
    const upgraded = history.registerHistoryStream({ ...identity, readerVersion: reader.readerVersion + 1 });
    expect(upgraded).toMatchObject({
      historyStreamId: initial.historyStreamId,
      readerVersion: reader.readerVersion + 1,
      state: 'ACTIVE',
      cursorJson: null,
      discoveryGeneration: initial.discoveryGeneration + 1,
    });
    expect(() => history.registerHistoryStream({ ...identity, readerVersion: reader.readerVersion })).toThrowError(ConversationHistoryReaderDrift);
    const populated = harness();
    const oldStream = registerSyntheticStream(populated.history, reader);
    reader.pushPage({ ranges: [rangeReport('range-a', 'ORIGINAL_COMPLETE', 1)], nextCursor: null, complete: true });
    await populated.history.discoverHistoryRanges({ historyStreamId: oldStream.historyStreamId, restart: false });
    expect(() => populated.history.registerHistoryStream({ ...identity, readerVersion: reader.readerVersion + 1 })).toThrowError(
      ConversationHistoryReaderDrift,
    );
    const before = populated.history.historyStream(oldStream.historyStreamId);
    populated.readers.delete(`${reader.readerId}@${reader.readerVersion}`);
    await expect(populated.history.discoverHistoryRanges({ historyStreamId: oldStream.historyStreamId, restart: true })).rejects.toThrowError(
      ConversationHistoryReaderDrift,
    );
    expect(populated.history.historyStream(oldStream.historyStreamId)).toEqual(before);
    expect(() =>
      populated.history.requestHistoryImport({
        userId: 'user-1',
        historyStreamId: oldStream.historyStreamId,
        historyRangeIds: populated.history.listHistoryRanges(oldStream.historyStreamId).map((range) => range.historyRangeId),
      }),
    ).toThrowError(ConversationHistoryReaderDrift);
    expect(populated.database.get<{ count: number }>('SELECT COUNT(*) AS count FROM se_history_import_operations')?.count).toBe(0);
  });

  it('keeps live capture and new session discovery available when an older history stream cannot migrate', async () => {
    const { database, history, sourceEvidence, drainer } = harness();
    const reader = new SyntheticHistoryReader();
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({ ranges: [rangeReport('old-range', 'ORIGINAL_COMPLETE', 1)], nextCursor: null, complete: true });
    await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    const before = history.historyStream(stream.historyStreamId);
    const ranges = history.listHistoryRanges(stream.historyStreamId);
    const integration = createNativeHistoryIntegration({
      agentType: 'codex',
      surfaceId: 'tui',
      readerId: reader.readerId,
      readerVersion: reader.readerVersion + 1,
      reader: { listSessions: async () => [{ nativeSessionId: 'session-1' }, { nativeSessionId: 'session-2' }] },
      history,
      userId: () => 'user-1',
      registration: () => ({ agentType: 'codex', connectorInstallationId: 'installation-1' }),
    });

    expect(() =>
      integration.observeSession({ agentRegistrationId: 'agent-1', connectorInstallationId: 'installation-1', nativeSessionId: 'session-1' }),
    ).not.toThrow();
    expect(
      acceptLiveTurn(sourceEvidence, drainer, { nativeTurnId: 'current-turn', eventKind: 'USER_PROMPT_SUBMITTED', payload: 'new live prompt' }).drained,
    ).toBe('committed');
    expect(revisionFacts(database)).toEqual([expect.objectContaining({ origin: 'LIVE', native_turn_id: 'current-turn' })]);
    expect(history.historyStream(stream.historyStreamId)).toEqual(before);
    expect(history.listHistoryRanges(stream.historyStreamId)).toEqual(ranges);
    expect(() =>
      history.observeLiveSession({
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        surfaceId: 'tui',
        nativeSessionId: 'session-1',
        readerId: 'unrelated-reader',
        readerVersion: reader.readerVersion + 1,
      }),
    ).toThrowError(ConversationHistoryReaderDrift);
    await expect(
      integration.discoverSessions({ agentRegistrationId: 'agent-1', signal: new AbortController().signal, deadlineAtMs: Date.now() + 1_000 }),
    ).resolves.toEqual({ discoveredSessionCount: 2, readerDriftSessionCount: 1 });
    expect(history.historyStream(stream.historyStreamId)).toEqual(before);
    expect(history.listHistoryRanges(stream.historyStreamId)).toEqual(ranges);
    expect(history.listHistoryStreams('user-1')).toEqual(
      expect.arrayContaining([expect.objectContaining({ nativeSessionId: 'session-2', readerVersion: reader.readerVersion + 1 })]),
    );
  });

  it('settles an already queued import when its reader version is no longer available', async () => {
    const { history, readers } = harness();
    const reader = new SyntheticHistoryReader();
    const stream = registerSyntheticStream(history, reader);
    reader.setEvents('range-a', [historyEvent('turn-1', 'USER_PROMPT_SUBMITTED', 'original prompt')]);
    reader.pushPage({ ranges: [rangeReport('range-a', 'ORIGINAL_COMPLETE', 1)], nextCursor: null, complete: true });
    await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    const [range] = history.listHistoryRanges(stream.historyStreamId);
    const operation = history.requestHistoryImport({ userId: 'user-1', historyStreamId: stream.historyStreamId, historyRangeIds: [range!.historyRangeId] });
    readers.delete(`${reader.readerId}@${reader.readerVersion}`);
    const [claim] = history.claimDue(Date.now(), 1);
    await expect(history.executeClaim(claim!, new AbortController().signal)).rejects.toThrowError(ConversationHistoryReaderDrift);
    history.failClaim(claim!, { errorCode: 'CONVERSATION_HISTORY_READER_DRIFT' });
    expect(history.historyImportOperation(operation.operationId)).toMatchObject({
      state: 'FAILED',
      attemptCount: 1,
      lastErrorCode: 'CONVERSATION_HISTORY_READER_DRIFT',
    });
    expect(history.listHistoryRanges(stream.historyStreamId)[0]?.importState).toBe('PENDING');
  });

  it('persists out-of-order pages and resumes on the opaque cursor', async () => {
    const { history } = harness();
    const reader = new SyntheticHistoryReader();
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({
      ranges: [rangeReport('range-b', 'ORIGINAL_COMPLETE', 2), rangeReport('range-a', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: 'cursor-1',
      complete: false,
    });
    const first = await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    expect(first.complete).toBe(false);
    expect(history.historyStream(stream.historyStreamId)?.cursorJson).toBe('cursor-1');
    reader.pushPage({
      ranges: [rangeReport('range-c', 'UNAVAILABLE', 0)],
      nextCursor: null,
      complete: true,
    });
    const second = await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    expect(second.complete).toBe(true);
    expect(reader.describeCalls.map((call) => call.cursor)).toEqual([null, 'cursor-1']);
    const ranges = history.listHistoryRanges(stream.historyStreamId);
    expect(ranges.map((range) => range.nativeRangeKey)).toEqual(['range-b', 'range-a', 'range-c']);
    expect(ranges.map((range) => range.rangeSeq)).toEqual([0, 1, 2]);
    expect(ranges.map((range) => range.importState)).toEqual(['PENDING', 'PENDING', 'SKIPPED_UNAVAILABLE']);
    expect(history.historyStream(stream.historyStreamId)?.state).toBe('COMPLETED');
    // A COMPLETED stream does not re-page the reader.
    const third = await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    expect(third.upserted).toBe(0);
    expect(reader.describeCalls).toHaveLength(2);
  });

  it('rejects a range key repeated by a later page without changing accepted facts or cursor', async () => {
    const { history } = harness();
    const reader = new SyntheticHistoryReader();
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({
      ranges: [rangeReport('range-a', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: 'cursor-1',
      complete: false,
    });
    await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    reader.pushPage({
      ranges: [rangeReport('range-a', 'ORIGINAL_PARTIAL', 1)],
      nextCursor: null,
      complete: true,
    });
    await expect(history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false })).rejects.toBeInstanceOf(
      ConversationHistoryReaderReportInvalid,
    );
    expect(history.historyStream(stream.historyStreamId)).toMatchObject({
      cursorJson: 'cursor-1',
      state: 'ACTIVE',
    });
    expect(history.listHistoryRanges(stream.historyStreamId)).toEqual([
      expect.objectContaining({
        nativeRangeKey: 'range-a',
        fidelity: 'ORIGINAL_COMPLETE',
        missingReason: null,
      }),
    ]);
  });

  it('degrades exactly the range a native compaction marker covers, never the whole session', async () => {
    const { history } = harness();
    const reader = new SyntheticHistoryReader();
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({
      ranges: [
        rangeReport('before-compaction', 'ORIGINAL_COMPLETE', 2),
        rangeReport('compacted', 'COMPRESSED', 1),
        rangeReport('after-compaction', 'ORIGINAL_PARTIAL', 3),
      ],
      nextCursor: null,
      complete: true,
    });
    await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    const states = new Map(history.listHistoryRanges(stream.historyStreamId).map((range) => [range.nativeRangeKey, range] as const));
    expect(states.get('before-compaction')?.importState).toBe('PENDING');
    expect(states.get('after-compaction')?.importState).toBe('PENDING');
    expect(states.get('compacted')?.importState).toBe('AWAITING_CONFIRMATION');
    expect(states.get('after-compaction')?.fidelity).toBe('ORIGINAL_PARTIAL');
  });

  it('rescans immutable ranges, appends newly observed ranges and closes one complete generation', async () => {
    const { history } = harness();
    const reader = new SyntheticHistoryReader();
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({
      ranges: [rangeReport('range-a', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: null,
      complete: true,
    });
    await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    reader.pushPage({
      ranges: [rangeReport('range-a', 'ORIGINAL_COMPLETE', 1), rangeReport('range-b', 'ORIGINAL_COMPLETE', 2)],
      nextCursor: null,
      complete: true,
    });

    const rescanned = await history.discoverHistoryRanges({
      historyStreamId: stream.historyStreamId,
      restart: true,
    });
    expect(rescanned.stream).toMatchObject({ state: 'COMPLETED', discoveryGeneration: 2 });
    expect(history.listHistoryRanges(stream.historyStreamId)).toEqual([
      expect.objectContaining({ nativeRangeKey: 'range-a', lastObservedGeneration: 2 }),
      expect.objectContaining({ nativeRangeKey: 'range-b', lastObservedGeneration: 2 }),
    ]);
  });

  it('keeps prior facts and the stream open when a rescan omits an earlier native range', async () => {
    const { history } = harness();
    const reader = new SyntheticHistoryReader();
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({
      ranges: [rangeReport('range-a', 'ORIGINAL_COMPLETE', 1), rangeReport('range-b', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: null,
      complete: true,
    });
    await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    reader.pushPage({
      ranges: [rangeReport('range-b', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: null,
      complete: true,
    });

    await expect(
      history.discoverHistoryRanges({
        historyStreamId: stream.historyStreamId,
        restart: true,
      }),
    ).rejects.toBeInstanceOf(ConversationHistoryDiscoveryGap);
    expect(history.historyStream(stream.historyStreamId)).toMatchObject({
      state: 'ACTIVE',
      discoveryGeneration: 2,
      cursorJson: null,
    });
    expect(
      history.listHistoryRanges(stream.historyStreamId).map((range) => ({
        key: range.nativeRangeKey,
        generation: range.lastObservedGeneration,
      })),
    ).toEqual([
      { key: 'range-a', generation: 1 },
      { key: 'range-b', generation: 1 },
    ]);
  });

  it('rejects changed immutable range facts during a rescan', async () => {
    const { history } = harness();
    const reader = new SyntheticHistoryReader();
    const stream = registerSyntheticStream(history, reader);
    reader.pushPage({
      ranges: [rangeReport('range-a', 'ORIGINAL_COMPLETE', 1)],
      nextCursor: null,
      complete: true,
    });
    await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    reader.pushPage({
      ranges: [rangeReport('range-a', 'ORIGINAL_PARTIAL', 1)],
      nextCursor: null,
      complete: true,
    });
    await expect(
      history.discoverHistoryRanges({
        historyStreamId: stream.historyStreamId,
        restart: true,
      }),
    ).rejects.toBeInstanceOf(ConversationHistoryReaderReportInvalid);
    expect(history.listHistoryRanges(stream.historyStreamId)[0]).toMatchObject({
      fidelity: 'ORIGINAL_COMPLETE',
      lastObservedGeneration: 1,
    });
  });
});
