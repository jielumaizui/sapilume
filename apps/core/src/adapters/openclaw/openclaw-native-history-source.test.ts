import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenClawNativeHistorySource } from './openclaw-native-history-source.js';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});
const live = { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 };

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
        JSON.stringify({ id: 'u', type: 'message', message: { role: 'user', content: 'prompt' } }),
        JSON.stringify({ id: 'a', parentId: 'u', type: 'message', message: { role: 'assistant', content: 'answer' } }),
        JSON.stringify({
          id: 'm',
          parentId: 'a',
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
    await expect(source.listSessions(live)).resolves.toEqual([{ nativeSessionId: 'agent:main:channel', transcriptSessionId: 'transcript-1', updatedAtMs: 20 }]);
    await expect(source.read({ ...live, nativeSessionId: 'agent:main:channel' })).resolves.toMatchObject({
      source: 'PUBLIC_SESSION_JSONL',
      turns: [expect.objectContaining({ nativeTurnId: 'run-1', role: 'USER' }), expect.objectContaining({ nativeTurnId: 'run-1', role: 'ASSISTANT' })],
    });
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
    await expect(new OpenClawNativeHistorySource({ sessionsDir }).listSessions(live)).rejects.toThrow('OPENCLAW_SESSIONS_INDEX_INVALID');
  });

  it('propagates the same deadline through file reading into graph parsing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-openclaw-history-deadline-'));
    roots.push(root);
    const sessionsDir = join(root, 'sessions');
    mkdirSync(sessionsDir);
    writeFileSync(join(sessionsDir, 'transcript.jsonl'), JSON.stringify({ id: 'record', type: 'event' }));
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
