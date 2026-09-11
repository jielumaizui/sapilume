import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { historyEventContentCut } from '../../modules/source-evidence/source-conversation-history-contract.js';
import { runAllCleanups } from '../../support/resource-cleanup.js';
import { OpenClawConversationHistoryReader } from './openclaw-conversation-history-reader.js';
import { OpenClawNativeHistorySource } from './openclaw-native-history-source.js';

const roots: string[] = [];
afterEach(() => {
  runAllCleanups(
    'OpenClaw history fixture cleanup failed',
    roots.splice(0).map((root) => () => rmSync(root, { recursive: true, force: true })),
  );
});
function live() {
  return { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 };
}

describe('OpenClaw native history source', () => {
  it('reads only a public index-selected JSONL inside the public sessions directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-history-'));
    roots.push(root);
    const sessionsDir = join(root, 'sessions');
    mkdirSync(sessionsDir);
    const transcript = join(sessionsDir, 'transcript.jsonl');
    writeFileSync(
      transcript,
      [
        JSON.stringify({ type: 'session', version: 3, id: 'transcript-1', timestamp: '2026-07-01T00:00:00.000Z', cwd: root }),
        JSON.stringify({ id: 'u', parentId: null, timestamp: '2026-07-01T00:00:00.020Z', type: 'message', message: { role: 'user', content: 'prompt' } }),
        JSON.stringify({ id: 'a', parentId: 'u', timestamp: '2026-07-01T00:00:00.010Z', type: 'message', message: { role: 'assistant', content: 'answer' } }),
        JSON.stringify({
          id: 'm',
          parentId: 'a',
          timestamp: '2026-07-01T00:00:00.030Z',
          type: 'custom',
          customType: 'openclaw:bootstrap-context:full',
          data: { runId: 'run-1', sessionId: 'transcript-1' },
        }),
      ].join('\n'),
    );
    writeFileSync(
      join(sessionsDir, 'sessions.json'),
      JSON.stringify({
        'agent:main:channel': { sessionId: 'transcript-1', sessionFile: 'transcript.jsonl', updatedAt: 20 },
      }),
    );
    const source = new OpenClawNativeHistorySource({ sessionsDir });
    await expect(source.listSessions(live())).resolves.toEqual([
      { nativeSessionId: 'agent:main:channel', transcriptSessionId: 'transcript-1', updatedAtMs: 20 },
    ]);
    await expect(source.read({ ...live(), nativeSessionId: 'agent:main:channel' })).resolves.toMatchObject({
      source: 'PUBLIC_SESSION_JSONL',
      turns: [
        expect.objectContaining({ nativeTurnId: 'run-1', role: 'USER', text: 'prompt', occurredAtMs: Date.parse('2026-07-01T00:00:00.020Z') }),
        expect.objectContaining({ nativeTurnId: 'run-1', role: 'ASSISTANT', text: 'answer', occurredAtMs: Date.parse('2026-07-01T00:00:00.010Z') }),
      ],
    });
    const reader = new OpenClawConversationHistoryReader(source);
    const ranges = await reader.describeRanges({
      ...live(),
      nativeSessionId: 'agent:main:channel',
      cursor: null,
      maxRanges: 10,
      maxBytes: 64 * 1024,
    });
    expect(ranges).toMatchObject({ complete: true, nextCursor: null });
    expect(ranges.ranges.map((range) => range.nativeRangeKey)).toEqual(['run:run-1:USER', 'run:run-1:ASSISTANT']);
    for (const [index, range] of ranges.ranges.entries()) {
      const page = await reader.readRangeEvents({
        ...live(),
        nativeSessionId: 'agent:main:channel',
        nativeRangeKey: range.nativeRangeKey,
        cursor: null,
        maxEvents: 10,
        maxBytes: 64 * 1024,
      });
      const event = {
        nativeTurnId: 'run-1',
        eventKind: index === 0 ? ('USER_PROMPT_SUBMITTED' as const) : ('ASSISTANT_STOP_OBSERVED' as const),
        payload: index === 0 ? 'prompt' : 'answer',
        occurredAtMs: Date.parse(index === 0 ? '2026-07-01T00:00:00.020Z' : '2026-07-01T00:00:00.010Z'),
        stopCycle: index === 0 ? null : 1,
      };
      expect(page).toEqual({ events: [event], complete: true, nextCursor: null });
      expect(range).toMatchObject({ fidelity: 'ORIGINAL_COMPLETE', plannedEventCount: 1, ...historyEventContentCut([event]) });
    }
  });

  it('rejects an index path that escapes the public sessions root', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-history-'));
    roots.push(root);
    const sessionsDir = join(root, 'sessions');
    mkdirSync(sessionsDir);
    writeFileSync(
      join(sessionsDir, 'sessions.json'),
      JSON.stringify({ 'agent:main:channel': { sessionId: 'transcript-1', sessionFile: join(root, 'outside.jsonl') } }),
    );
    await expect(new OpenClawNativeHistorySource({ sessionsDir }).listSessions(live())).rejects.toThrow('OPENCLAW_SESSIONS_INDEX_INVALID');
  });

  it.skipIf(process.platform !== 'win32')('rejects an expired present index observation before publication', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-history-deadline-'));
    roots.push(root);
    const sessionsDir = join(root, 'sessions');
    mkdirSync(sessionsDir);
    writeFileSync(join(sessionsDir, 'sessions.json'), JSON.stringify({ 'agent:main:channel': { sessionId: 'transcript-1', sessionFile: 'transcript.jsonl' } }));
    let clockReads = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (++clockReads === 1 ? 0 : 2));
    try {
      await expect(
        new OpenClawNativeHistorySource({ sessionsDir }).listSessions({
          signal: new AbortController().signal,
          deadlineAtMs: 1,
        }),
      ).rejects.toThrow('OPENCLAW_HISTORY_DEADLINE');
    } finally {
      clock.mockRestore();
    }
  });

  it('propagates the same deadline through file reading into graph parsing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-history-deadline-'));
    roots.push(root);
    const sessionsDir = join(root, 'sessions');
    mkdirSync(sessionsDir);
    writeFileSync(
      join(sessionsDir, 'transcript.jsonl'),
      JSON.stringify({ type: 'session', version: 3, id: 'transcript-1', timestamp: '2026-07-01T00:00:00.000Z', cwd: root }),
    );
    writeFileSync(join(sessionsDir, 'sessions.json'), JSON.stringify({ 'agent:main:channel': { sessionId: 'transcript-1', sessionFile: 'transcript.jsonl' } }));
    let clockReads = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => {
      clockReads += 1;
      return clockReads <= 3 ? 0 : 2;
    });
    try {
      await expect(
        new OpenClawNativeHistorySource({ sessionsDir }).read({
          nativeSessionId: 'agent:main:channel',
          signal: new AbortController().signal,
          deadlineAtMs: 1,
        }),
      ).rejects.toThrow('OPENCLAW_HISTORY_DEADLINE');
    } finally {
      clock.mockRestore();
    }
  });
});
