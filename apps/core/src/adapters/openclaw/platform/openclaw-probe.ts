import { execFile } from 'node:child_process';
import type { OpenClawInstallationProbe as OpenClawInstallationProbePort, OpenClawProbeResult } from '../openclaw-observation.js';
import { probeOpenClawInstallationId } from '../openclaw-installation-identity.js';
import { defaultOpenClawPluginRoot } from '../openclaw-paths.js';

const VERSION_PATTERN = /OpenClaw\s+(\d{4}\.\d+\.\d+-\d+)/u;
export type OpenClawVersionRunner = (input: { readonly executable: string; readonly timeoutMs: number; readonly environment: NodeJS.ProcessEnv }) => Promise<{ readonly output: string | null; readonly error: string | null }>;
const defaultRunner: OpenClawVersionRunner = (input) => new Promise((resolveRun) => {
  execFile(input.executable, ['--version'], { timeout: input.timeoutMs, windowsHide: true, env: input.environment }, (error, stdout) => {
    if (error) { resolveRun((error as NodeJS.ErrnoException).code === 'ENOENT' ? { output: null, error: null } : { output: null, error: error.message }); return; }
    resolveRun({ output: stdout, error: null });
  });
});

/** The documented CLI version is read-only; Sapilume's installation identity is separate. */
export class OpenClawInstallationProbe implements OpenClawInstallationProbePort {
  constructor(private readonly timeoutMs: number, private readonly options: { readonly executable?: string; readonly dataDir?: string; readonly pluginRoot?: string; readonly environment?: NodeJS.ProcessEnv; readonly versionRunner?: OpenClawVersionRunner } = {}) {}
  async probeOpenClaw(): Promise<OpenClawProbeResult> {
    const environment = this.options.environment ?? process.env;
    const version = await (this.options.versionRunner ?? defaultRunner)({ executable: this.options.executable ?? 'openclaw', timeoutMs: this.timeoutMs, environment });
    const installation = probeOpenClawInstallationId(this.options.pluginRoot ?? defaultOpenClawPluginRoot(this.options.dataDir ?? environment['SAPILUME_DATA_DIR'] ?? ''));
    if (version.error !== null) return { cli: { version: null, error: version.error }, installationId: installation.value, installationIdError: installation.error };
    if (version.output === null) return { cli: { version: null, error: null }, installationId: installation.value, installationIdError: installation.error };
    const parsed = VERSION_PATTERN.exec(version.output)?.[1] ?? null;
    return { cli: parsed === null ? { version: null, error: `unparseable openclaw --version output: ${JSON.stringify(version.output)}` } : { version: parsed, error: null }, installationId: installation.value, installationIdError: installation.error };
  }
}
