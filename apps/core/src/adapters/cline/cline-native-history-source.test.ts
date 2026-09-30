import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as safeFiles from '@sapilume/agent-connector-bridge/safe-files';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runAllCleanups } from '../../support/resource-cleanup.js';
import { conversationHistoryHarness, driveHistoryImport, revisionFacts } from '../../test-support/conversation-history-fixture.js';
import { createClineHistoryIntegration } from './cline-history-integration.js';
import { ClineNativeHistorySource } from './cline-native-history-source.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  runAllCleanups(
    'Cline history fixture cleanup failed',
    roots.splice(0).map((root) => () => rmSync(root, { recursive: true, force: true })),
  );
});
function fixture(): { root: string; sessions: string } {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-cline-history-'));
  roots.push(root);
  const sessions = join(root, 'sessions');
  const sessionDir = join(sessions, 'session-1');
  mkdirSync(sessionDir, { recursive: true });
  const messagesPath = join(sessionDir, 'session-1.messages.json');
  writeFileSync(
    join(sessionDir, 'session-1.json'),
    JSON.stringify({ session_id: 'session-1', started_at: '1970-01-01T00:00:01.000Z', ended_at: '1970-01-01T00:00:02.000Z', messages_path: messagesPath }),
  );
  writeFileSync(
    messagesPath,
    JSON.stringify({
      sessionId: 'session-1',
      messages: [
        { id: 'user-1', role: 'user', content: [{ type: 'text', text: 'exact public prompt' }], ts: 1_000 },
        { id: 'assistant-1', role: 'assistant', content: [{ type: 'text', text: 'exact public reply' }], ts: 2_000 },
      ],
    }),
  );
  return { root, sessions };
}
const call = () => ({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 });
describe('ClineNativeHistorySource', () => {
  it('imports two native turns from one messages file and preserves their identities after restart', async () => {
    const { sessions } = fixture();
    writeFileSync(
      join(sessions, 'session-1', 'session-1.messages.json'),
      JSON.stringify({
        sessionId: 'session-1',
        messages: [
          { id: 'user-1', role: 'user', content: [{ type: 'text', text: 'first prompt' }] },
          { id: 'assistant-1', role: 'assistant', content: [{ type: 'text', text: 'first answer' }] },
          { id: 'user-2', role: 'user', content: [{ type: 'text', text: 'second prompt' }] },
          { id: 'assistant-2', role: 'assistant', content: [{ type: 'text', text: 'second answer' }] },
        ],
      }),
    );
    const { database, history, readers } = conversationHistoryHarness();
    database.run("UPDATE uc_agent_registrations SET agent_type = 'cline' WHERE agent_registration_id = 'agent-1'");
    const integration = createClineHistoryIntegration({
      history,
      userId: () => 'user-1',
      source: new ClineNativeHistorySource({ sessionsDir: sessions }),
      registration: () => ({ agentType: 'cline', connectorInstallationId: 'installation-1' }),
    });
    readers.set(`${integration.reader.readerId}@${integration.reader.readerVersion}`, integration.reader);
    integration.observeSession({ agentRegistrationId: 'agent-1', connectorInstallationId: 'installation-1', nativeSessionId: 'session-1' });
    const stream = history.listHistoryStreams('user-1')[0]!;
    await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
    const ranges = history.listHistoryRanges(stream.historyStreamId);
    expect(ranges.map(({ nativeRangeKey, fidelity }) => [nativeRangeKey, fidelity])).toEqual([
      ['message:user-1', 'ORIGINAL_COMPLETE'],
      ['message:assistant-1', 'ORIGINAL_COMPLETE'],
      ['message:user-2', 'ORIGINAL_COMPLETE'],
      ['message:assistant-2', 'ORIGINAL_COMPLETE'],
    ]);
    const operation = history.requestHistoryImport({
      userId: 'user-1',
      historyStreamId: stream.historyStreamId,
      historyRangeIds: ranges.map(({ historyRangeId }) => historyRangeId),
    });
    await driveHistoryImport(history);
    expect(history.historyImportOperation(operation.operationId)).toMatchObject({ state: 'COMPLETED', importedEventCount: 4 });
    const revisions = revisionFacts(database);
    expect(revisions.map(({ native_turn_id }) => native_turn_id)).toEqual(['user-1', 'user-1', 'user-2', 'user-2']);
    expect(revisions.every(({ origin }) => origin === 'HISTORY_BACKFILL')).toBe(true);

    await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: true });
    expect(history.listHistoryRanges(stream.historyStreamId)).toEqual(
      expect.arrayContaining(ranges.map((range) => expect.objectContaining({ historyRangeId: range.historyRangeId, importState: 'IMPORTED' }))),
    );
    expect(revisionFacts(database)).toEqual(revisions);
  });

  it.each(['../outside', '..\\outside', 'C:outside'])(
    'blocks live-observed session %j at discovery without reading outside the root',
    async (nativeSessionId) => {
      const { root, sessions } = fixture();
      const messagesPath = join(root, 'outside', 'messages.json');
      mkdirSync(join(root, 'outside'));
      writeFileSync(messagesPath, JSON.stringify({ sessionId: nativeSessionId, messages: [] }));
      writeFileSync(join(root, 'outside.json'), JSON.stringify({ session_id: nativeSessionId, messages_path: messagesPath }));
      const { database, history, readers } = conversationHistoryHarness();
      database.run("UPDATE uc_agent_registrations SET agent_type = 'cline' WHERE agent_registration_id = 'agent-1'");
      const integration = createClineHistoryIntegration({
        history,
        userId: () => 'user-1',
        source: new ClineNativeHistorySource({ sessionsDir: sessions }),
        registration: () => ({ agentType: 'cline', connectorInstallationId: 'installation-1' }),
      });
      readers.set(`${integration.reader.readerId}@${integration.reader.readerVersion}`, integration.reader);
      integration.observeSession({ agentRegistrationId: 'agent-1', connectorInstallationId: 'installation-1', nativeSessionId });
      const stream = history.listHistoryStreams('user-1')[0];
      if (stream === undefined) throw new Error('live observation did not register the stream');
      const read = vi.spyOn(safeFiles, 'readUtf8RegularFileNoFollow');
      await expect(history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false })).rejects.toThrow('CLINE_HISTORY_SESSION_INVALID');
      expect(read).not.toHaveBeenCalled();
      expect(history.historyStream(stream.historyStreamId)).toEqual(stream);
      expect(history.listHistoryRanges(stream.historyStreamId)).toEqual([]);
      expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM se_sources')?.count).toBe(0);
    },
  );

  it('accepts an exact messages file in a regular nested session directory', async () => {
    const { sessions } = fixture();
    const nested = join(sessions, 'session-1', 'messages');
    mkdirSync(nested);
    const messagesPath = join(nested, 'exact.json');
    writeFileSync(
      messagesPath,
      JSON.stringify({ sessionId: 'session-1', messages: [{ id: 'nested-1', role: 'user', content: [{ type: 'text', text: 'nested prompt' }] }] }),
    );
    writeFileSync(join(sessions, 'session-1', 'session-1.json'), JSON.stringify({ session_id: 'session-1', messages_path: messagesPath }));
    await expect(
      new ClineNativeHistorySource({ sessionsDir: sessions }).read({
        nativeSessionId: 'session-1',
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 10_000,
      }),
    ).resolves.toMatchObject({ turns: [{ text: 'nested prompt' }] });
  });

  it.each([
    '.',
    '..',
    '../outside',
    '..\\outside',
    'C:outside',
    'C:\\outside',
    '/outside',
    '\\outside',
    'session-1\0',
    ...(process.platform === 'win32' ? ['session-1.', 'session-1 '] : []),
  ])('rejects session path %j before filesystem access', async (nativeSessionId) => {
    const { root, sessions } = fixture();
    const outside = join(root, 'outside');
    mkdirSync(outside);
    const messagesPath = join(outside, 'messages.json');
    writeFileSync(messagesPath, JSON.stringify({ sessionId: nativeSessionId, messages: [] }));
    writeFileSync(join(root, 'outside.json'), JSON.stringify({ session_id: nativeSessionId, messages_path: messagesPath }));
    const source = new ClineNativeHistorySource({ sessionsDir: sessions });
    await expect(source.read({ nativeSessionId: 'session-1', signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 })).resolves.toMatchObject(
      { nativeSessionId: 'session-1' },
    );
    const read = vi.spyOn(safeFiles, 'readUtf8RegularFileNoFollow');
    const invalidSource = new ClineNativeHistorySource({ sessionsDir: `${sessions}\0` });
    await expect(invalidSource.read({ nativeSessionId, signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 })).rejects.toThrow(
      'CLINE_HISTORY_SESSION_INVALID',
    );
    expect(read).not.toHaveBeenCalled();
  });

  it('reads only session manifest plus its exact public messages path, never a Cline database', async () => {
    const { root, sessions } = fixture();
    writeFileSync(join(root, 'sessions.db'), 'private cache must not be opened');
    const source = new ClineNativeHistorySource({ sessionsDir: sessions });
    await expect(source.listSessions(call())).resolves.toEqual([{ nativeSessionId: 'session-1', updatedAtMs: 2_000 }]);
    await expect(source.read({ ...call(), nativeSessionId: 'session-1' })).resolves.toEqual({
      nativeSessionId: 'session-1',
      source: 'SESSION_MESSAGES',
      turns: [
        {
          turnId: 'user-1',
          nativeTurnId: 'user-1',
          role: 'USER',
          text: 'exact public prompt',
          occurredAtMs: 1_000,
          missingReason: null,
        },
        {
          turnId: 'assistant-1',
          nativeTurnId: 'user-1',
          role: 'ASSISTANT',
          text: 'exact public reply',
          occurredAtMs: 2_000,
          missingReason: null,
        },
      ],
    });
  });
  it('rejects the old numeric timestamp fixture rather than treating it as native Cline 3.0.61 data', async () => {
    const { sessions } = fixture();
    writeFileSync(
      join(sessions, 'session-1', 'session-1.json'),
      JSON.stringify({
        session_id: 'session-1',
        started_at: 1_000,
        messages_path: join(sessions, 'session-1', 'session-1.messages.json'),
      }),
    );
    await expect(new ClineNativeHistorySource({ sessionsDir: sessions }).listSessions(call())).rejects.toThrow('CLINE_SESSION_MANIFEST_INVALID');
  });
  it('fails closed for a manifest path escape, unsafe session directory, or cancelled read', async () => {
    const { root, sessions } = fixture();
    writeFileSync(join(sessions, 'session-1', 'session-1.json'), JSON.stringify({ session_id: 'session-1', messages_path: join(root, 'outside.json') }));
    const source = new ClineNativeHistorySource({ sessionsDir: sessions });
    await expect(source.read({ ...call(), nativeSessionId: 'session-1' })).rejects.toThrow('CLINE_SESSION_MANIFEST_INVALID');
    writeFileSync(
      join(sessions, 'session-1', 'session-1.json'),
      JSON.stringify({
        session_id: 'session-1',
        ended_at: '1970-01-01T00:00:02.000Z',
        messages_path: join(sessions, 'session-1', 'session-1.messages.json'),
      }),
    );
    const unsafe = join(sessions, 'unsafe');
    symlinkSync(join(sessions, 'session-1'), unsafe);
    await expect(source.listSessions(call())).resolves.toEqual([{ nativeSessionId: 'session-1', updatedAtMs: 2_000 }]);
    const aborted = new AbortController();
    aborted.abort();
    await expect(source.listSessions({ ...call(), signal: aborted.signal })).rejects.toThrow('CLINE_HISTORY_CANCELLED');
  });
});
