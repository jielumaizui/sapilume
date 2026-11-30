import { stableReleaseFromOutput } from '../../../support/stable-version.js';
import { type CliVersionRunner, processCliVersionRunner } from '../../agent-connector/cli-version-runner.js';
import { probeHermesInstallationId } from '../hermes-installation-identity.js';
import type { HermesInstallationProbe as HermesInstallationProbePort, HermesProbeResult } from '../hermes-observation.js';
import { defaultHermesPluginDir } from '../hermes-paths.js';

const VERSION_PATTERN = new RegExp(
  /^(?:hermes(?: Agent)?\s+)?v?(\S+?)(?: \(\d{4}\.\d+\.\d+\))?/.source +
    /(?: · (?:upstream [a-f0-9]{7,40}(?: · local [a-f0-9]{7,40} \(\+\d+ carried commits?\))?|stable(?: · local [a-f0-9]{7,40})?|installer))?$/.source,
  'iu',
);

export type HermesVersionRunner = CliVersionRunner;

/** The documented Hermes --version command is cross-platform; profile identity stays in the native plugin port. */
export class HermesInstallationProbe implements HermesInstallationProbePort {
  constructor(
    private readonly timeoutMs: number,
    private readonly options: {
      readonly hermesHome?: string | undefined;
      readonly pluginDir?: string | undefined;
      readonly executable?: string | undefined;
      readonly versionRunner?: HermesVersionRunner | undefined;
    } = {},
  ) {}

  async probeHermes(): Promise<HermesProbeResult> {
    const environment = this.options.hermesHome === undefined ? process.env : { ...process.env, HERMES_HOME: this.options.hermesHome };
    const version = await (this.options.versionRunner ?? processCliVersionRunner)({
      executable: this.options.executable ?? 'hermes',
      timeoutMs: this.timeoutMs,
      environment,
    });
    const installation = probeHermesInstallationId(this.options.pluginDir ?? defaultHermesPluginDir(environment));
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
    // Hermes owns the first-line version banner; subsequent lines describe the
    // installation, Python/SDK versions and update status, not the Agent version.
    const banner = version.output.trim().split(/\r?\n/u, 1)[0] ?? '';
    const parsed = stableReleaseFromOutput(banner, VERSION_PATTERN);
    return {
      cli:
        parsed === null ? { version: null, error: `unparseable hermes --version output: ${JSON.stringify(version.output)}` } : { version: parsed, error: null },
      installationId: installation.value,
      installationIdError: installation.error,
    };
  }
}
