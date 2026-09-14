import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ConnectorPathRejected, assertNonSymlinkDirectory, readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';

const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;

export class ClaudeCodeTranscriptTurnUnavailable extends Error {
  readonly code = 'CLAUDE_TRANSCRIPT_TURN_UNAVAILABLE';

  constructor(detail: string) {
    super(`Claude Code transcript turn is unavailable: ${detail}`);
  }
}

function assertPathBelowTranscriptRoot(claudeDir: string, transcriptPath: string): string {
  if (!isAbsolute(transcriptPath)) throw new ClaudeCodeTranscriptTurnUnavailable('transcript path is not absolute');
  try {
    assertNonSymlinkDirectory(claudeDir);
  } catch {
    throw new ClaudeCodeTranscriptTurnUnavailable('Claude Code root is not a real directory');
  }
  const transcriptRoot = resolve(claudeDir, 'projects');
  const resolved = resolve(transcriptPath);
  const segment = relative(transcriptRoot, resolved);
  if (segment.length === 0 || segment.startsWith(`..${sep}`) || segment === '..' || isAbsolute(segment) || !resolved.endsWith('.jsonl')) {
    throw new ClaudeCodeTranscriptTurnUnavailable('transcript path is outside the documented transcript root');
  }
  try {
    assertNonSymlinkDirectory(transcriptRoot);
  } catch {
    throw new ClaudeCodeTranscriptTurnUnavailable('documented transcript root is not a real directory');
  }
  let current = transcriptRoot;
  const parts = segment.split(sep);
  for (const part of parts.slice(0, -1)) {
    current = join(current, part);
    try {
      assertNonSymlinkDirectory(current);
    } catch {
      throw new ClaudeCodeTranscriptTurnUnavailable('transcript path traverses a non-directory or symlink');
    }
  }
  return resolved;
}

function visibleText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const fragments: string[] = [];
  for (const block of content) {
    if (typeof block !== 'object' || block === null || Array.isArray(block)) continue;
    const record = block as Record<string, unknown>;
    if (record['type'] === 'text' && typeof record['text'] === 'string') fragments.push(record['text']);
  }
  return fragments.length > 0 ? fragments.join('\n') : null;
}

interface NativeTranscriptEntry {
  readonly type: 'user' | 'assistant';
  readonly sessionId: string;
  readonly uuid: string;
  readonly parentUuid: string | null;
  readonly text: string | null;
}

interface NativeTranscriptIdentityEntry extends Omit<NativeTranscriptEntry, 'text'> {
  readonly hasVisibleText: boolean;
}

function jsonPropertyValueRange(json: string, key: string): { readonly start: number; readonly end: number } | null {
  let depth = 0;
  for (let index = 0; index < json.length; index += 1) {
    const character = json[index]!;
    if (character === '"') {
      const start = index;
      index += 1;
      while (index < json.length) {
        if (json[index] === '\\') index += 2;
        else if (json[index] === '"') break;
        else index += 1;
      }
      if (depth !== 1) continue;
      let name: unknown;
      try {
        name = JSON.parse(json.slice(start, index + 1));
      } catch {
        return null;
      }
      let cursor = index + 1;
      while (/\s/u.test(json[cursor] ?? '')) cursor += 1;
      if (name !== key || json[cursor] !== ':') continue;
      cursor += 1;
      while (/\s/u.test(json[cursor] ?? '')) cursor += 1;
      const valueStart = cursor;
      if (json[cursor] === '"') {
        cursor += 1;
        while (cursor < json.length) {
          if (json[cursor] === '\\') cursor += 2;
          else if (json[cursor] === '"') return { start: valueStart, end: cursor + 1 };
          else cursor += 1;
        }
        return null;
      }
      if (json[cursor] === '{' || json[cursor] === '[') {
        const open = json[cursor];
        const close = open === '{' ? '}' : ']';
        let nested = 1;
        cursor += 1;
        while (cursor < json.length) {
          if (json[cursor] === '"') {
            cursor += 1;
            while (cursor < json.length) {
              if (json[cursor] === '\\') cursor += 2;
              else if (json[cursor] === '"') break;
              else cursor += 1;
            }
          } else if (json[cursor] === open) nested += 1;
          else if (json[cursor] === close && --nested === 0) return { start: valueStart, end: cursor + 1 };
          cursor += 1;
        }
        return null;
      }
      while (cursor < json.length && json[cursor] !== ',' && json[cursor] !== '}') cursor += 1;
      return { start: valueStart, end: cursor };
    }
    if (character === '{' || character === '[') depth += 1;
    else if (character === '}' || character === ']') depth -= 1;
  }
  return null;
}

