import { execFile } from 'node:child_process';
import type { HermesInstallationProbe as HermesInstallationProbePort, HermesProbeResult } from '../hermes-observation.js';
import { probeHermesInstallationId } from '../hermes-installation-identity.js';
import { defaultHermesPluginDir } from '../hermes-paths.js';

const VERSION_PATTERN = /(\d+\.\d+\.\d+)/u;

export type HermesVersionRunner = (input: {
  readonly executable: string;
  readonly timeoutMs: number;
  readonly environment: NodeJS.ProcessEnv;
}) => Promise<{ readonly output: string | null; readonly error: string | null }>;

function defaultVersionRunner(input: {
  executable: string;
  timeoutMs: number;
  environment: NodeJS.ProcessEnv;
}): Promise<{ output: string | null; error: string | null }> {
  return new Promise((resolveRun) => {
    execFile(input.executable, ['--version'], {
      timeout: input.timeoutMs,
      windowsHide: true,
      env: input.environment,
    }, (error, stdout) => {
      if (error) {
        const code = (error as NodeJS.ErrnoException).code;
        resolveRun(code === 'ENOENT' ? { output: null, error: null } : { output: null, error: error.message });
        return;
      }
      resolveRun({ output: stdout, error: null });
    });
  });
}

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
    const environment = this.options.hermesHome === undefined
      ? process.env
      : { ...process.env, HERMES_HOME: this.options.hermesHome };
    const version = await (this.options.versionRunner ?? defaultVersionRunner)({
      executable: this.options.executable ?? 'hermes',
      timeoutMs: this.timeoutMs,
      environment,
    });
    const installation = probeHermesInstallationId(this.options.pluginDir ?? defaultHermesPluginDir(environment));
    if (version.error !== null) {
      return { cli: { version: null, error: version.error }, installationId: installation.value, installationIdError: installation.error };
    }
    if (version.output === null) {
      return { cli: { version: null, error: null }, installationId: installation.value, installationIdError: installation.error };
    }
    const parsed = VERSION_PATTERN.exec(version.output)?.[1] ?? null;
    return {
      cli: parsed === null
        ? { version: null, error: `unparseable hermes --version output: ${JSON.stringify(version.output)}` }
        : { version: parsed, error: null },
      installationId: installation.value,
      installationIdError: installation.error,
    };
  }
}
