import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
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

  it.skipIf(process.platform !== 'win32')('preserves all 20000 turns in one transcript in their original order', async () => {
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

  it.skipIf(process.platform !== 'win32').each([0, 10_000, 19_999])(
    'rejects a repeated turn from position %i at the end of one large transcript',
    async (position) => {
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
    },
  );

  it.skipIf(process.platform !== 'win32').each([false, true])('keeps turn identity scoped to its session (same-session duplicate: %s)', async (duplicate) => {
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