function parseNativeTranscriptIdentity(line: string): NativeTranscriptIdentityEntry | null {
  const message = jsonPropertyValueRange(line, 'message');
  const content = message === null ? null : jsonPropertyValueRange(line.slice(message.start, message.end), 'content');
  const contentJson = content === null || message === null ? null : line.slice(message.start + content.start, message.start + content.end);
  const hasVisibleText = contentJson !== null && (contentJson.startsWith('"') || /"type"\s*:\s*"text"/u.test(contentJson));
  const identityLine = message === null ? line : `${line.slice(0, message.start)}null${line.slice(message.end)}`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(identityLine);
  } catch {
    throw new ClaudeCodeTranscriptTurnUnavailable('transcript contains malformed JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ClaudeCodeTranscriptTurnUnavailable('transcript contains a malformed entry');
  }
  const entry = parsed as Record<string, unknown>;
  if (entry['type'] !== 'user' && entry['type'] !== 'assistant') return null;
  if (typeof entry['sessionId'] !== 'string' || entry['sessionId'].length === 0 || typeof entry['uuid'] !== 'string' || entry['uuid'].length === 0) {
    throw new ClaudeCodeTranscriptTurnUnavailable('native message entry lacks its session or message identity');
  }
  const parentUuid = entry['parentUuid'];
  if (parentUuid !== undefined && parentUuid !== null && (typeof parentUuid !== 'string' || parentUuid.length === 0)) {
    throw new ClaudeCodeTranscriptTurnUnavailable('native message entry has an invalid parent identity');
  }
  return {
    type: entry['type'],
    sessionId: entry['sessionId'],
    uuid: entry['uuid'],
    parentUuid: typeof parentUuid === 'string' ? parentUuid : null,
    hasVisibleText,
  };
}

function readNativeTranscript(claudeDir: string, transcriptPath: string): NativeTranscriptEntry[] {
  const path = assertPathBelowTranscriptRoot(claudeDir, transcriptPath);
  let content: string;
  try {
    content = readUtf8RegularFileNoFollow(path, MAX_TRANSCRIPT_BYTES).content;
  } catch (error) {
    throw new ClaudeCodeTranscriptTurnUnavailable(error instanceof ConnectorPathRejected ? error.code : 'transcript could not be read safely');
  }
  const entries: NativeTranscriptEntry[] = [];
  for (const line of content.split('\n')) {
    if (line.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new ClaudeCodeTranscriptTurnUnavailable('transcript contains malformed JSON');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new ClaudeCodeTranscriptTurnUnavailable('transcript contains a malformed entry');
    }
    const entry = parsed as Record<string, unknown>;
    if (entry['type'] !== 'user' && entry['type'] !== 'assistant') continue;
    if (typeof entry['sessionId'] !== 'string' || entry['sessionId'].length === 0 || typeof entry['uuid'] !== 'string' || entry['uuid'].length === 0) {
      throw new ClaudeCodeTranscriptTurnUnavailable('native message entry lacks its session or message identity');
    }
    const parentUuid = entry['parentUuid'];
    if (parentUuid !== undefined && parentUuid !== null && (typeof parentUuid !== 'string' || parentUuid.length === 0)) {
      throw new ClaudeCodeTranscriptTurnUnavailable('native message entry has an invalid parent identity');
    }
    const message = entry['message'];
    entries.push({
      type: entry['type'],
      sessionId: entry['sessionId'],
      uuid: entry['uuid'],
      parentUuid: typeof parentUuid === 'string' ? parentUuid : null,
      text: typeof message === 'object' && message !== null && !Array.isArray(message) ? visibleText((message as Record<string, unknown>)['content']) : null,
    });
  }
  return entries;
}

function readNativeTranscriptIdentities(claudeDir: string, transcriptPath: string): NativeTranscriptIdentityEntry[] {
  const path = assertPathBelowTranscriptRoot(claudeDir, transcriptPath);
  let content: string;
  try {
    content = readUtf8RegularFileNoFollow(path, MAX_TRANSCRIPT_BYTES).content;
  } catch (error) {
    throw new ClaudeCodeTranscriptTurnUnavailable(error instanceof ConnectorPathRejected ? error.code : 'transcript could not be read safely');
  }
  const entries: NativeTranscriptIdentityEntry[] = [];
  for (const line of content.split('\n')) {
    if (line.trim().length === 0) continue;
    const entry = parseNativeTranscriptIdentity(line);
    if (entry !== null) entries.push(entry);
  }
  return entries;
}

