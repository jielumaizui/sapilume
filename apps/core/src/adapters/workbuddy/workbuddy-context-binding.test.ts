import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { workBuddyContextBindingVerifier } from './workbuddy-context-binding.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const native = { nativeSessionId: 'child-session', nativeTurnId: 'child-turn' };
const parent = { nativeSessionId: 'parent-session', nativeTurnId: 'parent-turn' };
function fixture(metadata: Record<string, unknown> = {}, suffix = '\n') {
  const root = mkdtempSync(join(tmpdir(), 'sapi-child-binding-'));
  roots.push(root);
  const directory = join(root, 'projects', 'synthetic', parent.nativeSessionId, 'subagents');
  mkdirSync(directory, { recursive: true });
  const row = {
    type: 'message',
    role: 'user',
    sessionId: native.nativeSessionId,
    providerData: { conversationRequestId: native.nativeTurnId, rootRequestId: parent.nativeTurnId, futureMetadata: true, ...metadata },
    content: [{ type: 'input_text', text: 'synthetic delegated input' }],
    futureField: {},
  };
  const path = join(directory, 'agent-synthetic.jsonl');
  const bytes = JSON.stringify(row) + suffix;
  writeFileSync(path, bytes);
  return { root, directory, path, bytes, verify: workBuddyContextBindingVerifier(root) };
}
it('binds a child native request only to its exact parent Run provenance without a version ceiling', async () => {
  const { verify } = fixture();
  const signal = new AbortController().signal;
  expect(await verify(native, parent, signal)).toBe(true);
  expect(await verify({ ...native, nativeTurnId: 'other' }, parent, signal)).toBe(false);
  expect(await verify(native, { ...parent, nativeTurnId: 'other' }, signal)).toBe(false);
  expect(await verify(native, { ...parent, nativeSessionId: 'other' }, signal)).toBe(false);
  expect(await verify(native, { ...parent, nativeSessionId: '..' }, signal)).toBe(false);
});
it.each(['isSummary', 'isCompacted', 'isCompactInternal', 'isMeta', 'skipRun'])('refuses %s as native delegation evidence', async (flag) => {
  const { verify } = fixture({ [flag]: true });
  expect(await verify(native, parent, new AbortController().signal)).toBe(false);
});
it('refuses incomplete writes, ambiguous copies, symlinks and cancellation', async () => {
  const f = fixture({}, '');
  const signal = new AbortController().signal;
  expect(await f.verify(native, parent, signal)).toBe(false);
  writeFileSync(f.path, f.bytes + '\n');
  writeFileSync(join(f.directory, 'agent-duplicate.jsonl'), f.bytes + '\n');
  expect(await f.verify(native, parent, signal)).toBe(false);
  rmSync(join(f.directory, 'agent-duplicate.jsonl'));
  rmSync(f.path);
  const outside = join(f.root, 'outside.jsonl');
  writeFileSync(outside, f.bytes + '\n');
  symlinkSync(outside, f.path);
  expect(await f.verify(native, parent, signal)).toBe(false);
  const controller = new AbortController();
  controller.abort();
  expect(await f.verify(native, parent, controller.signal)).toBe(false);
});
it('rejects malformed metadata and oversized input', async () => {
  const f = fixture();
  writeFileSync(f.path, '{not-json}\n');
  expect(await f.verify(native, parent, new AbortController().signal)).toBe(false);
  writeFileSync(f.path, f.bytes + ' '.repeat(8 * 1024 * 1024));
  expect(await f.verify(native, parent, new AbortController().signal)).toBe(false);
});
