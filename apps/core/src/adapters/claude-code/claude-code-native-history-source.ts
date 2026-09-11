import { lstatSync } from 'node:fs';
import { opendir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  assertNonSymlinkDirectory,
  ConnectorPathRejected,
  type RegularFileSnapshot,
  readUtf8RegularFileNoFollow,
} from '@sapilume/agent-connector-bridge/safe-files';
import type {
  ClaudeCodeHistorySession,
  ClaudeCodeHistorySource,
  ClaudeCodeTranscriptSnapshot,
  ClaudeCodeTranscriptTurn,
} from './claude-code-conversation-history-reader.js';

const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
const MAX_DISCOVERY_ENTRIES = 20_000;
const MAX_PENDING_DIRECTORIES = 2_048;
const MAX_DISCOVERY_BYTES = 256 * 1024 * 1024;

interface FileIdentity extends RegularFileSnapshot {
  readonly path: string;
}

function assertLive(input: { readonly signal: AbortSignal; readonly deadlineAtMs: number }): void {
  if (input.signal.aborted) throw new Error('CLAUDE_CODE_HISTORY_CANCELLED');
  if (Date.now() >= input.deadlineAtMs) throw new Error('CLAUDE_CODE_HISTORY_DEADLINE');
}

function fileIdentity(path: string): FileIdentity {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('CLAUDE_CODE_TRANSCRIPT_NOT_REGULAR_FILE');
  if (stat.size > BigInt(MAX_TRANSCRIPT_BYTES)) throw new Error('CLAUDE_CODE_TRANSCRIPT_TOO_LARGE');
  return { path, dev: stat.dev, ino: stat.ino, size: Number(stat.size), mtimeMs: Number(stat.mtimeMs) };
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function visibleText(value: unknown): { readonly text: string | null; readonly missingReason: string | null } {
  if (typeof value === 'string') return { text: value, missingReason: null };
  if (!Array.isArray(value)) return { text: null, missingReason: 'CLAUDE_TRANSCRIPT_VISIBLE_TEXT_UNAVAILABLE' };
  const fragments: string[] = [];
  let omittedNonText = false;
  for (const block of value) {
    if (typeof block !== 'object' || block === null || Array.isArray(block)) {
      omittedNonText = true;
      continue;
    }
    const record = block as Record<string, unknown>;
    if (record['type'] === 'text' && typeof record['text'] === 'string') fragments.push(record['text']);
    else omittedNonText = true;
  }
  if (fragments.length === 0) {
    return { text: null, missingReason: 'CLAUDE_TRANSCRIPT_VISIBLE_TEXT_UNAVAILABLE' };
  }
  return {
    text: fragments.join('\n'),
    missingReason: omittedNonText ? 'CLAUDE_TRANSCRIPT_NON_TEXT_BLOCK_OMITTED' : null,
  };
}

function turnFromLine(line: string): { readonly sessionId: string; readonly turn: ClaudeCodeTranscriptTurn } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error('CLAUDE_CODE_TRANSCRIPT_MALFORMED_JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('CLAUDE_CODE_TRANSCRIPT_MALFORMED_ENTRY');
  }
  const entry = parsed as Record<string, unknown>;
  if (entry['type'] !== 'user' && entry['type'] !== 'assistant') return null;
  const sessionId = entry['sessionId'];
  const turnId = entry['uuid'];
  if (typeof sessionId !== 'string' || sessionId.length === 0 || typeof turnId !== 'string' || turnId.length === 0) {
    throw new Error('CLAUDE_CODE_TRANSCRIPT_ENTRY_ID_INVALID');
  }
  const message = entry['message'];
  const content =
    typeof message === 'object' && message !== null && !Array.isArray(message)
      ? visibleText((message as Record<string, unknown>)['content'])
      : { text: null, missingReason: 'CLAUDE_TRANSCRIPT_VISIBLE_TEXT_UNAVAILABLE' };
  return {
    sessionId,
    turn: {
      turnId,
      role: entry['type'] === 'user' ? 'USER' : 'ASSISTANT',
      text: content.text,
      occurredAtMs: parseTimestamp(entry['timestamp']),
      missingReason: content.missingReason,
    },
  };
}

