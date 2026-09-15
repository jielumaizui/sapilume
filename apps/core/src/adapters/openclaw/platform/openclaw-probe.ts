import { processCliVersionRunner, type CliVersionRunner } from '../../agent-connector/cli-version-runner.js';
import type { OpenClawInstallationProbe as OpenClawInstallationProbePort, OpenClawProbeResult } from '../openclaw-observation.js';
import { probeOpenClawInstallationId } from '../openclaw-installation-identity.js';
import { defaultOpenClawPluginRoot } from '../openclaw-paths.js';

const VERSION_PATTERN = /^\s*OpenClaw\s+(\d{4}\.\d+\.\d+(?:-\d+)?)(?:\s+\([0-9a-f]{7,40}\))?\s*$/iu;
export type OpenClawVersionRunner = CliVersionRunner;

/** The documented CLI version is read-only; Sapilume's installation identity is separate. */
export class OpenClawInstallationProbe implements OpenClawInstallationProbePort {
  constructor(
    private readonly timeoutMs: number,
    private readonly options: {
      readonly executable?: string;
      readonly dataDir?: string;
      readonly pluginRoot?: string;
      readonly environment?: NodeJS.ProcessEnv;
      readonly versionRunner?: OpenClawVersionRunner;
    } = {},
  ) {}
  async probeOpenClaw(): Promise<OpenClawProbeResult> {
    const environment = this.options.environment ?? process.env;
    const version = await (this.options.versionRunner ?? processCliVersionRunner)({
      executable: this.options.executable ?? 'openclaw',
      timeoutMs: this.timeoutMs,
      environment,
    });
    const installation = probeOpenClawInstallationId(
      this.options.pluginRoot ?? defaultOpenClawPluginRoot(this.options.dataDir ?? environment['SAPILUME_DATA_DIR'] ?? ''),
    );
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
    const parsed = VERSION_PATTERN.exec(version.output)?.[1] ?? null;
    return {
      cli:
        parsed === null
          ? { version: null, error: `unparseable openclaw --version output: ${JSON.stringify(version.output)}` }
          : { version: parsed, error: null },
      installationId: installation.value,
      installationIdError: installation.error,
    };
  }
}
