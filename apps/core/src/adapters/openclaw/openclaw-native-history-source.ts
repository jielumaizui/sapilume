import { lstatSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import {
  assertOpenClawHistoryLive,
  type OpenClawHistorySession,
  type OpenClawHistorySnapshot,
  type OpenClawHistorySource,
  openClawTurnsFromJsonl,
} from './openclaw-conversation-history-reader.js';
import { defaultOpenClawSessionsDir } from './openclaw-paths.js';
import { openClawPublicConfigPlatform } from './openclaw-platform-composition.js';

const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_SESSIONS = 20_000;
function safeChild(root: string, candidate: string): boolean {
  const value = relative(resolve(root), resolve(candidate));
  return value !== '' && !value.startsWith('..') && !isAbsolute(value);
}
function regularDirectory(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('OPENCLAW_HISTORY_PATH_UNSAFE');
}

interface SessionEntry {
  readonly nativeSessionId: string;
  readonly transcriptSessionId: string;
  readonly sessionFile: string;
  readonly updatedAtMs: number | null;
}

/** Reads only OpenClaw's public sessions.json and public JSONL transcript, never a private chat database. */
export class OpenClawNativeHistorySource implements OpenClawHistorySource {
  constructor(private readonly options: { readonly sessionsDir?: string } = {}) {}
  private sessionsDir(): string {
    return this.options.sessionsDir ?? defaultOpenClawSessionsDir();
  }
  private index(): readonly SessionEntry[] {
    const root = this.sessionsDir();
    regularDirectory(root);
    const raw = readUtf8RegularFileNoFollow(`${root}/sessions.json`, MAX_FILE_BYTES).content;
    let value: unknown;
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      throw new Error('OPENCLAW_SESSIONS_INDEX_INVALID');
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('OPENCLAW_SESSIONS_INDEX_INVALID');
    const entries: SessionEntry[] = [];
    for (const [nativeSessionId, item] of Object.entries(value as Record<string, unknown>)) {
      if (
        entries.length >= MAX_SESSIONS ||
        nativeSessionId.length === 0 ||
        nativeSessionId.startsWith('-') ||
        nativeSessionId.length > 4_096 ||
        typeof item !== 'object' ||
        item === null ||
        Array.isArray(item)
      )
        throw new Error('OPENCLAW_SESSIONS_INDEX_INVALID');
      const record = item as Record<string, unknown>;
      const transcriptSessionId = record['sessionId'];
      const sessionFile = record['sessionFile'];
      const updatedAt = record['updatedAt'];
      const resolvedSessionFile = typeof sessionFile === 'string' ? resolve(root, sessionFile) : null;
      if (
        typeof transcriptSessionId !== 'string' ||
        transcriptSessionId.length === 0 ||
        resolvedSessionFile === null ||
        !safeChild(root, resolvedSessionFile) ||
        (updatedAt !== undefined && (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt < 0))
      )
        throw new Error('OPENCLAW_SESSIONS_INDEX_INVALID');
      entries.push({
        nativeSessionId,
        transcriptSessionId,
        sessionFile: resolvedSessionFile,
        updatedAtMs: typeof updatedAt === 'number' ? Math.round(updatedAt) : null,
      });
    }
    return entries;
  }
  async listSessions(input: { signal: AbortSignal; deadlineAtMs: number }): Promise<readonly OpenClawHistorySession[]> {
    assertOpenClawHistoryLive(input);
    try {
      const sessions = this.index()
        .map((entry) => ({
          nativeSessionId: entry.nativeSessionId,
          transcriptSessionId: entry.transcriptSessionId,
          updatedAtMs: entry.updatedAtMs,
        }))
        .sort((left, right) => (right.updatedAtMs ?? 0) - (left.updatedAtMs ?? 0) || left.nativeSessionId.localeCompare(right.nativeSessionId, 'en'));
      if (openClawPublicConfigPlatform()) assertOpenClawHistoryLive(input);
      return sessions;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }
  async read(input: { nativeSessionId: string; signal: AbortSignal; deadlineAtMs: number }): Promise<OpenClawHistorySnapshot> {
    assertOpenClawHistoryLive(input);
    const entry = this.index().find((candidate) => candidate.nativeSessionId === input.nativeSessionId);
    if (entry === undefined) throw new Error('OPENCLAW_HISTORY_SESSION_INVALID');
    assertOpenClawHistoryLive(input);
    const raw = readUtf8RegularFileNoFollow(entry.sessionFile, MAX_FILE_BYTES).content;
    assertOpenClawHistoryLive(input);
    return {
      nativeSessionId: entry.nativeSessionId,
      source: 'PUBLIC_SESSION_JSONL',
      turns: openClawTurnsFromJsonl(entry.transcriptSessionId, raw, input),
    };
  }
}
