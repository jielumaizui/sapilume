import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  CodexInstallationProbe,
  CodexProbeResult,
  CodexSurfaceProbe,
} from '../codex-observation.js';
import { probeCodexCliVersion } from '../codex-cli-process.js';
import {
  parseCodexVersionOutput,
  probeCodexIdeExtension,
  probeCodexInstallationId,
} from './codex-probe-support.js';

const ABSENT_SURFACE: CodexSurfaceProbe = { version: null, error: null };

export class WindowsCodexProbe implements CodexInstallationProbe {
  constructor(
    private readonly timeoutMs: number,
    private readonly homeDir: string = homedir(),
    private readonly codexHome: string = process.env['CODEX_HOME'] ?? join(homeDir, '.codex'),
    private readonly versionProbe: () => Promise<{
      versionOutput: string | null;
      error: string | null;
    }> = () => probeCodexCliVersion({ codexHome: this.codexHome, timeoutMs: this.timeoutMs }),
  ) {}

  async probeCodex(): Promise<CodexProbeResult> {
    const version = await this.versionProbe();
    const installationIdentity = probeCodexInstallationId(this.codexHome);
    const ideExtension = probeCodexIdeExtension(this.homeDir);
    return {
      cli: this.cliSurface(version),
      desktop: ABSENT_SURFACE,
      ideExtensionDetected: ideExtension.detected,
      ideExtensionError: ideExtension.error,
      codexInstallationId: installationIdentity.value,
      codexInstallationIdError: installationIdentity.error,
    };
  }

  private cliSurface(input: {
    versionOutput: string | null;
    error: string | null;
  }): CodexSurfaceProbe {
    if (input.error !== null) return { version: null, error: input.error };
    if (input.versionOutput === null) return ABSENT_SURFACE;
    const version = parseCodexVersionOutput(input.versionOutput);
    return version === null
      ? {
          version: null,
          error: `unparseable codex --version output: ${JSON.stringify(input.versionOutput)}`,
        }
      : { version, error: null };
  }
}