function readSnapshot(
  path: string,
  input: { readonly signal: AbortSignal; readonly deadlineAtMs: number },
  expectedIdentity: FileIdentity,
): ClaudeCodeTranscriptSnapshot {
  assertLive(input);
  let snapshot: { readonly content: string; readonly identity: RegularFileSnapshot };
  try {
    snapshot = readUtf8RegularFileNoFollow(path, MAX_TRANSCRIPT_BYTES);
  } catch (error) {
    throw new Error(error instanceof ConnectorPathRejected ? error.code : 'CLAUDE_CODE_TRANSCRIPT_READ_FAILED');
  }
  if (
    snapshot.identity.dev !== expectedIdentity.dev ||
    snapshot.identity.ino !== expectedIdentity.ino ||
    snapshot.identity.size !== expectedIdentity.size ||
    snapshot.identity.mtimeMs !== expectedIdentity.mtimeMs
  ) {
    throw new Error('CLAUDE_CODE_TRANSCRIPT_CHANGED');
  }
  const { content: body } = snapshot;
  const sessions = new Map<string, ClaudeCodeTranscriptTurn[]>();
  const windowsTurnIds = process.platform === 'win32' ? new Map<string, Set<string>>() : undefined;
  for (const line of body.split('\n')) {
    assertLive(input);
    if (line.trim().length === 0) continue;
    const parsed = turnFromLine(line);
    if (parsed === null) continue;
    const turns = sessions.get(parsed.sessionId) ?? [];
    let duplicate: boolean;
    if (windowsTurnIds !== undefined) {
      const ids = windowsTurnIds.get(parsed.sessionId) ?? new Set<string>();
      duplicate = ids.has(parsed.turn.turnId);
      ids.add(parsed.turn.turnId);
      windowsTurnIds.set(parsed.sessionId, ids);
    } else {
      duplicate = turns.some(({ turnId }) => turnId === parsed.turn.turnId);
    }
    if (duplicate) {
      throw new Error('CLAUDE_CODE_TRANSCRIPT_DUPLICATE_ENTRY_ID');
    }
    turns.push(parsed.turn);
    sessions.set(parsed.sessionId, turns);
  }
  if (sessions.size !== 1) throw new Error('CLAUDE_CODE_TRANSCRIPT_SESSION_AMBIGUOUS');
  const [nativeSessionId, turns] = sessions.entries().next().value as [string, ClaudeCodeTranscriptTurn[]];
  return { nativeSessionId, source: 'TRANSCRIPT_JSONL', turns };
}

async function transcriptFiles(root: string, input: { readonly signal: AbortSignal; readonly deadlineAtMs: number }): Promise<readonly string[]> {
  assertNonSymlinkDirectory(root);
  const files: string[] = [];
  const directories = [root];
  let visitedEntries = 0;
  while (directories.length > 0) {
    assertLive(input);
    const directory = directories.pop()!;
    assertNonSymlinkDirectory(directory);
    let entries: Awaited<ReturnType<typeof opendir>>;
    try {
      entries = await opendir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    try {
      for (;;) {
        assertLive(input);
        const entry = await entries.read();
        if (entry === null) break;
        visitedEntries += 1;
        if (visitedEntries > MAX_DISCOVERY_ENTRIES) throw new Error('CLAUDE_CODE_HISTORY_DISCOVERY_ENTRY_LIMIT');
        if (entry.isSymbolicLink()) continue;
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
          directories.push(path);
          if (directories.length > MAX_PENDING_DIRECTORIES) throw new Error('CLAUDE_CODE_HISTORY_DISCOVERY_STACK_LIMIT');
        } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          files.push(path);
        }
      }
    } finally {
      await entries.close();
    }
  }
  return files;
}

/**
 * Reads only Claude Code's documented transcript JSONL owner. No private
 * database, UI scrape, summary, or alternate Agent source participates.
 */
export class ClaudeCodeNativeHistorySource implements ClaudeCodeHistorySource {
  private readonly sessions = new Map<string, FileIdentity>();

  constructor(private readonly transcriptRoot: string = join(process.env['CLAUDE_CONFIG_DIR'] ?? join(homedir(), '.claude'), 'projects')) {}

  async listSessions(input: { signal: AbortSignal; deadlineAtMs: number }): Promise<readonly ClaudeCodeHistorySession[]> {
    const discovered = new Map<string, FileIdentity>();
    let bytes = 0;
    for (const path of await transcriptFiles(this.transcriptRoot, input)) {
      assertLive(input);
      const identity = fileIdentity(path);
      bytes += identity.size;
      if (bytes > MAX_DISCOVERY_BYTES) throw new Error('CLAUDE_CODE_HISTORY_DISCOVERY_BYTE_LIMIT');
      const snapshot = readSnapshot(path, input, identity);
      const prior = discovered.get(snapshot.nativeSessionId);
      if (prior !== undefined && prior.path !== path) throw new Error('CLAUDE_CODE_HISTORY_DUPLICATE_SESSION');
      discovered.set(snapshot.nativeSessionId, identity);
    }
    this.sessions.clear();
    for (const [sessionId, record] of discovered) this.sessions.set(sessionId, record);
    return [...discovered.entries()]
      .map(([nativeSessionId, record]) => ({ nativeSessionId, updatedAtMs: record.mtimeMs }))
      .sort((left, right) => left.nativeSessionId.localeCompare(right.nativeSessionId));
  }

  async read(input: { nativeSessionId: string; signal: AbortSignal; deadlineAtMs: number }): Promise<ClaudeCodeTranscriptSnapshot> {
    const record = this.sessions.get(input.nativeSessionId);
    if (record === undefined) throw new Error('CLAUDE_CODE_HISTORY_SESSION_UNKNOWN');
    const snapshot = readSnapshot(record.path, input, record);
    if (snapshot.nativeSessionId !== input.nativeSessionId) {
      throw new Error('CLAUDE_CODE_HISTORY_SESSION_RELOCATED');
    }
    return snapshot;
  }
}
