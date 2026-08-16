import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  ConnectorPathRejected,
  assertNonSymlinkDirectory,
  readUtf8RegularFileNoFollow,
} from '@sapilume/agent-connector-bridge/safe-files';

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
  const path = assertPathBelowTranscriptRoot(input.claudeDir, input.transcriptPath);
  let content: string;
  try {
    content = readUtf8RegularFileNoFollow(path, MAX_TRANSCRIPT_BYTES).content;
  } catch (error) {
    throw new ClaudeCodeTranscriptTurnUnavailable(
      error instanceof ConnectorPathRejected ? error.code : 'transcript could not be read safely',
    );
  }
  let latestUser: { readonly uuid: string; readonly text: string | null } | null = null;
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
    if (entry['type'] !== 'user') continue;
    if (typeof entry['sessionId'] !== 'string' || entry['sessionId'].length === 0 || typeof entry['uuid'] !== 'string' || entry['uuid'].length === 0) {
      throw new ClaudeCodeTranscriptTurnUnavailable('native user entry lacks its session or turn identity');
    }
    if (entry['sessionId'] !== input.nativeSessionId) {
      continue;
    }
    const message = entry['message'];
    const text = typeof message === 'object' && message !== null && !Array.isArray(message)
      ? visibleText((message as Record<string, unknown>)['content'])
      : null;
    latestUser = { uuid: entry['uuid'], text };
  }
  if (latestUser === null || latestUser.text !== input.prompt) {
    throw new ClaudeCodeTranscriptTurnUnavailable('the latest native user entry does not match this Hook prompt');
  }
  return latestUser.uuid;
}
