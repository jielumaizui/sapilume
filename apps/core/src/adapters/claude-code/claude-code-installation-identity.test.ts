import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CLAUDE_CODE_INSTALLATION_ID_FILENAME, probeClaudeCodeInstallationId } from './claude-code-installation-identity.js';

describe('Claude Code installation identity', () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not follow a symlinked identity or configuration root', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-claude-identity-'));
    directories.push(root);
    const claudeDir = join(root, 'claude');
    mkdirSync(claudeDir);
    const foreign = join(root, 'foreign-id');
    writeFileSync(foreign, 'sapilume-claude-test-installation');
    symlinkSync(foreign, join(claudeDir, CLAUDE_CODE_INSTALLATION_ID_FILENAME));
    expect(probeClaudeCodeInstallationId(claudeDir)).toMatchObject({ value: null });

    const rootLink = join(root, 'claude-link');
    symlinkSync(claudeDir, rootLink);
    expect(probeClaudeCodeInstallationId(rootLink)).toMatchObject({ value: null });
  });
});
