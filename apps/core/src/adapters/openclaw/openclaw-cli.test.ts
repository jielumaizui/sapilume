import { describe, expect, it } from 'vitest';
import { isOpenClawConfigPathAbsent, type OpenClawCommandResult } from './openclaw-cli.js';

function typedAbsence(message: string): OpenClawCommandResult {
  return {
    exitCode: 1,
    stdout: JSON.stringify({ ok: false, error: { type: 'cli_error', message } }),
    stderr: '#< CLIXML><Obj S="progress" /></Objs>',
  };
}

describe('OpenClaw CLI config absence contract', () => {
  it('recognizes the current typed unset response even when PowerShell diagnostics occupy stderr', () => {
    const result = typedAbsence('Config path is valid but unset: plugins. The runtime default applies until you set an authored value.');

    expect(isOpenClawConfigPathAbsent(result, 'plugins')).toBe(true);
  });

  it('accepts the current typed unknown-path response only for the exact requested path', () => {
    const result = typedAbsence('Unknown config path: channels.sapilume-openclaw. Run openclaw config schema to inspect valid paths.');

    expect(isOpenClawConfigPathAbsent(result, 'channels.sapilume-openclaw')).toBe(true);
    expect(isOpenClawConfigPathAbsent(result, 'channels.foreign')).toBe(false);
  });
});
