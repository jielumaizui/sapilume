import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { readWorkBuddyChildTranscript, readWorkBuddyTranscript } from './workbuddy-transcript-files.js';

let profile: string;
let parentPath: string;
let childPath: string;
function transcript(sessionId: string, child = false): string {
  return (
    [
      {
        id: 'u1',
        type: 'message',
        role: 'user',
        sessionId,
        timestamp: 1,
        providerData: {
          startsNewUserRequest: true,
          conversationRequestId: child ? 'child-turn' : 'parent-turn',
          ...(child ? { rootRequestId: 'parent-turn' } : {}),
        },
        content: child ? 'delegated\n  input' : '<user_query>original\n  input</user_query>',
      },
      {
        id: 'a1',
        parentId: 'u1',
        type: 'message',
        role: 'assistant',
        sessionId,
        timestamp: 2,
        status: 'completed',
        providerData: { conversationRequestId: child ? 'child-turn' : 'parent-turn' },
        content: 'original\n  answer',
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n'
  );
}
beforeEach(() => {
  profile = mkdtempSync(join(tmpdir(), 'sapi-workbuddy-transcript-'));
  parentPath = join(profile, 'projects', 'synthetic-workspace', 'parent.jsonl');
  childPath = join(profile, 'projects', 'synthetic-workspace', 'parent', 'subagents', 'agent-1.jsonl');
  mkdirSync(dirname(childPath), { recursive: true });
  writeFileSync(parentPath, transcript('parent'));
  writeFileSync(childPath, `\n${transcript('child', true)}`);
});
afterEach(() => rmSync(profile, { recursive: true, force: true }));

it('reads parent originals only at the exact public session path', () => {
  const result = readWorkBuddyTranscript(profile, parentPath, 'parent');
  expect(result.identity).toBeDefined();
  expect(result.ranges).toHaveLength(1);
  expect(result.ranges[0]?.messages.map((message) => message.text)).toEqual(['original\n  input', 'original\n  answer']);
  expect(result.ranges[0]?.turnId).toBe('parent-turn');
});
it('rejects relative, escaped, deeper and mismatched parent paths before reading', () => {
  for (const path of [
    relative(profile, parentPath),
    join(profile, 'outside', 'parent.jsonl'),
    join(dirname(parentPath), 'deeper', 'parent.jsonl'),
    parentPath,
  ]) {
    expect(() => readWorkBuddyTranscript(profile, path, path === parentPath ? 'foreign' : 'parent')).toThrow('WORKBUDDY_TRANSCRIPT_SCOPE_INVALID');
  }
});
it('binds child originals to their native child identity and exact parent turn', () => {
  const result = readWorkBuddyChildTranscript(profile, childPath, 'parent', 'agent-1');
  expect(result.identity).toBeDefined();
  expect(result.ranges[0]?.messages.map((message) => message.text)).toEqual(['delegated\n  input', 'original\n  answer']);
  expect(result.ranges[0]?.messages.map((message) => message.nativeEvent)).toEqual([
    { messageId: 'u1', sessionId: 'child', turnId: 'child-turn', parentSessionId: 'parent', parentTurnId: 'parent-turn', role: 'DELEGATED_INPUT' },
    { messageId: 'a1', sessionId: 'child', turnId: 'child-turn', parentSessionId: 'parent', parentTurnId: 'parent-turn', role: 'ASSISTANT' },
  ]);
});
it('rejects child scope substitutions and unpublished transcripts', () => {
  for (const [path, parent, agent] of [
    [relative(profile, childPath), 'parent', 'agent-1'],
    [parentPath, 'parent', 'agent-1'],
    [join(profile, 'parent', 'subagents', 'agent-1.jsonl'), 'parent', 'agent-1'],
    [childPath, 'foreign-parent', 'agent-1'],
    [childPath, 'parent', 'foreign-agent'],
    [childPath, 'parent', '../agent-1'],
    [join(dirname(childPath), 'agent\\1.jsonl'), 'parent', 'agent\\1'],
    [childPath.replace('subagents', 'other'), 'parent', 'agent-1'],
  ] as const)
    expect(() => readWorkBuddyChildTranscript(profile, path, parent, agent)).toThrow('WORKBUDDY_CHILD_SCOPE_INVALID');
  writeFileSync(childPath, '\n');
  expect(() => readWorkBuddyChildTranscript(profile, childPath, 'parent', 'agent-1')).toThrow('WORKBUDDY_TURN_NOT_PUBLISHED');
});
it('refuses linked public directories even when the apparent path and file identity match', () => {
  const linked = join(profile, 'projects', 'linked-workspace');
  symlinkSync(dirname(parentPath), linked, 'junction');
  expect(() => readWorkBuddyTranscript(profile, join(linked, 'parent.jsonl'), 'parent')).toThrow();
  expect(() => readWorkBuddyChildTranscript(profile, join(linked, 'parent', 'subagents', 'agent-1.jsonl'), 'parent', 'agent-1')).toThrow();
});
it.skipIf(process.platform === 'win32')('refuses linked transcript files instead of following their target', () => {
  const target = join(profile, 'synthetic-target.jsonl');
  writeFileSync(target, transcript('parent'));
  rmSync(parentPath);
  symlinkSync(target, parentPath);
  expect(() => readWorkBuddyTranscript(profile, parentPath, 'parent')).toThrow();
});
it('reports missing, corrupt and foreign-session files instead of claiming complete originals', () => {
  writeFileSync(parentPath, transcript('foreign'));
  expect(() => readWorkBuddyTranscript(profile, parentPath, 'parent')).toThrow('WORKBUDDY_SESSION_MISMATCH');
  writeFileSync(childPath, '{invalid}\n');
  expect(() => readWorkBuddyChildTranscript(profile, childPath, 'parent', 'agent-1')).toThrow();
  rmSync(childPath);
  expect(() => readWorkBuddyChildTranscript(profile, childPath, 'parent', 'agent-1')).toThrow();
});
