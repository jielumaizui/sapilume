import { describe, expect, it } from 'vitest';
import { windowsAgentCellCommand } from '../../../test-support/windows-agent-cell.js';
import { ClaudeCodeInstallationProbe } from './claude-code-probe.js';

const nativeWindowsCi = process.platform === 'win32' && process.env['SAPILUME_ALLOW_WINDOWS_CI'] === '1';
// The pinned claude CLI is installed only in the Claude Code agent CI cell; in the other
// agents' coverage cells it is absent by design, so this suite skips there.
const cellCommand = windowsAgentCellCommand('claude-code');

describe('Claude Code Windows native CLI probe', () => {
  const run = nativeWindowsCi && cellCommand !== null ? it : it.skip;

  run(
    'reads the official installed CLI version without using a user profile',
    async () => {
      const claudeDir = process.env['CLAUDE_CONFIG_DIR'];
      if (claudeDir === undefined) throw new Error('Windows CI must provide an isolated CLAUDE_CONFIG_DIR');
      const result = await new ClaudeCodeInstallationProbe(10_000, {
        claudeDir,
        executable: cellCommand!.executable,
      }).probeClaudeCode();
      expect(result.cli).toEqual({ version: '2.1.231', error: null });
      expect(result.installationId).toBeNull();
      expect(result.installationIdError).toBeNull();
    },
    15_000,
  );
});
