import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ClaudeCodeInstallationProbe as ClaudeCodeInstallationProbePort, ClaudeCodeProbeResult } from '../claude-code-observation.js';
import { probeClaudeCodeInstallationId } from '../claude-code-installation-identity.js';

const VERSION_PATTERN = /(\d+\.\d+\.\d+)/;

export type ClaudeCodeVersionRunner = (input: {
  readonly executable: string;
  readonly timeoutMs: number;
}) => Promise<{ readonly output: string | null; readonly error: string | null }>;

function defaultVersionRunner(input: { executable: string; timeoutMs: number }): Promise<{ output: string | null; error: string | null }> {
  return new Promise((resolveRun) => {
    execFile(input.executable, ['--version'], { timeout: input.timeoutMs, windowsHide: true }, (error, stdout) => {
      if (error) {
        const code = (error as NodeJS.ErrnoException).code;
        resolveRun(code === 'ENOENT' ? { output: null, error: null } : { output: null, error: error.message });
        return;
      }
      resolveRun({ output: stdout, error: null });
    });
  });
}

/**
 * The CLI's documented `--version` command works on both native macOS and
 * Windows. Credential and Hook configuration remain platform-specific ports;
 * this read-only probe deliberately does not emulate either one.
 */
export class ClaudeCodeInstallationProbe implements ClaudeCodeInstallationProbePort {
  constructor(
    private readonly timeoutMs: number,
    private readonly options: {
      readonly claudeDir?: string;
      readonly executable?: string;
      readonly versionRunner?: ClaudeCodeVersionRunner;
    } = {},
  ) {}

  async probeClaudeCode(): Promise<ClaudeCodeProbeResult> {
    const version = await (this.options.versionRunner ?? defaultVersionRunner)({
      executable: this.options.executable ?? 'claude',
      timeoutMs: this.timeoutMs,
    });
    const installation = probeClaudeCodeInstallationId(
      this.options.claudeDir ?? process.env['CLAUDE_CONFIG_DIR'] ?? join(homedir(), '.claude'),
    );
    if (version.error !== null) {
      return { cli: { version: null, error: version.error }, installationId: installation.value, installationIdError: installation.error };
    }
    if (version.output === null) {
      return { cli: { version: null, error: null }, installationId: installation.value, installationIdError: installation.error };
    }
    const parsed = VERSION_PATTERN.exec(version.output)?.[1] ?? null;
    return {
      cli: parsed === null
        ? { version: null, error: `unparseable claude --version output: ${JSON.stringify(version.output)}` }
        : { version: parsed, error: null },
      installationId: installation.value,
      installationIdError: installation.error,
    };
  }
}
