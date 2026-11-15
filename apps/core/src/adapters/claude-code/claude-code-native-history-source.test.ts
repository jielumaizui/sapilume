import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { conversationHistoryHarness, driveHistoryImport } from '../../test-support/conversation-history-fixture.js';
import { ClaudeCodeConversationHistoryReader } from './claude-code-conversation-history-reader.js';
import { ClaudeCodeNativeHistorySource } from './claude-code-native-history-source.js';

const directories: string[] = [];
const call = { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 };
beforeEach(() => {
  if (process.platform === 'win32') call.deadlineAtMs = Date.now() + 10_000;
});

function fixture(): { readonly projectsDir: string; readonly write: (name: string, lines: unknown[]) => string } {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-claude-native-history-'));
  directories.push(root);
  const projectsDir = join(root, 'projects');
  mkdirSync(projectsDir);
  return {
    projectsDir,
    write(name, lines) {
      const path = join(projectsDir, name);
      writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
      return path;
    },
  };
}

afterEach(() => {
  productionResourceCleanupPolicy.run(
    'Claude history fixture cleanup failed',
    directories.map(() => () => rmSync(directories.pop()!, { recursive: true, force: true })),
  );
});

describe('ClaudeCodeNativeHistorySource', () => {
  it('discovers and reads only official transcript JSONL with native UUIDs and fidelity loss intact', async () => {
    const files = fixture();
    files.write('session.jsonl', [
      {
        type: 'user',
        sessionId: 'session-1',
        uuid: 'user-1',
        promptId: '8cc57ffe-1847-450d-93cc-480e2424b40c',
        timestamp: '2026-08-17T00:00:00.000Z',
        message: { content: 'exact prompt' },
      },
      {
        type: 'assistant',
        sessionId: 'session-1',
        uuid: 'assistant-1',
        parentUuid: 'user-1',
        timestamp: '2026-08-17T00:00:01.000Z',
        message: { content: [{ type: 'text', text: 'visible answer' }, { type: 'tool_use' }], stop_reason: 'end_turn' },
      },
    ]);
    const source = new ClaudeCodeNativeHistorySource(files.projectsDir);

    await expect(source.listSessions(call)).resolves.toEqual([expect.objectContaining({ nativeSessionId: 'session-1' })]);
    await expect(source.read({ ...call, nativeSessionId: 'session-1' })).resolves.toEqual({
      nativeSessionId: 'session-1',
      source: 'TRANSCRIPT_JSONL',
      turns: [
        {
          turnId: 'user-1',
          nativeTurnId: '8cc57ffe-1847-450d-93cc-480e2424b40c',
          role: 'USER',
          text: 'exact prompt',
          occurredAtMs: Date.parse('2026-08-17T00:00:00.000Z'),
          missingReason: null,
        },
        {
          turnId: 'assistant-1',
          nativeTurnId: '8cc57ffe-1847-450d-93cc-480e2424b40c',
          role: 'ASSISTANT',
          text: 'visible answer',
          occurredAtMs: Date.parse('2026-08-17T00:00:01.000Z'),
          missingReason: 'CLAUDE_TRANSCRIPT_NON_TEXT_BLOCK_OMITTED',
        },
      ],
    });
  });

  it('uses the hook prompt id through native parent UUIDs and withholds tool and orphan entries', async () => {
    const files = fixture();
    files.write('session.jsonl', [
      { type: 'user', sessionId: 'session-1', uuid: 'user-1', promptId: '8cc57ffe-1847-450d-93cc-480e2424b40c', message: { content: 'prompt' } },
      { type: 'assistant', sessionId: 'session-1', uuid: 'tool-call', parentUuid: 'user-1', message: { content: 'tool preamble', stop_reason: 'tool_use' } },
      { type: 'user', sessionId: 'session-1', uuid: 'tool-result', parentUuid: 'tool-call', message: { content: 'tool output' } },
      { type: 'assistant', sessionId: 'session-1', uuid: 'final', parentUuid: 'tool-result', message: { content: 'final answer', stop_reason: 'end_turn' } },
      { type: 'assistant', sessionId: 'session-1', uuid: 'orphan', parentUuid: 'missing', message: { content: 'not attributed', stop_reason: 'end_turn' } },
    ]);
    const source = new ClaudeCodeNativeHistorySource(files.projectsDir);
    await source.listSessions(call);
    const snapshot = await source.read({ ...call, nativeSessionId: 'session-1' });
    expect(snapshot.turns.map((turn) => [turn.turnId, turn.nativeTurnId, turn.text, turn.missingReason])).toEqual([
      ['user-1', '8cc57ffe-1847-450d-93cc-480e2424b40c', 'prompt', null],
      ['tool-call', '8cc57ffe-1847-450d-93cc-480e2424b40c', null, 'CLAUDE_TRANSCRIPT_ASSISTANT_NOT_TERMINAL'],
      ['tool-result', 'tool-result', null, 'CLAUDE_TRANSCRIPT_PROMPT_ID_UNAVAILABLE'],
      ['final', '8cc57ffe-1847-450d-93cc-480e2424b40c', 'final answer', null],
      ['orphan', 'orphan', null, 'CLAUDE_TRANSCRIPT_PROMPT_ID_UNAVAILABLE'],
    ]);
  });

  it('marks a native message larger than the event page budget unavailable', async () => {
    const files = fixture();
    files.write('large-entry.jsonl', [
      {
        type: 'user',
        sessionId: 'session-1',
        uuid: 'user-1',
        promptId: '8cc57ffe-1847-450d-93cc-480e2424b40c',
        message: { content: 'x'.repeat(1_100_000) },
      },
    ]);
    const source = new ClaudeCodeNativeHistorySource(files.projectsDir);
    await source.listSessions(call);
    await expect(source.read({ ...call, nativeSessionId: 'session-1' })).resolves.toMatchObject({
      turns: [{ text: null, missingReason: 'CLAUDE_TRANSCRIPT_VISIBLE_TEXT_TOO_LARGE' }],
    });
  });

  it('rejects duplicate session and entry identities instead of choosing another transcript', async () => {
    const files = fixture();
    files.write('one.jsonl', [
      { type: 'user', sessionId: 'session-1', uuid: 'entry-1', promptId: '8cc57ffe-1847-450d-93cc-480e2424b40c', message: { content: 'one' } },
    ]);
    files.write('two.jsonl', [
      { type: 'user', sessionId: 'session-1', uuid: 'entry-2', promptId: '8cc57ffe-1847-450d-93cc-480e2424b40c', message: { content: 'two' } },
    ]);
    await expect(new ClaudeCodeNativeHistorySource(files.projectsDir).listSessions(call)).rejects.toThrow('CLAUDE_CODE_HISTORY_DUPLICATE_SESSION');

    const duplicated = fixture();
    duplicated.write('session.jsonl', [
      { type: 'user', sessionId: 'session-1', uuid: 'entry-1', promptId: '8cc57ffe-1847-450d-93cc-480e2424b40c', message: { content: 'one' } },
      { type: 'assistant', sessionId: 'session-1', uuid: 'entry-1', parentUuid: 'entry-1', message: { content: 'two', stop_reason: 'end_turn' } },
    ]);
    await expect(new ClaudeCodeNativeHistorySource(duplicated.projectsDir).listSessions(call)).rejects.toThrow('CLAUDE_CODE_TRANSCRIPT_DUPLICATE_ENTRY_ID');
  });

  it('fails closed on malformed or identity-less native turns instead of silently dropping them', async () => {
    const malformed = fixture();
    writeFileSync(join(malformed.projectsDir, 'session.jsonl'), '{not-json}\n');
    await expect(new ClaudeCodeNativeHistorySource(malformed.projectsDir).listSessions(call)).rejects.toThrow('CLAUDE_CODE_TRANSCRIPT_MALFORMED_JSON');

    const identityLess = fixture();
    identityLess.write('session.jsonl', [{ type: 'user', sessionId: 'session-1', message: { content: 'prompt' } }]);
    await expect(new ClaudeCodeNativeHistorySource(identityLess.projectsDir).listSessions(call)).rejects.toThrow('CLAUDE_CODE_TRANSCRIPT_ENTRY_ID_INVALID');
  });

  it('ignores symlinked transcript candidates instead of following another filesystem owner', async () => {
    const files = fixture();
    const outside = join(files.projectsDir, '..', 'outside.jsonl');
    writeFileSync(
      outside,
      JSON.stringify({
        type: 'user',
        sessionId: 'session-1',
        uuid: 'entry-1',
        promptId: '8cc57ffe-1847-450d-93cc-480e2424b40c',
        message: { content: 'prompt' },
      }),
    );
    symlinkSync(outside, join(files.projectsDir, 'linked.jsonl'));
    await expect(new ClaudeCodeNativeHistorySource(files.projectsDir).listSessions(call)).resolves.toEqual([]);
  });

  it('rejects a symlinked transcript root and a session replaced after discovery', async () => {
    const files = fixture();
    const path = files.write('session.jsonl', [
      { type: 'user', sessionId: 'session-1', uuid: 'entry-1', promptId: '8cc57ffe-1847-450d-93cc-480e2424b40c', message: { content: 'prompt' } },
    ]);
    const source = new ClaudeCodeNativeHistorySource(files.projectsDir);
    await expect(source.listSessions(call)).resolves.toHaveLength(1);
    writeFileSync(
      path,
      `${JSON.stringify({
        type: 'user',
        sessionId: 'session-1',
        uuid: 'entry-2',
        promptId: '8cc57ffe-1847-450d-93cc-480e2424b40c',
        message: { content: 'replacement' },
      })}\n`,
    );
    await expect(source.read({ ...call, nativeSessionId: 'session-1' })).rejects.toThrow('CLAUDE_CODE_TRANSCRIPT_CHANGED');

    const container = mkdtempSync(join(tmpdir(), 'sapilume-claude-native-history-root-'));
    directories.push(container);
    const linkedRoot = join(container, 'projects-link');
    symlinkSync(files.projectsDir, linkedRoot);
    await expect(new ClaudeCodeNativeHistorySource(linkedRoot).listSessions(call)).rejects.toThrow('CONNECTOR_PATH_NOT_DIRECTORY');
  });

  it('bounds directory entries and pending directories while cancellation remains live during enumeration', async () => {
    const files = fixture();
    for (let index = 0; index < 20_000; index += 1) {
      const sessionId = `session-${index.toString().padStart(5, '0')}`;
      files.write(`${sessionId}.jsonl`, [
        { type: 'user', sessionId, uuid: `entry-${index}`, promptId: '8cc57ffe-1847-450d-93cc-480e2424b40c', message: { content: 'prompt' } },
      ]);
    }
    const source = new ClaudeCodeNativeHistorySource(files.projectsDir);
    const sessions = await source.listSessions({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 60_000 });
    expect(sessions).toHaveLength(20_000);
    expect(sessions[0]?.nativeSessionId).toBe('session-00000');
    expect(sessions.at(-1)?.nativeSessionId).toBe('session-19999');

    writeFileSync(join(files.projectsDir, 'noise.txt'), '');
    await expect(
      source.listSessions({
        signal: AbortSignal.timeout(1),
        deadlineAtMs: Date.now() + 30_000,
      }),
    ).rejects.toThrow('CLAUDE_CODE_HISTORY_CANCELLED');
    await expect(
      source.listSessions({
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 30_000,
      }),
    ).rejects.toThrow('CLAUDE_CODE_HISTORY_DISCOVERY_ENTRY_LIMIT');

    const tree = fixture();
    for (let index = 0; index <= 2_048; index += 1) {
      mkdirSync(join(tree.projectsDir, `directory-${index.toString().padStart(4, '0')}`));
    }
    await expect(
      new ClaudeCodeNativeHistorySource(tree.projectsDir).listSessions({
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 30_000,
      }),
    ).rejects.toThrow('CLAUDE_CODE_HISTORY_DISCOVERY_STACK_LIMIT');
  }, 120_000);

  it('preserves all 20000 turns in one transcript in their original order', async () => {
    const files = fixture();
    const entries = Array.from({ length: 20_000 }, (_, index) => ({
      type: index % 2 === 0 ? 'user' : 'assistant',
      sessionId: 'large-session',
      uuid: `entry-${index}`,
      ...(index % 2 === 0 ? { promptId: `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}` } : { parentUuid: `entry-${index - 1}` }),
      message: { content: `原文-${index}`, stop_reason: index % 2 === 0 ? undefined : 'end_turn' },
    }));
    files.write('large.jsonl', entries);
    const source = new ClaudeCodeNativeHistorySource(files.projectsDir);
    const input = { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 };
    await expect(source.listSessions(input)).resolves.toHaveLength(1);
    const snapshot = await source.read({ ...input, nativeSessionId: 'large-session' });
    expect(snapshot.turns).toEqual(
      entries.map((entry, index) => ({
        turnId: entry.uuid,
        nativeTurnId: `00000000-0000-4000-8000-${(index % 2 === 0 ? index : index - 1).toString(16).padStart(12, '0')}`,
        role: entry.type === 'user' ? 'USER' : 'ASSISTANT',
        text: entry.message.content,
        occurredAtMs: null,
        missingReason: null,
      })),
    );
  });

  it.each([0, 10_000, 19_999])('rejects a repeated turn from position %i at the end of one large transcript', async (position) => {
    const files = fixture();
    const entries = Array.from({ length: 20_000 }, (_, index) => ({
      type: 'user',
      sessionId: 'large-session',
      uuid: `entry-${index}`,
      promptId: `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`,
      message: { content: `prompt-${index}` },
    }));
    files.write('duplicate.jsonl', [...entries, entries[position]!]);
    await expect(
      new ClaudeCodeNativeHistorySource(files.projectsDir).listSessions({
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 10_000,
      }),
    ).rejects.toThrow('CLAUDE_CODE_TRANSCRIPT_DUPLICATE_ENTRY_ID');
  });

  it('resolves parents appearing later without changing transcript order or terminal filtering', async () => {
    const files = fixture();
    const promptId = '8cc57ffe-1847-450d-93cc-480e2424b40c';
    files.write('forward.jsonl', [
      { type: 'assistant', sessionId: 'one', uuid: 'final', parentUuid: 'middle', message: { content: 'answer', stop_reason: 'end_turn' } },
      { type: 'assistant', sessionId: 'one', uuid: 'middle', parentUuid: 'user', message: { content: 'preamble', stop_reason: 'tool_use' } },
      { type: 'user', sessionId: 'one', uuid: 'user', promptId, message: { content: 'question' } },
    ]);
    const source = new ClaudeCodeNativeHistorySource(files.projectsDir);
    const input = { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 };
    await source.listSessions(input);
    const snapshot = await source.read({ ...input, nativeSessionId: 'one' });
    expect(snapshot.turns.map((turn) => [turn.turnId, turn.nativeTurnId, turn.text, turn.missingReason])).toEqual([
      ['final', promptId, 'answer', null],
      ['middle', promptId, null, 'CLAUDE_TRANSCRIPT_ASSISTANT_NOT_TERMINAL'],
      ['user', promptId, 'question', null],
    ]);
  });

  it.each([1, 20_000])('rejects a parent cycle spanning %i transcript entries', async (length) => {
    const files = fixture();
    files.write(
      'cycle.jsonl',
      Array.from({ length }, (_, index) => ({
        type: 'assistant',
        sessionId: 'one',
        uuid: `entry-${index}`,
        parentUuid: `entry-${(index + 1) % length}`,
        message: { content: 'unattributed', stop_reason: 'end_turn' },
      })),
    );
    await expect(
      new ClaudeCodeNativeHistorySource(files.projectsDir).listSessions({
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 10_000,
      }),
    ).rejects.toThrow('CLAUDE_CODE_TRANSCRIPT_PARENT_CYCLE');
  });

  it.each([false, true])('keeps turn identity scoped to its session (same-session duplicate: %s)', async (duplicate) => {
    const files = fixture();
    const entry = { type: 'user', sessionId: 'one', uuid: 'shared-id', promptId: '8cc57ffe-1847-450d-93cc-480e2424b40c', message: { content: 'prompt' } };
    files.write('mixed.jsonl', [entry, { ...entry, sessionId: 'two' }, ...(duplicate ? [entry] : [])]);
    await expect(
      new ClaudeCodeNativeHistorySource(files.projectsDir).listSessions({
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 10_000,
      }),
    ).rejects.toThrow(duplicate ? 'CLAUDE_CODE_TRANSCRIPT_DUPLICATE_ENTRY_ID' : 'CLAUDE_CODE_TRANSCRIPT_SESSION_AMBIGUOUS');
  });
});

