import { type BigIntStats } from 'node:fs';
import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { type NoFollowFileHandle, openRegularFileNoFollow } from '../../platform/open-regular-file-no-follow.js';
import type { CodexHistorySession, CodexHistorySnapshot, CodexHistoryTurn } from './codex-conversation-history-reader.js';
import { type CodexRolloutSource, CodexRolloutUnavailable } from './codex-native-history-source.js';

const ROLLOUT_MAX_ENTRIES = 10_000;
const ROLLOUT_MAX_BYTES = 64 * 1024 * 1024;
const ROLLOUT_HEADER_MAX_BYTES = 64 * 1024;

const envelopeSchema = z
  .object({
    timestamp: z.string().optional(),
    type: z.string().min(1),
    payload: z.record(z.string(), z.unknown()),
  })
  .passthrough();
const messageSchema = z
  .object({
    type: z.literal('message'),
    role: z.enum(['user', 'assistant']),
    content: z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough()),
  })
  .passthrough();

interface RolloutFile {
  readonly path: string;
  readonly archived: boolean;
  readonly updatedAtMs: number;
  readonly identity: BigIntStats;
}

interface RolloutDirectory {
  readonly path: string;
  readonly archived: boolean;
  readonly identity: BigIntStats;
}

function checkBoundary(input: { signal: AbortSignal; deadlineAtMs: number }): void {
  if (input.signal.aborted) throw new Error('CODEX_HISTORY_CANCELLED');
  if (Date.now() >= input.deadlineAtMs) throw new Error('CODEX_HISTORY_DEADLINE');
}

async function rolloutRoots(codexHome: string): Promise<readonly RolloutDirectory[]> {
  const roots: RolloutDirectory[] = [];
  for (const [name, archived] of [
    ['sessions', false],
    ['archived_sessions', true],
  ] as const) {
    const path = join(codexHome, name);
    const stat = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
    if (stat === null) continue;
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('CODEX_ROLLOUT_ROOT_INVALID');
    roots.push({ path, archived, identity: stat });
  }
  return roots;
}

async function rolloutFiles(roots: readonly RolloutDirectory[], input: { signal: AbortSignal; deadlineAtMs: number }): Promise<readonly RolloutFile[]> {
  const files: RolloutFile[] = [];
  const pending = [...roots];
  let visitedEntries = 0;
  while (pending.length > 0) {
    checkBoundary(input);
    const directory = pending.pop()!;
    const before = await lstat(directory.path, { bigint: true });
    if (before.isSymbolicLink() || !before.isDirectory() || !sameFile(before, directory.identity)) {
      throw new Error('CODEX_ROLLOUT_DIRECTORY_CHANGED');
    }
    const entries = await opendir(directory.path);
    try {
      for (;;) {
        checkBoundary(input);
        const entry = await entries.read();
        if (entry === null) break;
        visitedEntries += 1;
        if (visitedEntries > ROLLOUT_MAX_ENTRIES) throw new Error('CODEX_ROLLOUT_ENTRY_LIMIT');
        const path = join(directory.path, entry.name);
        if (entry.isSymbolicLink()) continue;
        const stat = await lstat(path, { bigint: true });
        if (stat.isSymbolicLink()) throw new Error('CODEX_ROLLOUT_ENTRY_CHANGED');
        if (entry.isDirectory()) {
          if (!stat.isDirectory()) throw new Error('CODEX_ROLLOUT_ENTRY_CHANGED');
          pending.push({ path, archived: directory.archived, identity: stat });
        } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          if (!stat.isFile()) throw new Error('CODEX_ROLLOUT_ENTRY_CHANGED');
          files.push({
            path,
            archived: directory.archived,
            updatedAtMs: Number(stat.mtimeNs) / 1_000_000,
            identity: stat,
          });
        } else if (entry.isDirectory() !== stat.isDirectory() || entry.isFile() !== stat.isFile()) {
          throw new Error('CODEX_ROLLOUT_ENTRY_CHANGED');
        }
      }
    } finally {
      await entries.close();
    }
    const settled = await lstat(directory.path, { bigint: true });
    if (!settled.isDirectory() || !sameFile(before, settled)) {
      throw new Error('CODEX_ROLLOUT_DIRECTORY_CHANGED');
    }
  }
  return files;
}

