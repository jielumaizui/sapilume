import { productionResourceCleanupPolicy } from '../../../support/resource-cleanup.js';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CLAUDE_CODE_INSTALLATION_ID_FILENAME } from '../claude-code-installation-identity.js';
import { ClaudeCodeInstallationProbe } from './claude-code-probe.js';

const directories: string[] = [];

function fixture(): string {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-claude-code-probe-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  productionResourceCleanupPolicy.run(
    'Agent fixture directory cleanup failed',
    directories.map(() => () => rmSync(directories.pop()!, { recursive: true, force: true })),
  );
});

describe('ClaudeCodeInstallationProbe', () => {
  it('combines the exact official CLI version with only the owned stable identity', async () => {
    const claudeDir = fixture();
    writeFileSync(join(claudeDir, CLAUDE_CODE_INSTALLATION_ID_FILENAME), 'a5c9a6e2-a946-4b49-a8dc-45988ba80248\n');
    const result = await new ClaudeCodeInstallationProbe(1_000, {
      claudeDir,
      versionRunner: async () => ({ output: '2.1.231 (Claude Code)\n', error: null }),
    }).probeClaudeCode();
    expect(result).toEqual({
      cli: { version: '2.1.231', error: null },
      installationId: 'a5c9a6e2-a946-4b49-a8dc-45988ba80248',
      installationIdError: null,
    });
  });

  it('does not manufacture availability when the CLI is absent or reports an error', async () => {
    const missing = await new ClaudeCodeInstallationProbe(1_000, {
      claudeDir: fixture(),
      versionRunner: async () => ({ output: null, error: null }),
    }).probeClaudeCode();
    expect(missing.cli).toEqual({ version: null, error: null });

    const failing = await new ClaudeCodeInstallationProbe(1_000, {
      claudeDir: fixture(),
      versionRunner: async () => ({ output: null, error: 'permission denied' }),
    }).probeClaudeCode();
    expect(failing.cli).toEqual({ version: null, error: 'permission denied' });
  });

  it('reports an invalid owned identity instead of accepting a path-derived stand-in', async () => {
    const claudeDir = fixture();
    writeFileSync(join(claudeDir, CLAUDE_CODE_INSTALLATION_ID_FILENAME), 'not-a-stable-identity\n');
    const result = await new ClaudeCodeInstallationProbe(1_000, {
      claudeDir,
      versionRunner: async () => ({ output: '2.1.231\n', error: null }),
    }).probeClaudeCode();
    expect(result).toMatchObject({
      cli: { version: '2.1.231', error: null },
      installationId: null,
      installationIdError: 'Sapilume Claude Code installation identity is invalid',
    });
  });

  it.skipIf(process.platform === 'win32')('rejects a symlinked identity instead of following another owner', async () => {
    const claudeDir = fixture();
    const target = join(claudeDir, 'outside');
    writeFileSync(target, 'a5c9a6e2-a946-4b49-a8dc-45988ba80248\n');
    symlinkSync(target, join(claudeDir, CLAUDE_CODE_INSTALLATION_ID_FILENAME));
    const result = await new ClaudeCodeInstallationProbe(1_000, {
      claudeDir,
      versionRunner: async () => ({ output: '2.1.231\n', error: null }),
    }).probeClaudeCode();
    expect(result).toMatchObject({
      installationId: null,
      installationIdError: 'Sapilume Claude Code installation identity is not a regular file',
    });
  });
});
