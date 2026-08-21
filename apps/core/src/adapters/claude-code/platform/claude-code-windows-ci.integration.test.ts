import { describe, expect, it } from 'vitest';
import { ClaudeCodeInstallationProbe } from './claude-code-probe.js';

const nativeWindowsCi = process.platform === 'win32' && process.env['SAPILUME_ALLOW_WINDOWS_CI'] === '1';

describe('Claude Code Windows native CLI probe', () => {
  const run = nativeWindowsCi ? it : it.skip;

  run(
    'reads the official installed CLI version without using a user profile',
    async () => {
      const claudeDir = process.env['CLAUDE_CONFIG_DIR'];
      if (claudeDir === undefined) throw new Error('Windows CI must provide an isolated CLAUDE_CONFIG_DIR');
      const result = await new ClaudeCodeInstallationProbe(10_000, {
        claudeDir,
      }).probeClaudeCode();
      expect(result.cli).toEqual({ version: expect.stringMatching(/^\d+\.\d+\.\d+$/u), error: null });
      expect(result.installationId).toBeNull();
      expect(result.installationIdError).toBeNull();
    },
    15_000,
  );
});
