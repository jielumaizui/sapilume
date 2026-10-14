import { stableReleaseFromOutput } from '../../../support/stable-version.js';
import { type CliVersionRunner, processCliVersionRunner } from '../../agent-connector/cli-version-runner.js';
import { probeOpenCodeInstallationId } from '../opencode-installation-identity.js';
import type { OpenCodeInstallationProbe as OpenCodeInstallationProbePort, OpenCodeProbeResult } from '../opencode-observation.js';
import { defaultOpenCodePluginDir } from '../opencode-paths.js';

const VERSION_PATTERN = /^(?:OpenCode\s+)?(\S+)$/iu;

export type OpenCodeVersionRunner = CliVersionRunner;

/** The documented CLI version is cross-platform; identity remains a narrow plugin-file port. */
export class OpenCodeInstallationProbe implements OpenCodeInstallationProbePort {
  constructor(
    private readonly timeoutMs: number,
    private readonly options: {
      readonly pluginDir?: string | undefined;
      readonly executable?: string | undefined;
      readonly versionRunner?: OpenCodeVersionRunner | undefined;
    } = {},
  ) {}

  async probeOpenCode(): Promise<OpenCodeProbeResult> {
    const version = await (this.options.versionRunner ?? processCliVersionRunner)({
      executable: this.options.executable ?? 'opencode',
      timeoutMs: this.timeoutMs,
      environment: process.env,
    });
    const installation = probeOpenCodeInstallationId(this.options.pluginDir ?? defaultOpenCodePluginDir());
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
        parsed === null
          ? { version: null, error: `unparseable opencode --version output: ${JSON.stringify(version.output)}` }
          : { version: parsed, error: null },
      installationId: installation.value,
      installationIdError: installation.error,
    };
  }
}