/**
 * Resolves the current UserPromptSubmit to Claude's actual transcript UUID.
 * It reads nothing until the caller has completed content-free preflight.
 */
export function resolveClaudeCodeUserPromptTurn(input: {
  readonly claudeDir: string;
  readonly transcriptPath: string;
  readonly nativeSessionId: string;
  readonly prompt: string;
}): string {
  let latestUser: { readonly uuid: string; readonly text: string | null } | null = null;
  for (const entry of readNativeTranscript(input.claudeDir, input.transcriptPath)) {
    if (entry['type'] !== 'user') continue;
    if (entry['sessionId'] !== input.nativeSessionId) {
      continue;
    }
    latestUser = { uuid: entry['uuid'], text: entry.text };
  }
  if (latestUser === null || latestUser.text !== input.prompt) {
    throw new ClaudeCodeTranscriptTurnUnavailable('the latest native user entry does not match this Hook prompt');
  }
  return latestUser.uuid;
}

/** Resolves a Stop event to the exact user turn by walking Claude's native
 * transcript parent chain. Tool-result user records have no top-level visible
 * text and are skipped; no session-latest Core lookup or manufactured ID is
 * used. */
export function resolveClaudeCodeStopTurn(input: { readonly claudeDir: string; readonly transcriptPath: string; readonly nativeSessionId: string }): {
  readonly nativeTurnId: string;
  readonly assistantText: string;
} {
  const identity = resolveClaudeCodeStopIdentity(input);
  return { nativeTurnId: identity.nativeTurnId, assistantText: resolveClaudeCodeStopAssistantText({ ...input, assistantUuid: identity.assistantUuid }) };
}

/** Resolves only native ancestry metadata; message payload tokens are not decoded. */
export function resolveClaudeCodeStopIdentity(input: { readonly claudeDir: string; readonly transcriptPath: string; readonly nativeSessionId: string }): {
  readonly nativeTurnId: string;
  readonly assistantUuid: string;
} {
  const entries = readNativeTranscriptIdentities(input.claudeDir, input.transcriptPath);
  const byId = new Map(entries.map((entry) => [entry.uuid, entry]));
  let assistant: NativeTranscriptIdentityEntry | undefined;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const candidate = entries[index]!;
    if (candidate.type === 'assistant' && candidate.sessionId === input.nativeSessionId && candidate.hasVisibleText) {
      assistant = candidate;
      break;
    }
  }
  if (assistant === undefined) {
    throw new ClaudeCodeTranscriptTurnUnavailable('the Stop event has no visible native assistant record');
  }
  let parentId = assistant.parentUuid;
  const visited = new Set<string>([assistant.uuid]);
  while (parentId !== null) {
    if (visited.has(parentId)) throw new ClaudeCodeTranscriptTurnUnavailable('native message ancestry contains a cycle');
    visited.add(parentId);
    const parent = byId.get(parentId);
    if (parent === undefined || parent.sessionId !== input.nativeSessionId) {
      throw new ClaudeCodeTranscriptTurnUnavailable('native message ancestry is incomplete or crosses sessions');
    }
    if (parent.type === 'user' && parent.hasVisibleText) {
      return { nativeTurnId: parent.uuid, assistantUuid: assistant.uuid };
    }
    parentId = parent.parentUuid;
  }
  throw new ClaudeCodeTranscriptTurnUnavailable('native assistant ancestry does not identify a user turn');
}

/** Reads only the already-authorized assistant record selected by identity. */
export function resolveClaudeCodeStopAssistantText(input: {
  readonly claudeDir: string;
  readonly transcriptPath: string;
  readonly nativeSessionId: string;
  readonly assistantUuid: string;
}): string {
  const assistant = readNativeTranscript(input.claudeDir, input.transcriptPath).find(
    (entry) => entry.type === 'assistant' && entry.sessionId === input.nativeSessionId && entry.uuid === input.assistantUuid,
  );
  if (assistant?.text === null || assistant?.text === undefined) {
    throw new ClaudeCodeTranscriptTurnUnavailable('the authorized native assistant record has no visible text');
  }
  return assistant.text;
}
