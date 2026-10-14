import { defaultClinePluginDir } from '@sapilume/agent-connector-bridge/cline-profile-paths';
import { stableReleaseFromOutput } from '../../../support/stable-version.js';
import { type CliVersionRunner, processCliVersionRunner } from '../../agent-connector/cli-version-runner.js';
import { probeClineInstallationId } from '../cline-installation-identity.js';
import type { ClineInstallationProbe as ClineInstallationProbePort, ClineProbeResult } from '../cline-observation.js';

const VERSION_PATTERN = /^(?:cline(?: version)?\s+)?(\S+)$/iu;
export type ClineVersionRunner = CliVersionRunner;

/** Cline's public --version command is portable; plugin identity remains a separately owned file. */
export class ClineInstallationProbe implements ClineInstallationProbePort {
  constructor(
    private readonly timeoutMs: number,
    private readonly options: {
      readonly executable?: string;
      readonly pluginDir?: string;
      readonly environment?: NodeJS.ProcessEnv;
      readonly versionRunner?: ClineVersionRunner;
    } = {},
  ) {}
  async probeCline(): Promise<ClineProbeResult> {
    const environment = this.options.environment ?? process.env;
    const version = await (this.options.versionRunner ?? processCliVersionRunner)({
      executable: this.options.executable ?? 'cline',
      timeoutMs: this.timeoutMs,
      environment,
    });
    const installation = probeClineInstallationId(this.options.pluginDir ?? defaultClinePluginDir(environment));
    if (version.error !== null)
      return {
        cli: { version: null, error: version.error },
        installationId: installation.value,
        installationIdError: installation.error,
      };
    if (version.output === null)
      return {
        cli: { version: null, error: null },
        installationId: installation.value,
        installationIdError: installation.error,
      };
    const parsed = stableReleaseFromOutput(version.output, VERSION_PATTERN);
    return {
      cli:
        parsed === null ? { version: null, error: `unparseable cline --version output: ${JSON.stringify(version.output)}` } : { version: parsed, error: null },
      installationId: installation.value,
      installationIdError: installation.error,
    };
  }
}
