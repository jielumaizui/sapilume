import { homedir } from 'node:os';
import { join } from 'node:path';
import { stableReleaseFromOutput } from '../../../support/stable-version.js';
import { type CliVersionRunner, processCliVersionRunner } from '../../agent-connector/cli-version-runner.js';
import { probeClaudeCodeInstallationId } from '../claude-code-installation-identity.js';
import type { ClaudeCodeInstallationProbe as ClaudeCodeInstallationProbePort, ClaudeCodeProbeResult } from '../claude-code-observation.js';

const VERSION_PATTERN = /^(\S+)(?: \(Claude Code\))?$/u;

export type ClaudeCodeVersionRunner = CliVersionRunner;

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
    const version = await (this.options.versionRunner ?? processCliVersionRunner)({
      executable: this.options.executable ?? 'claude',
      timeoutMs: this.timeoutMs,
      environment: process.env,
    });
    const installation = probeClaudeCodeInstallationId(this.options.claudeDir ?? process.env['CLAUDE_CONFIG_DIR'] ?? join(homedir(), '.claude'));
    if (version.error !== null) {
      return {
        cli: { version: null, error: version.error },
        installationId: installation.value,
        installationIdError: installation.error,
      };
    }
    if (version.output === null) {
      return {
        cli: { version: null, error: null },
        installationId: installation.value,
        installationIdError: installation.error,
      };
    }
    const parsed = stableReleaseFromOutput(version.output, VERSION_PATTERN);
    return {
      cli:
        parsed === null ? { version: null, error: `unparseable claude --version output: ${JSON.stringify(version.output)}` } : { version: parsed, error: null },
      installationId: installation.value,
      installationIdError: installation.error,
    };
  }
}
