import { lstatSync } from 'node:fs';
import { opendir } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { defaultClineSessionDir } from '@sapilume/agent-connector-bridge/cline-profile-paths';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import {
  type ClineHistorySession,
  type ClineHistorySnapshot,
  type ClineHistorySource,
  ClineSessionManifestSchema,
  clineTurnsFromMessages,
} from './cline-conversation-history-reader.js';

const MAX_DISCOVERY_ENTRIES = 20_000;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_SESSION_ID_BYTES = 1_024;
function assertLive(input: { readonly signal: AbortSignal; readonly deadlineAtMs: number }): void {
  if (input.signal.aborted) throw new Error('CLINE_HISTORY_CANCELLED');
  if (Date.now() >= input.deadlineAtMs) throw new Error('CLINE_HISTORY_DEADLINE');
}
function assertSessionId(value: string): void {
  if (
    value.length === 0 ||
    value.startsWith('-') ||
    Buffer.byteLength(value, 'utf8') > MAX_SESSION_ID_BYTES ||
    value === '.' ||
    value === '..' ||
    /[\\/:\0]/u.test(value) ||
    (process.platform === 'win32' && /[. ]$/u.test(value))
  )
    throw new Error('CLINE_HISTORY_SESSION_INVALID');
}
function parseJson(content: string, failure: string): unknown {
  try {
    return JSON.parse(content) as unknown;
  } catch {
    throw new Error(failure);
  }
}
function safeChild(root: string, candidate: string): boolean {
  const relativePath = relative(resolve(root), resolve(candidate));
  return relativePath !== '' && !relativePath.startsWith('..') && !isAbsolute(relativePath);
}
function regularDirectory(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('CLINE_HISTORY_PATH_UNSAFE');
}

/** Reads only Cline's public session manifest and exact messages_path; its SQLite cache is deliberately never opened. */
export class ClineNativeHistorySource implements ClineHistorySource {
  constructor(private readonly options: { readonly sessionsDir?: string; readonly environment?: NodeJS.ProcessEnv } = {}) {}
  private sessionsDir(): string {
    return this.options.sessionsDir ?? defaultClineSessionDir(this.options.environment);
  }
  async listSessions(input: { signal: AbortSignal; deadlineAtMs: number }): Promise<readonly ClineHistorySession[]> {
    assertLive(input);
    const root = this.sessionsDir();
    try {
      regularDirectory(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const sessions: ClineHistorySession[] = [];
    const ids = new Set<string>();
    let visitedEntries = 0;
    const entries = await opendir(root);
    try {
      for (;;) {
        assertLive(input);
        const entry = await entries.read();
        if (entry === null) break;
        visitedEntries += 1;
        if (visitedEntries > MAX_DISCOVERY_ENTRIES) throw new Error('CLINE_HISTORY_DISCOVERY_ENTRY_LIMIT');
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        assertSessionId(entry.name);
        if (ids.has(entry.name)) throw new Error('CLINE_HISTORY_SESSION_DUPLICATE');
        ids.add(entry.name);
        const manifest = this.manifest(entry.name);
        if (manifest.session_id !== entry.name) throw new Error('CLINE_SESSION_MANIFEST_INVALID');
        const updatedAt = manifest.ended_at ?? manifest.started_at;
        sessions.push({
          nativeSessionId: entry.name,
          updatedAtMs: updatedAt === undefined ? 0 : Date.parse(updatedAt),
        });
      }
    } finally {
      await entries.close();
    }
    return sessions.sort(
      (left, right) => (right.updatedAtMs ?? 0) - (left.updatedAtMs ?? 0) || left.nativeSessionId.localeCompare(right.nativeSessionId, 'en'),
    );
  }
  async read(input: { nativeSessionId: string; signal: AbortSignal; deadlineAtMs: number }): Promise<ClineHistorySnapshot> {
    assertLive(input);
    assertSessionId(input.nativeSessionId);
    const manifest = this.manifest(input.nativeSessionId);
    if (manifest.session_id !== input.nativeSessionId) throw new Error('CLINE_SESSION_MANIFEST_INVALID');
    const root = join(this.sessionsDir(), input.nativeSessionId);
    if (!safeChild(root, manifest.messages_path)) throw new Error('CLINE_SESSION_MESSAGES_PATH_INVALID');
    assertLive(input);
    const raw = readUtf8RegularFileNoFollow(manifest.messages_path, MAX_FILE_BYTES).content;
    assertLive(input);
    return {
      nativeSessionId: input.nativeSessionId,
      source: 'SESSION_MESSAGES',
      turns: clineTurnsFromMessages(input.nativeSessionId, parseJson(raw, 'CLINE_MESSAGES_INVALID')),
    };
  }
  private manifest(nativeSessionId: string) {
    const root = this.sessionsDir();
    const directory = join(root, nativeSessionId);
    regularDirectory(root);
    regularDirectory(directory);
    const raw = readUtf8RegularFileNoFollow(join(directory, `${nativeSessionId}.json`), MAX_FILE_BYTES).content;
    const parsed = ClineSessionManifestSchema.safeParse(parseJson(raw, 'CLINE_SESSION_MANIFEST_INVALID'));
    if (!parsed.success || !safeChild(directory, parsed.data.messages_path)) throw new Error('CLINE_SESSION_MANIFEST_INVALID');
    return parsed.data;
  }
}
