import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { appendAgentConnectorGapMarker } from './gap-diagnostics.js';

const directories: string[] = [];

function directory(): string {
  const value = mkdtempSync(join(tmpdir(), 'sapilume-gap-diagnostics-'));
  directories.push(value);
  return value;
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
    if (failures.length > 0) throw new AggregateError(failures, 'gap diagnostics fixture cleanup failed');
    return;
  }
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

  it('writes to the current diagnostics identity after the path is replaced', () => {
    const dataDir = directory();
    const diagnostics = join(dataDir, 'platform-diagnostics.jsonl');
    const replaced = join(dataDir, 'replaced-diagnostics.jsonl');
    expect(
      appendAgentConnectorGapMarker(dataDir, {
        agentType: 'codex',
        source: 'before-replacement',
        eventKind: 'USER_PROMPT_SUBMITTED',
        errorCode: 'CORE_UNREACHABLE',
      }),
    ).toBe(true);

    renameSync(diagnostics, replaced);
    writeFileSync(diagnostics, '');
    expect(
      appendAgentConnectorGapMarker(dataDir, {
        agentType: 'codex',
        source: 'after-replacement',
        eventKind: 'USER_PROMPT_SUBMITTED',
        errorCode: 'CORE_UNREACHABLE',
      }),
    ).toBe(true);

    expect(readFileSync(replaced, 'utf8')).toContain('before-replacement');
    expect(readFileSync(replaced, 'utf8')).not.toContain('after-replacement');
    expect(readFileSync(diagnostics, 'utf8')).toContain('after-replacement');
  });

  it.skipIf(process.platform !== 'win32')('releases the cross-process writer lock while retaining the verified handle', () => {
    const dataDir = directory();
    const diagnostics = join(dataDir, 'platform-diagnostics.jsonl');
    expect(
      appendAgentConnectorGapMarker(dataDir, {
        agentType: 'codex',
        source: 'parent-process',
        eventKind: 'USER_PROMPT_SUBMITTED',
        errorCode: 'CORE_UNREACHABLE',
      }),
    ).toBe(true);
    const childRecord = {
      ...JSON.parse(readFileSync(diagnostics, 'utf8')),
      markerId: randomUUID(),
      source: 'child-process',
    };
    const binding = fileURLToPath(new URL('../build/Release/secure_files.node', import.meta.url));
    const child = "require(process.argv[1]).appendBoundedFile(process.argv[2], Buffer.from(process.argv[3], 'base64').toString('utf8'), 262144, 131072)";
    execFileSync(
      process.execPath,
      ['--input-type=commonjs', '--eval', child, binding, diagnostics, Buffer.from(`${JSON.stringify(childRecord)}\n`).toString('base64')],
      { timeout: 5_000 },
    );

    expect(readFileSync(diagnostics, 'utf8')).toContain('child-process');
    expect(readdirSync(dataDir).some((name) => name.startsWith('platform-diagnostics.jsonl.pending-'))).toBe(false);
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
