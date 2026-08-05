import { execFile } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  CodexInstallationProbe,
  CodexProbeResult,
  CodexSurfaceProbe,
} from '../gateway/local-agent-gateway/local-agent-gateway.js';

const VERSION_OUTPUT = /(\d+\.\d+\.\d+)/;

// Candidate desktop bundles and IDE extension prefixes, best-effort on macOS.
// Detection through them is refined in F0-04/F0-12 with real installations;
// the reference machine only ships the CLI.
const DESKTOP_BUNDLES = ['Codex.app', 'ChatGPT.app'];
const IDE_EXTENSION_PREFIXES = ['openai.chatgpt', 'openai.codex'];

/**
 * Absolute CLI fallbacks when PATH lookup fails. A launchd-started core runs
 * with the system PATH, which never includes user package-manager bins; the
 * list covers the standard macOS locations plus the F0 reference machine's
 * npm prefix. New layouts join the list when they appear on a real machine.
 */
function codexCliCandidates(homeDir: string): string[] {
  return [
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
    join(homeDir, 'npm-global', 'bin', 'codex'),
    join(homeDir, '.npm-global', 'bin', 'codex'),
  ];
}

function runVersionCommand(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(command, args, { timeout: timeoutMs }, (error, stdout) => {
      if (error) {
        rejectRun(error);
        return;
      }
      resolveRun(stdout);
    });
  });
}

function parseVersionOutput(output: string): string | null {
  return VERSION_OUTPUT.exec(output)?.[1] ?? null;
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * macOS read-only Codex probe. Each surface is probed independently and in
 * parallel: a missing CLI is "not found" ({version: null}), while a failed
 * probe (timeout, unreadable version, broken bundle metadata) sets that
 * surface's error, never discarding facts from other surfaces.
 *
 * CLI resolution order mirrors the shell: PATH first (a PATH result, even an
 * error, wins); only a PATH "not found" falls through to the absolute
 * candidate list, where the first existing candidate's result is definitive.
 */
export class MacosCodexProbe implements CodexInstallationProbe {
  constructor(
    private readonly timeoutMs: number,
    private readonly homeDir: string = homedir(),
    private readonly applicationsDir: string = '/Applications',
    private readonly codexHome: string = process.env['CODEX_HOME'] ?? join(homeDir, '.codex'),
    private readonly cliCandidates: string[] = codexCliCandidates(homeDir),
  ) {}

  async probeCodex(): Promise<CodexProbeResult> {
    const [cli, desktop] = await Promise.all([this.probeCli(), this.probeDesktop()]);
    const installationIdentity = this.probeInstallationId();
    const ideExtension = this.probeIdeExtension();
    return {
      cli,
      desktop,
      ideExtensionDetected: ideExtension.detected,
      ideExtensionError: ideExtension.error,
      codexInstallationId: installationIdentity.value,
      codexInstallationIdError: installationIdentity.error,
    };
  }

  /** Codex's own installation identity ($CODEX_HOME/installation_id). */
  private probeInstallationId(): { value: string | null; error: string | null } {
    try {
      const value = readFileSync(join(this.codexHome, 'installation_id'), 'utf8').trim();
      return { value: value.length > 0 ? value : null, error: null };
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? { value: null, error: null }
        : { value: null, error: errorMessage(error) };
    }
  }

  private async probeCli(): Promise<CodexSurfaceProbe> {
    const fromPath = await this.probeCliCommand('codex');
    // A PATH failure other than "not found" is a real probe error: surface it.
    if (fromPath.version !== null || fromPath.error !== null) {
      return fromPath;
    }
    for (const candidate of this.cliCandidates) {
      const probed = await this.probeCliCommand(candidate);
      if (probed.version !== null || probed.error !== null) {
        return probed;
      }
    }
    return fromPath;
  }

  private async probeCliCommand(command: string): Promise<CodexSurfaceProbe> {
    // npm-global style entries are symlinks to JS scripts whose
    // `#!/usr/bin/env node` shebang cannot resolve outside a user PATH
    // (launchd); run those with the current Node runtime directly.
    let executable = command;
    let args = ['--version'];
    if (command.includes('/')) {
      try {
        const resolved = realpathSync(command);
        if (/\.(cjs|mjs|js)$/.test(resolved)) {
          executable = process.execPath;
          args = [resolved, '--version'];
        }
      } catch {
        // Unresolvable absolute candidate: execFile reports the failure.
      }
    }
    try {
      const output = await runVersionCommand(executable, args, this.timeoutMs);
      const version = parseVersionOutput(output);
      return version === null
        ? { version: null, error: `unparseable codex --version output: ${JSON.stringify(output)}` }
        : { version, error: null };
    } catch (error) {
      return isNotFound(error)
        ? { version: null, error: null }
        : { version: null, error: errorMessage(error) };
    }
  }

  private async probeDesktop(): Promise<CodexSurfaceProbe> {
    let bundle: string | undefined;
    for (const candidate of DESKTOP_BUNDLES.map((name) => join(this.applicationsDir, name))) {
      try {
        lstatSync(join(candidate, 'Contents', 'Info.plist'));
        bundle = candidate;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          return { version: null, error: errorMessage(error) };
        }
      }
    }
    if (bundle === undefined) {
      return { version: null, error: null };
    }
    try {
      const output = await runVersionCommand(
        '/usr/bin/plutil',
        [
          '-extract',
          'CFBundleShortVersionString',
          'raw',
          '-o',
          '-',
          join(bundle, 'Contents', 'Info.plist'),
        ],
        this.timeoutMs,
      );
      const version = parseVersionOutput(output);
      return version === null
        ? { version: null, error: `unparseable desktop bundle version: ${JSON.stringify(output)}` }
        : { version, error: null };
    } catch (error) {
      return { version: null, error: errorMessage(error) };
    }
  }

  private probeIdeExtension(): { detected: boolean; error: string | null } {
    const extensionsDir = join(this.homeDir, '.vscode', 'extensions');
    try {
      return {
        detected: readdirSync(extensionsDir).some((entry) =>
          IDE_EXTENSION_PREFIXES.some((prefix) => entry.startsWith(prefix)),
        ),
        error: null,
      };
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? { detected: false, error: null }
        : { detected: false, error: errorMessage(error) };
    }
  }
}
