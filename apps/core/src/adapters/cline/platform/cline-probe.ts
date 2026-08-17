import { execFile } from 'node:child_process';
import type { ClineInstallationProbe as ClineInstallationProbePort, ClineProbeResult } from '../cline-observation.js';
import { probeClineInstallationId } from '../cline-installation-identity.js';
import { defaultClinePluginDir } from '../cline-paths.js';

const VERSION_PATTERN = /(\d+\.\d+\.\d+)/u;
export type ClineVersionRunner = (input: { readonly executable: string; readonly timeoutMs: number; readonly environment: NodeJS.ProcessEnv }) => Promise<{ readonly output: string | null; readonly error: string | null }>;
const defaultRunner: ClineVersionRunner = (input) => new Promise((resolveRun) => {
  execFile(input.executable, ['--version'], { timeout: input.timeoutMs, windowsHide: true, env: input.environment }, (error, stdout) => {
    if (error) {
      const code = (error as NodeJS.ErrnoException).code;
      resolveRun(code === 'ENOENT' ? { output: null, error: null } : { output: null, error: error.message });
      return;
    }
    resolveRun({ output: stdout, error: null });
  });
});

/** Cline's public --version command is portable; plugin identity remains a separately owned file. */
export class ClineInstallationProbe implements ClineInstallationProbePort {
  constructor(private readonly timeoutMs: number, private readonly options: { readonly executable?: string; readonly pluginDir?: string; readonly environment?: NodeJS.ProcessEnv; readonly versionRunner?: ClineVersionRunner } = {}) {}
  async probeCline(): Promise<ClineProbeResult> {
    const environment = this.options.environment ?? process.env;
    const version = await (this.options.versionRunner ?? defaultRunner)({ executable: this.options.executable ?? 'cline', timeoutMs: this.timeoutMs, environment });
    const installation = probeClineInstallationId(this.options.pluginDir ?? defaultClinePluginDir(environment));
    if (version.error !== null) return { cli: { version: null, error: version.error }, installationId: installation.value, installationIdError: installation.error };
    if (version.output === null) return { cli: { version: null, error: null }, installationId: installation.value, installationIdError: installation.error };
    const parsed = VERSION_PATTERN.exec(version.output)?.[1] ?? null;
    return { cli: parsed === null ? { version: null, error: `unparseable cline --version output: ${JSON.stringify(version.output)}` } : { version: parsed, error: null }, installationId: installation.value, installationIdError: installation.error };
  }
}
