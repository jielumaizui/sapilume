import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeCodeTranscriptTurnUnavailable, resolveClaudeCodeStopTurn, resolveClaudeCodeUserPromptTurn } from './claude-code-transcript-turn.js';

const directories: string[] = [];

function fixtureTranscript(lines: unknown[]): { readonly claudeDir: string; readonly path: string } {
  const claudeDir = mkdtempSync(join(tmpdir(), 'sapilume-claude-transcript-'));
  directories.push(claudeDir);
  const projectDir = join(claudeDir, 'projects', 'project');
  mkdirSync(projectDir, { recursive: true });
  const path = join(projectDir, 'session.jsonl');
  writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  return { claudeDir, path };
}

afterEach(() => {
  if (process.platform === 'win32') {
    const failures: unknown[] = [];
    for (const directory of directories.splice(0).reverse()) {
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Claude transcript fixture cleanup failed');
    return;
  }
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('resolveClaudeCodeUserPromptTurn', () => {
  it('uses the final official native user entry rather than manufacturing a turn identity', () => {
    const fixture = fixtureTranscript([
      { type: 'user', sessionId: 'session-1', uuid: 'turn-older', message: { content: 'same prompt' } },
      { type: 'assistant', sessionId: 'session-1', uuid: 'assistant-1', message: { content: 'answer' } },
      { type: 'user', sessionId: 'session-1', uuid: 'turn-without-visible-content', message: { content: {} } },
      {
        type: 'user',
        sessionId: 'session-1',
        uuid: 'turn-current',
        message: { content: [null, [], { type: 'text', text: 'same prompt' }] },
      },
    ]);

    expect(
      resolveClaudeCodeUserPromptTurn({
        claudeDir: fixture.claudeDir,
        transcriptPath: fixture.path,
        nativeSessionId: 'session-1',
        prompt: 'same prompt',
      }),
    ).toBe('turn-current');
  });

  it('fails closed when transcript content, session, or path cannot prove the current turn', () => {
    const fixture = fixtureTranscript([{ type: 'user', sessionId: 'session-1', uuid: 'turn-1', message: { content: [{ type: 'image', source: {} }] } }]);
    const call = {
      claudeDir: fixture.claudeDir,
      transcriptPath: fixture.path,
      nativeSessionId: 'session-1',
      prompt: 'the prompt',
    };
    expect(() => resolveClaudeCodeUserPromptTurn(call)).toThrow(ClaudeCodeTranscriptTurnUnavailable);
    expect(() => resolveClaudeCodeUserPromptTurn({ ...call, nativeSessionId: 'other-session' })).toThrow(ClaudeCodeTranscriptTurnUnavailable);
    expect(() => resolveClaudeCodeUserPromptTurn({ ...call, transcriptPath: join(fixture.claudeDir, 'outside.jsonl') })).toThrow(
      ClaudeCodeTranscriptTurnUnavailable,
    );
    expect(() => resolveClaudeCodeUserPromptTurn({ ...call, transcriptPath: 'relative.jsonl' })).toThrow(ClaudeCodeTranscriptTurnUnavailable);
    expect(() => resolveClaudeCodeUserPromptTurn({ ...call, transcriptPath: join(fixture.claudeDir, 'projects') })).toThrow(
      ClaudeCodeTranscriptTurnUnavailable,
    );
    expect(() => resolveClaudeCodeUserPromptTurn({ ...call, transcriptPath: fixture.path.replace(/\.jsonl$/u, '.txt') })).toThrow(
      ClaudeCodeTranscriptTurnUnavailable,
    );
  });

  it('does not follow a symlinked transcript path', () => {
    const fixture = fixtureTranscript([]);
    const actual = join(fixture.claudeDir, 'actual.jsonl');
    writeFileSync(actual, JSON.stringify({ type: 'user', sessionId: 'session-1', uuid: 'turn-1', message: { content: 'prompt' } }));
    const linked = join(fixture.claudeDir, 'projects', 'project', 'linked.jsonl');
    symlinkSync(actual, linked);

    expect(() =>
      resolveClaudeCodeUserPromptTurn({
        claudeDir: fixture.claudeDir,
        transcriptPath: linked,
        nativeSessionId: 'session-1',
        prompt: 'prompt',
      }),
    ).toThrow(ClaudeCodeTranscriptTurnUnavailable);
  });

  it('does not accept a symlinked Claude root or projects root', () => {
    const fixture = fixtureTranscript([{ type: 'user', sessionId: 'session-1', uuid: 'turn-1', message: { content: 'prompt' } }]);
    const container = mkdtempSync(join(tmpdir(), 'sapilume-claude-transcript-root-'));
    directories.push(container);
    const linkedClaude = join(container, 'claude-link');
    symlinkSync(fixture.claudeDir, linkedClaude);

    expect(() =>
      resolveClaudeCodeUserPromptTurn({
        claudeDir: linkedClaude,
        transcriptPath: fixture.path,
        nativeSessionId: 'session-1',
        prompt: 'prompt',
      }),
    ).toThrow(ClaudeCodeTranscriptTurnUnavailable);

    const projects = join(fixture.claudeDir, 'projects');
    const realProjects = join(fixture.claudeDir, 'projects-real');
    mkdirSync(realProjects);
    rmSync(projects, { recursive: true, force: true });
    symlinkSync(realProjects, projects);
    expect(() =>
      resolveClaudeCodeUserPromptTurn({
        claudeDir: fixture.claudeDir,
        transcriptPath: join(projects, 'project', 'session.jsonl'),
        nativeSessionId: 'session-1',
        prompt: 'prompt',
      }),
    ).toThrow(ClaudeCodeTranscriptTurnUnavailable);
  });

  it('fails closed rather than skipping malformed or identity-less native user entries', () => {
    const malformed = fixtureTranscript([]);
    writeFileSync(malformed.path, '{not-json}\n');
    expect(() =>
      resolveClaudeCodeUserPromptTurn({
        claudeDir: malformed.claudeDir,
        transcriptPath: malformed.path,
        nativeSessionId: 'session-1',
        prompt: 'prompt',
      }),
    ).toThrow(ClaudeCodeTranscriptTurnUnavailable);

    const identityLess = fixtureTranscript([{ type: 'user', sessionId: 'session-1', message: { content: 'prompt' } }]);
    expect(() =>
      resolveClaudeCodeUserPromptTurn({
        claudeDir: identityLess.claudeDir,
        transcriptPath: identityLess.path,
        nativeSessionId: 'session-1',
        prompt: 'prompt',
      }),
    ).toThrow(ClaudeCodeTranscriptTurnUnavailable);

    for (const lines of [[null], [{ type: 'user', sessionId: 'session-1', uuid: 'turn-1', parentUuid: 0, message: { content: 'prompt' } }]]) {
      const fixture = fixtureTranscript(lines);
      expect(() =>
        resolveClaudeCodeUserPromptTurn({
          claudeDir: fixture.claudeDir,
          transcriptPath: fixture.path,
          nativeSessionId: 'session-1',
          prompt: 'prompt',
        }),
      ).toThrow(ClaudeCodeTranscriptTurnUnavailable);
    }
  });
});

describe('resolveClaudeCodeStopTurn', () => {
  it('walks through native tool-result ancestry to the exact user turn', () => {
    const fixture = fixtureTranscript([
      { type: 'user', sessionId: 'session-1', uuid: 'turn-1', parentUuid: null, message: { content: 'prompt' } },
      {
        type: 'assistant',
        sessionId: 'session-1',
        uuid: 'assistant-tool',
        parentUuid: 'turn-1',
        message: { content: [{ type: 'tool_use', id: 'tool-1' }] },
      },
      {
        type: 'user',
        sessionId: 'session-1',
        uuid: 'tool-result',
        parentUuid: 'assistant-tool',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'private result' }] },
      },
      {
        type: 'assistant',
        sessionId: 'session-1',
        uuid: 'assistant-final',
        parentUuid: 'tool-result',
        message: { content: [{ type: 'text', text: 'final answer' }] },
      },
    ]);

    expect(resolveClaudeCodeStopTurn({ claudeDir: fixture.claudeDir, transcriptPath: fixture.path, nativeSessionId: 'session-1' })).toEqual({
      nativeTurnId: 'turn-1',
      assistantText: 'final answer',
    });
  });

  it('rejects missing, cyclic, and cross-session ancestry', () => {
    for (const lines of [
      [{ type: 'assistant', sessionId: 'session-1', uuid: 'assistant-1', parentUuid: 'missing', message: { content: 'answer' } }],
      [
        { type: 'assistant', sessionId: 'session-1', uuid: 'assistant-1', parentUuid: 'assistant-2', message: { content: 'answer' } },
        { type: 'assistant', sessionId: 'session-1', uuid: 'assistant-2', parentUuid: 'assistant-1', message: { content: [] } },
      ],
      [
        { type: 'user', sessionId: 'session-2', uuid: 'turn-1', parentUuid: null, message: { content: 'prompt' } },
        { type: 'assistant', sessionId: 'session-1', uuid: 'assistant-1', parentUuid: 'turn-1', message: { content: 'answer' } },
      ],
    ]) {
      const fixture = fixtureTranscript(lines);
      expect(() => resolveClaudeCodeStopTurn({ claudeDir: fixture.claudeDir, transcriptPath: fixture.path, nativeSessionId: 'session-1' })).toThrow(
        ClaudeCodeTranscriptTurnUnavailable,
      );
    }
  });
});