async function sessionIdentity(file: RolloutFile, input: { signal: AbortSignal; deadlineAtMs: number }): Promise<string> {
  checkBoundary(input);
  const handle = openRegularFileNoFollow(file.path);
  try {
    const before = await handle.statBigInt();
    if (!before.isFile() || !sameFile(before, file.identity)) {
      throw new Error('CODEX_ROLLOUT_FILE_CHANGED');
    }
    const chunk = Buffer.allocUnsafe(ROLLOUT_HEADER_MAX_BYTES);
    const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, 0);
    const newline = chunk.subarray(0, bytesRead).indexOf(0x0a);
    const end = newline < 0 ? bytesRead : newline;
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(chunk.subarray(0, end)));
    } catch {
      throw new Error('CODEX_ROLLOUT_SCHEMA_INVALID');
    }
    const envelope = envelopeSchema.safeParse(raw);
    const id = envelope.success && envelope.data.type === 'session_meta' ? envelope.data.payload.id : null;
    if (typeof id !== 'string' || id.length === 0) throw new Error('CODEX_ROLLOUT_IDENTITY_MISSING');
    const after = await handle.statBigInt();
    if (!sameFile(before, after)) throw new Error('CODEX_ROLLOUT_CHANGED_DURING_READ');
    return id;
  } finally {
    await handle.close();
  }
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs;
}

async function* readUtf8Lines(file: NoFollowFileHandle, input: { readonly signal: AbortSignal; readonly deadlineAtMs: number }): AsyncGenerator<string> {
  const chunk = Buffer.allocUnsafe(64 * 1024);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  let position = 0;
  for (;;) {
    if (input.signal.aborted) throw new Error('CODEX_HISTORY_CANCELLED');
    if (Date.now() >= input.deadlineAtMs) throw new Error('CODEX_HISTORY_DEADLINE');
    const { bytesRead } = await file.read(chunk, 0, chunk.byteLength, position);
    if (bytesRead === 0) break;
    position += bytesRead;
    if (position > ROLLOUT_MAX_BYTES) throw new Error('CODEX_ROLLOUT_TOO_LARGE');
    try {
      pending += decoder.decode(chunk.subarray(0, bytesRead), { stream: true });
    } catch {
      throw new Error('CODEX_ROLLOUT_UTF8_INVALID');
    }
    for (;;) {
      const newline = pending.indexOf('\n');
      if (newline < 0) break;
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      yield line.endsWith('\r') ? line.slice(0, -1) : line;
    }
  }
  try {
    pending += decoder.decode();
  } catch {
    throw new Error('CODEX_ROLLOUT_UTF8_INVALID');
  }
  if (pending.length > 0) yield pending.endsWith('\r') ? pending.slice(0, -1) : pending;
}

interface MutableTurn {
  turnId: string;
  occurredAtMs: number | null;
  userText: string | null;
  assistantText: string | null;
  reasons: string[];
}

export class CodexRolloutHistorySource implements CodexRolloutSource {
  constructor(private readonly codexHome: string) {}

  async listSessions(input: { signal: AbortSignal; deadlineAtMs: number }): Promise<readonly CodexHistorySession[]> {
    const roots = await rolloutRoots(this.codexHome);
    if (roots.length === 0) throw new CodexRolloutUnavailable('CODEX_ROLLOUT_NOT_FOUND');
    const sessions = new Map<string, CodexHistorySession>();
    for (const file of await rolloutFiles(roots, input)) {
      const nativeSessionId = await sessionIdentity(file, input);
      if (sessions.has(nativeSessionId)) throw new Error('CODEX_ROLLOUT_IDENTITY_AMBIGUOUS');
      sessions.set(nativeSessionId, {
        nativeSessionId,
        archived: file.archived,
        updatedAtMs: file.updatedAtMs,
      });
    }
    return [...sessions.values()].sort(
      (left, right) => (right.updatedAtMs ?? 0) - (left.updatedAtMs ?? 0) || left.nativeSessionId.localeCompare(right.nativeSessionId, 'en'),
    );
  }