it('imports only a selected native assistant range and later binds its USER to the same family', async () => {
  const files = fixture();
  const promptId = '8cc57ffe-1847-450d-93cc-480e2424b40c';
  files.write('session.jsonl', [
    { type: 'user', sessionId: 'session-1', uuid: 'user-1', promptId, message: { content: 'native prompt' } },
    { type: 'assistant', sessionId: 'session-1', uuid: 'assistant-1', parentUuid: 'user-1', message: { content: 'native answer', stop_reason: 'end_turn' } },
  ]);
  const { database, history, readers } = conversationHistoryHarness();
  database.run('UPDATE uc_agent_registrations SET agent_type=? WHERE agent_registration_id=?', 'claude-code', 'agent-1');
  const source = new ClaudeCodeNativeHistorySource(files.projectsDir);
  await source.listSessions({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 });
  const reader = new ClaudeCodeConversationHistoryReader(source);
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
  await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false });
  const ranges = history.listHistoryRanges(stream.historyStreamId);
  const assistant = ranges.find((range) => range.nativeRangeKey === 'entry:assistant-1')!;
  const user = ranges.find((range) => range.nativeRangeKey === 'entry:user-1')!;
  expect(assistant).toMatchObject({ fidelity: 'ORIGINAL_COMPLETE', plannedEventCount: 1 });
  const first = history.requestHistoryImport({ userId: 'user-1', historyStreamId: stream.historyStreamId, historyRangeIds: [assistant.historyRangeId] });
  await driveHistoryImport(history);
  expect(history.historyImportOperation(first.operationId)).toMatchObject({ state: 'COMPLETED', importedEventCount: 1, lastErrorCode: null });
  expect(database.all('SELECT native_turn_id, event_kind, origin FROM se_connector_turns')).toEqual([
    { native_turn_id: promptId, event_kind: 'ASSISTANT_STOP_OBSERVED', origin: 'HISTORY_BACKFILL' },
  ]);
  expect(database.get("SELECT count(*) AS n FROM se_evidence WHERE role='USER'")).toEqual({ n: 0 });
  expect(history.listHistoryRanges(stream.historyStreamId).find((range) => range.historyRangeId === user.historyRangeId)).toMatchObject({
    importState: 'PENDING',
    importedEventCount: 0,
  });
  const second = history.requestHistoryImport({ userId: 'user-1', historyStreamId: stream.historyStreamId, historyRangeIds: [user.historyRangeId] });
  await driveHistoryImport(history);
  expect(history.historyImportOperation(second.operationId)).toMatchObject({ state: 'COMPLETED', importedEventCount: 1, lastErrorCode: null });
  expect(database.get('SELECT count(DISTINCT capture_source_id) AS n FROM se_connector_turns')).toEqual({ n: 1 });
  expect(database.get('SELECT count(*) AS n FROM se_connector_turns')).toEqual({ n: 2 });
  expect(database.get('SELECT count(*) AS n FROM se_source_revisions')).toEqual({ n: 2 });
});
