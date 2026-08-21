import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { appendAgentConnectorGapMarker } from './gap-diagnostics.js';

const directories: string[] = [];

function directory(): string {
  const value = mkdtempSync(join(tmpdir(), 'sapilume-gap-diagnostics-'));
  directories.push(value);
  return value;
}

afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('appendAgentConnectorGapMarker', () => {
  it('keeps the diagnostics file bounded across repeated durable rotation', { timeout: 15_000 }, () => {
    const dataDir = directory();
    for (let index = 0; index < 5_000; index += 1) {
      expect(
        appendAgentConnectorGapMarker(dataDir, {
          agentType: 'codex',
          source: 'test-bridge',
          eventKind: 'USER_PROMPT_SUBMITTED',
          errorCode: 'CORE_UNREACHABLE',
        }),
      ).toBe(true);
    }
    const content = readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8');
    expect(content.length).toBeLessThanOrEqual(256 * 1024 + 512);
    for (const line of content.trim().split('\n')) expect(() => JSON.parse(line)).not.toThrow();
  });

  it('ignores the retired directory-lock artifact and keeps one canonical stream', () => {
    const dataDir = directory();
    mkdirSync(join(dataDir, 'platform-diagnostics.jsonl.lock'));

    expect(
      appendAgentConnectorGapMarker(dataDir, {
        agentType: 'codex',
        source: 'test-bridge',
        eventKind: 'USER_PROMPT_SUBMITTED',
        errorCode: 'CORE_UNREACHABLE',
      }),
    ).toBe(true);
    expect(readdirSync(dataDir).filter((name) => name.startsWith('platform-diagnostics.jsonl.pending-'))).toHaveLength(0);
    expect(JSON.parse(readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8'))).toMatchObject({
      markerId: expect.any(String),
      errorCode: 'CORE_UNREACHABLE',
    });
  });

  it('does not route a marker through an unexpected retired lock artifact', () => {
    const dataDir = directory();
    writeFileSync(join(dataDir, 'platform-diagnostics.jsonl.lock'), 'not-a-lock-directory');

    expect(
      appendAgentConnectorGapMarker(dataDir, {
        agentType: 'codex',
        source: 'test-bridge',
        eventKind: 'USER_PROMPT_SUBMITTED',
        errorCode: 'CORE_UNREACHABLE',
      }),
    ).toBe(true);
    expect(readdirSync(dataDir).some((name) => name.startsWith('platform-diagnostics.jsonl.pending-'))).toBe(false);
    expect(readFileSync(join(dataDir, 'platform-diagnostics.jsonl'), 'utf8')).toContain('CORE_UNREACHABLE');
  });

  it('reports when the content-free marker itself cannot be persisted', () => {
    const notADirectory = join(directory(), 'ordinary-file');
    writeFileSync(notADirectory, 'not a directory');
    expect(
      appendAgentConnectorGapMarker(notADirectory, {
        agentType: 'codex',
        source: 'test-bridge',
        eventKind: 'USER_PROMPT_SUBMITTED',
        errorCode: 'CORE_UNREACHABLE',
      }),
    ).toBe(false);
  });

  it('fails closed instead of appending through a symlinked diagnostics file', () => {
    const dataDir = directory();
    const target = join(dataDir, 'outside.jsonl');
    writeFileSync(target, 'user-owned\n');
    symlinkSync(target, join(dataDir, 'platform-diagnostics.jsonl'));

    expect(
      appendAgentConnectorGapMarker(dataDir, {
        agentType: 'claude-code',
        source: 'test',
        eventKind: 'USER_PROMPT_SUBMITTED',
        errorCode: 'CORE_UNREACHABLE',
      }),
    ).toBe(false);
    expect(readFileSync(target, 'utf8')).toBe('user-owned\n');
  });
});