  async read(input: { nativeSessionId: string; signal: AbortSignal; deadlineAtMs: number }): Promise<CodexHistorySnapshot> {
    const roots = await rolloutRoots(this.codexHome);
    if (roots.length === 0) throw new CodexRolloutUnavailable('CODEX_ROLLOUT_NOT_FOUND');
    const files: RolloutFile[] = [];
    for (const file of await rolloutFiles(roots, input)) {
      if ((await sessionIdentity(file, input)) === input.nativeSessionId) files.push(file);
    }
    if (files.length !== 1) throw new Error('CODEX_ROLLOUT_IDENTITY_AMBIGUOUS');
    const file = files[0]!;
    const handle = openRegularFileNoFollow(file.path);
    const turns = new Map<string, MutableTurn>();
    let current: MutableTurn | null = null;
    let sessionId: string | null = null;
    try {
      const before = await handle.statBigInt();
      if (!before.isFile()) throw new Error('CODEX_ROLLOUT_FILE_INVALID');
      if (!sameFile(before, file.identity)) throw new Error('CODEX_ROLLOUT_FILE_CHANGED');
      if (before.size > ROLLOUT_MAX_BYTES) throw new Error('CODEX_ROLLOUT_TOO_LARGE');
      for await (const line of readUtf8Lines(handle, input)) {
        let raw: unknown;
        try {
          raw = JSON.parse(line);
        } catch {
          throw new Error('CODEX_ROLLOUT_JSON_INVALID');
        }
        const envelope = envelopeSchema.safeParse(raw);
        if (!envelope.success) throw new Error('CODEX_ROLLOUT_SCHEMA_INVALID');
        if (envelope.data.type === 'session_meta') {
          const id = envelope.data.payload.id;
          if (typeof id === 'string') {
            if (sessionId !== null && sessionId !== id) {
              throw new Error('CODEX_ROLLOUT_IDENTITY_MISMATCH');
            }
            sessionId = id;
          }
          continue;
        }
        if (envelope.data.type === 'turn_context') {
          const turnId = envelope.data.payload.turn_id;
          if (typeof turnId !== 'string' || turnId.length === 0) {
            throw new Error('CODEX_ROLLOUT_TURN_ID_MISSING');
          }
          current = turns.get(turnId) ?? {
            turnId,
            occurredAtMs: envelope.data.timestamp === undefined ? null : Date.parse(envelope.data.timestamp),
            userText: null,
            assistantText: null,
            reasons: [],
          };
          turns.set(turnId, current);
          continue;
        }
        if (envelope.data.type !== 'response_item') continue;
        const payload = envelope.data.payload;
        if (payload.type !== 'message' || (payload.role !== 'user' && payload.role !== 'assistant')) continue;
        const message = messageSchema.safeParse(envelope.data.payload);
        if (!message.success) throw new Error('CODEX_ROLLOUT_SCHEMA_INVALID');
        if (current === null) {
          const bootstrapEnvironment =
            message.data.role === 'user' &&
            message.data.content.length === 1 &&
            message.data.content[0]?.type === 'input_text' &&
            message.data.content[0].text?.startsWith('<environment_context>\n') &&
            message.data.content[0].text.trimEnd().endsWith('</environment_context>');
          if (bootstrapEnvironment) continue;
          throw new Error('CODEX_ROLLOUT_TURN_ID_MISSING');
        }
        const expectedType = message.data.role === 'user' ? 'input_text' : 'output_text';
        if (message.data.content.some((part) => part.type === expectedType && part.text === undefined)) {
          throw new Error('CODEX_ROLLOUT_SCHEMA_INVALID');
        }
        const text = message.data.content
          .filter((part) => part.type === expectedType && part.text !== undefined)
          .map((part) => part.text!)
          .join('');
        if (message.data.content.some((part) => part.type !== expectedType)) {
          current.reasons.push('NON_TEXT_MESSAGE_CONTENT_OMITTED');
        }
        if (message.data.role === 'user') {
          if (current.userText !== null) current.reasons.push('MULTIPLE_USER_MESSAGES_OMITTED');
          current.userText = text || null;
        } else {
          if (current.assistantText !== null) {
            current.reasons.push('MULTIPLE_ASSISTANT_MESSAGES_OMITTED');
          }
          current.assistantText = text || null;
        }
      }
      const after = await handle.statBigInt();
      if (!sameFile(before, after)) throw new Error('CODEX_ROLLOUT_CHANGED_DURING_READ');
    } finally {
      await handle.close();
    }
    if (sessionId !== input.nativeSessionId) throw new Error('CODEX_ROLLOUT_IDENTITY_MISMATCH');
    const frozen: CodexHistoryTurn[] = [...turns.values()].map((turn) => ({
      turnId: turn.turnId,
      occurredAtMs: Number.isNaN(turn.occurredAtMs) ? null : turn.occurredAtMs,
      userText: turn.userText,
      assistantText: turn.assistantText,
      missingReason: turn.reasons.length === 0 ? null : [...new Set(turn.reasons)].join(';'),
    }));
    return { nativeSessionId: input.nativeSessionId, source: 'ROLLOUT_JSONL', turns: frozen };
  }
}
