import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ClineNativeHistorySource } from './cline-native-history-source.js';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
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
    JSON.stringify({ session_id: 'session-1', started_at: 1_000, ended_at: 2_000, messages_path: messagesPath }),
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
const call = { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 };
describe('ClineNativeHistorySource', () => {
  it('reads only session manifest plus its exact public messages path, never a Cline database', async () => {
    const { root, sessions } = fixture();
    writeFileSync(join(root, 'sessions.db'), 'private cache must not be opened');
    const source = new ClineNativeHistorySource({ sessionsDir: sessions });
    await expect(source.listSessions(call)).resolves.toEqual([{ nativeSessionId: 'session-1', updatedAtMs: 2_000 }]);
    await expect(source.read({ ...call, nativeSessionId: 'session-1' })).resolves.toEqual({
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
          nativeTurnId: 'assistant-1',
          role: 'ASSISTANT',
          text: 'exact public reply',
          occurredAtMs: 2_000,
          missingReason: null,
        },
      ],
    });
  });
  it('fails closed for a manifest path escape, unsafe session directory, or cancelled read', async () => {
    const { root, sessions } = fixture();
    writeFileSync(join(sessions, 'session-1', 'session-1.json'), JSON.stringify({ session_id: 'session-1', messages_path: join(root, 'outside.json') }));
    const source = new ClineNativeHistorySource({ sessionsDir: sessions });
    await expect(source.read({ ...call, nativeSessionId: 'session-1' })).rejects.toThrow('CLINE_SESSION_MANIFEST_INVALID');
    writeFileSync(
      join(sessions, 'session-1', 'session-1.json'),
      JSON.stringify({
        session_id: 'session-1',
        ended_at: 2_000,
        messages_path: join(sessions, 'session-1', 'session-1.messages.json'),
      }),
    );
    const unsafe = join(sessions, 'unsafe');
    symlinkSync(join(sessions, 'session-1'), unsafe);
    await expect(source.listSessions(call)).resolves.toEqual([{ nativeSessionId: 'session-1', updatedAtMs: 2_000 }]);
    const aborted = new AbortController();
    aborted.abort();
    await expect(source.listSessions({ ...call, signal: aborted.signal })).rejects.toThrow('CLINE_HISTORY_CANCELLED');
  });
});
