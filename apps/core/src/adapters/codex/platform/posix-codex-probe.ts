import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  CodexInstallationProbe,
  CodexProbeResult,
  CodexSurfaceProbe,
} from '../codex-observation.js';
import {
  parseCodexVersionOutput,
  probeCodexIdeExtension,
  probeCodexInstallationId,
  processCommandNotFound,
  processErrorMessage,
  runVersionCommand,
} from './codex-probe-support.js';

// Candidate desktop bundles, best-effort on macOS only.
const DESKTOP_BUNDLES = ['Codex.app', 'ChatGPT.app'];

type PosixPlatform = 'darwin' | 'linux';

function currentPosixPlatform(): PosixPlatform {
  if (process.platform === 'darwin' || process.platform === 'linux') return process.platform;
  throw new Error(`CODEX_POSIX_PLATFORM_UNSUPPORTED: ${process.platform}`);
}

export interface PosixCodexProbeOptions {
  readonly platform?: PosixPlatform;
  readonly homeDir?: string;
  readonly applicationsDir?: string;
  readonly codexHome?: string;
  readonly cliCandidates?: readonly string[];
}

/**
 * Absolute CLI discovery candidates after PATH. A launchd-started core runs
 * with the system PATH, which never includes user package-manager bins; the
 * list covers standard macOS locations plus explicit per-user npm prefixes.
 * New layouts join only after native-installation evidence.
 */
function codexCliCandidates(homeDir: string, platform: PosixPlatform): string[] {
  return [
    ...(platform === 'darwin' ? ['/opt/homebrew/bin/codex'] : ['/usr/bin/codex']),
    '/usr/local/bin/codex',
    join(homeDir, 'npm-global', 'bin', 'codex'),
    join(homeDir, '.npm-global', 'bin', 'codex'),
  ];
}


/**
 * POSIX read-only Codex probe. CLI, installation identity and IDE-extension
 * discovery are shared by macOS and Linux; only macOS inspects desktop bundles.
 * Each surface is probed independently and in
 * parallel: a missing CLI is "not found" ({version: null}), while a failed
 * probe (timeout, unreadable version, broken bundle metadata) sets that
 * surface's error, never discarding facts from other surfaces.
 *
 * CLI resolution order mirrors the shell: PATH first (a PATH result, even an
 * error, wins); only a PATH "not found" falls through to the absolute
 * candidate list, where the first existing candidate's result is definitive.
 */
export class PosixCodexProbe implements CodexInstallationProbe {
  private readonly platform: PosixPlatform;
  private readonly homeDir: string;
  private readonly applicationsDir: string;
  private readonly codexHome: string;
  private readonly cliCandidates: readonly string[];

  constructor(private readonly timeoutMs: number, options: PosixCodexProbeOptions = {}) {
    this.platform = options.platform ?? currentPosixPlatform();
    this.homeDir = options.homeDir ?? homedir();
    this.applicationsDir = options.applicationsDir ?? '/Applications';
    this.codexHome = options.codexHome
      ?? process.env['CODEX_HOME']
      ?? join(this.homeDir, '.codex');
    this.cliCandidates = options.cliCandidates
      ?? codexCliCandidates(this.homeDir, this.platform);
  }

  async probeCodex(): Promise<CodexProbeResult> {
    const [cli, desktop] = await Promise.all([this.probeCli(), this.probeDesktop()]);
    const installationIdentity = probeCodexInstallationId(this.codexHome);
    const ideExtension = probeCodexIdeExtension(this.homeDir);
    return {
      cli,
      desktop,
      ideExtensionDetected: ideExtension.detected,
      ideExtensionError: ideExtension.error,
      codexInstallationId: installationIdentity.value,
      codexInstallationIdError: installationIdentity.error,
    };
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
      const version = parseCodexVersionOutput(output);
      return version === null
        ? { version: null, error: `unparseable codex --version output: ${JSON.stringify(output)}` }
        : { version, error: null };
    } catch (error) {
      return processCommandNotFound(error)
        ? { version: null, error: null }
        : { version: null, error: processErrorMessage(error) };
    }
  }

  private async probeDesktop(): Promise<CodexSurfaceProbe> {
    if (this.platform !== 'darwin') return { version: null, error: null };
    let bundle: string | undefined;
    for (const candidate of DESKTOP_BUNDLES.map((name) => join(this.applicationsDir, name))) {
      try {
        lstatSync(join(candidate, 'Contents', 'Info.plist'));
        bundle = candidate;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          return { version: null, error: processErrorMessage(error) };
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
      const version = parseCodexVersionOutput(output);
      return version === null
        ? { version: null, error: `unparseable desktop bundle version: ${JSON.stringify(output)}` }
        : { version, error: null };
    } catch (error) {
      return { version: null, error: processErrorMessage(error) };
    }
  }

}
