import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  it('fails closed instead of appending through a symlinked diagnostics file', () => {
    const dataDir = directory();
    const target = join(dataDir, 'outside.jsonl');
    writeFileSync(target, 'user-owned\n');
    symlinkSync(target, join(dataDir, 'platform-diagnostics.jsonl'));

    expect(appendAgentConnectorGapMarker(dataDir, {
      agentType: 'claude-code',
      source: 'test',
      eventKind: 'USER_PROMPT_SUBMITTED',
      errorCode: 'CORE_UNREACHABLE',
    })).toBe(false);
    expect(readFileSync(target, 'utf8')).toBe('user-owned\n');
  });
});
