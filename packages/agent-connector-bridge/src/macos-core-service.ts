import { type ExecFileException, execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { CORE_LAUNCH_AGENT_LABEL } from '@sapilume/contracts/runtime-descriptor';
import type { CoreServiceController, CoreServiceDescriptor } from './core-service.js';
import {
  createUtf8RegularFileIfMissingOrExact,
  ensureNonSymlinkDirectory,
  readUtf8RegularFileNoFollow,
  removeUtf8RegularFileIfExact,
  replaceUtf8RegularFileNoFollow,
} from './safe-files.js';

export type { CoreServiceController, CoreServiceDescriptor } from './core-service.js';

/** A Core service that can safely be activated by an already-installed bridge. */
export interface ExistingCoreServiceActivator extends CoreServiceController {
  activateExisting(): Promise<boolean>;
}

export interface MacosCoreServiceLocation {
  readonly definitionPath: string;
  readonly serviceId: string;
}

/** One canonical current-user location for the macOS Core service. */
export function defaultMacosCoreServiceLocation(homeDir: string = homedir()): MacosCoreServiceLocation {
  return {
    definitionPath: join(homeDir, 'Library', 'LaunchAgents', `${CORE_LAUNCH_AGENT_LABEL}.plist`),
    serviceId: CORE_LAUNCH_AGENT_LABEL,
  };
}

export interface LaunchctlRunner {
  run(args: readonly string[]): Promise<string>;
}

export class LaunchctlFailed extends Error {
  readonly code = 'LAUNCHCTL_FAILED';
  readonly interrupted: boolean;
  readonly processSettlement?: Promise<void>;

  constructor(
    readonly args: readonly string[],
    readonly detail: string,
    cause?: ExecFileException,
  ) {
    super(`launchctl ${args.join(' ')} failed: ${detail}`, { cause });
    this.name = 'LaunchctlFailed';
    this.interrupted = cause?.killed === true || cause?.signal != null || cause?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
    if (this.interrupted && args[0] !== 'print') {
      // Closing the launchctl client does not confirm retirement of a request
      // already sent to launchd. Reject the existing settlement contract so
      // lifecycle owners retain their intent/locks; never invent a completion.
      this.processSettlement = Promise.reject(new Error('LAUNCHCTL_NATIVE_MUTATION_RETIREMENT_UNCONFIRMED', { cause: this }));
      void this.processSettlement.catch(() => undefined);
    }
  }
}

export class ProcessLaunchctlRunner implements LaunchctlRunner {
  constructor(private readonly timeoutMs: number) {}

  run(args: readonly string[]): Promise<string> {
    return new Promise((resolveRun, rejectRun) => {
      execFile('launchctl', args, { timeout: this.timeoutMs }, (error, stdout, stderr) => {
        if (error) {
          rejectRun(new LaunchctlFailed(args, stderr.trim() || error.message, error));
          return;
        }
        resolveRun(stdout);
      });
    });
  }
}

function xmlEscape(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

/**
 * The sole macOS implementation of Core-service mechanics. It keeps service
 * ownership in a root-anchored no-follow file boundary, so Connector wake-up
 * and Core installation cannot reach a different current-user object.
 */
export class MacosCoreService implements ExistingCoreServiceActivator {
  readonly serviceKind = 'macos-launch-agent' as const;
  readonly definitionPath: string;
  readonly serviceId: string;
  private readonly domainTarget: string;
  private readonly serviceTarget: string;

  constructor(
    location: MacosCoreServiceLocation,
    private readonly runner: LaunchctlRunner,
    uid: number = process.getuid?.() ?? 501,
  ) {
    this.definitionPath = location.definitionPath;
    this.serviceId = location.serviceId;
    this.domainTarget = `gui/${uid}`;
    this.serviceTarget = `${this.domainTarget}/${this.serviceId}`;
  }

  renderDefinition(descriptor: CoreServiceDescriptor): string {
    const args = descriptor.programArguments.map((argument) => `      <string>${xmlEscape(argument)}</string>`).join('\n');
    const environment = Object.entries(descriptor.environment)
      .map(([key, value]) => `      <key>${xmlEscape(key)}</key>\n      <string>${xmlEscape(value)}</string>`)
      .join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${xmlEscape(this.serviceId)}</string>
    <key>ProgramArguments</key>
    <array>
${args}
    </array>
    <key>EnvironmentVariables</key>
    <dict>
${environment}
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ProcessType</key>
    <string>Background</string>
    <key>StandardOutPath</key>
    <string>${xmlEscape(descriptor.stdoutPath)}</string>
    <key>StandardErrorPath</key>
    <string>${xmlEscape(descriptor.stderrPath)}</string>
</dict>
</plist>
`;
  }

  readInstalledDefinition(): string | null {
    try {
      return readUtf8RegularFileNoFollow(this.definitionPath, 4 * 1024 * 1024).content;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async install(descriptor: CoreServiceDescriptor): Promise<void> {
    ensureNonSymlinkDirectory(dirname(this.definitionPath));
    replaceUtf8RegularFileNoFollow(this.definitionPath, this.renderDefinition(descriptor));
    if (await this.isLoaded()) await this.runner.run(['bootout', this.serviceTarget]);
    await this.runner.run(['bootstrap', this.domainTarget, this.definitionPath]);
  }

  async restoreAfterReset(descriptor: CoreServiceDescriptor, wasLoaded: boolean): Promise<void> {
    const expected = this.renderDefinition(descriptor);
    if (await this.isLoaded()) {
      if (!wasLoaded || this.readInstalledDefinition() !== expected) throw new Error('MACOS_CORE_SERVICE_REGISTRATION_CHANGED');
      return;
    }
    ensureNonSymlinkDirectory(dirname(this.definitionPath));
    createUtf8RegularFileIfMissingOrExact(this.definitionPath, expected);
    if (wasLoaded) await this.runner.run(['bootstrap', this.domainTarget, this.definitionPath]);
  }

  /** Starts exactly the existing registered service; it never creates one. */
  async activateExisting(): Promise<boolean> {
    if (this.readInstalledDefinition() === null) return false;
    try {
      await this.runner.run(['kickstart', this.serviceTarget]);
    } catch (error) {
      if (!(error instanceof LaunchctlFailed) || error.interrupted) throw error;
      await this.runner.run(['bootstrap', this.domainTarget, this.definitionPath]);
    }
    return true;
  }

  async kickstart(): Promise<void> {
    await this.runner.run(['kickstart', '-k', this.serviceTarget]);
  }

  async unload(descriptor: CoreServiceDescriptor): Promise<void> {
    const installed = this.readInstalledDefinition();
    if (installed === null) return;
    if (installed !== this.renderDefinition(descriptor)) {
      throw new Error('MACOS_CORE_SERVICE_FOREIGN_DEFINITION');
    }
    if (await this.isLoaded()) await this.runner.run(['bootout', this.serviceTarget]);
  }

  removeDefinition(descriptor: CoreServiceDescriptor): void {
    try {
      removeUtf8RegularFileIfExact(this.definitionPath, this.renderDefinition(descriptor));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }

  async uninstall(descriptor: CoreServiceDescriptor): Promise<void> {
    await this.unload(descriptor);
    this.removeDefinition(descriptor);
  }

  async isLoaded(): Promise<boolean> {
    try {
      await this.runner.run(['print', this.serviceTarget]);
      return true;
    } catch (error) {
      if (error instanceof LaunchctlFailed && !error.interrupted && /could not find|not found|no such process/i.test(error.detail)) return false;
      throw error;
    }
  }

  async loadedPid(): Promise<number | null> {
    try {
      const output = await this.runner.run(['print', this.serviceTarget]);
      const match = /pid = (\d+)/.exec(output);
      return match?.[1] === undefined ? null : Number(match[1]);
    } catch (error) {
      if (error instanceof LaunchctlFailed && !error.interrupted && /could not find|not found|no such process/i.test(error.detail)) return null;
      throw error;
    }
  }

  async ownsRuntime(runtime: { readonly pid: number }): Promise<boolean> {
    return (await this.loadedPid()) === runtime.pid;
  }

  uninstallRecoveryAction(): string {
    return `launchctl bootout ${this.serviceTarget} && rm ${this.definitionPath}`;
  }
}
