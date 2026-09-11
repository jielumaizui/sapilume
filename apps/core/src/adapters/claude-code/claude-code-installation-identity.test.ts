import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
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
    const identity = process.platform === 'win32' ? '37b24b36-40f5-4db7-a282-703218be22bb' : 'sapilume-claude-test-installation';
    writeFileSync(foreign, identity);
    if (process.platform === 'win32') {
      const normal = join(claudeDir, CLAUDE_CODE_INSTALLATION_ID_FILENAME);
      writeFileSync(normal, identity);
      expect(probeClaudeCodeInstallationId(claudeDir)).toEqual({ value: identity, error: null });
      unlinkSync(normal);
    }
    symlinkSync(foreign, join(claudeDir, CLAUDE_CODE_INSTALLATION_ID_FILENAME));
    expect(probeClaudeCodeInstallationId(claudeDir)).toMatchObject({ value: null });

    if (process.platform === 'win32') {
      const normal = join(claudeDir, CLAUDE_CODE_INSTALLATION_ID_FILENAME);
      unlinkSync(normal);
      writeFileSync(normal, identity);
      expect(probeClaudeCodeInstallationId(claudeDir)).toEqual({ value: identity, error: null });
    }
    const rootLink = join(root, 'claude-link');
    symlinkSync(claudeDir, rootLink, process.platform === 'win32' ? 'junction' : undefined);
    expect(probeClaudeCodeInstallationId(rootLink)).toMatchObject({ value: null });
  });
});
