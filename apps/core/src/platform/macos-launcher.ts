import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Current-user launchd adapter (F0-11). All launchd mechanics live behind
 * this seam: the LaunchAgent plist is rendered with absolute runtime paths,
 * and load/unload goes strictly through `launchctl bootstrap/bootout` — no
 * shared-library tricks, no editing of other agents' files.
 */
export interface LaunchctlRunner {
  run(args: string[]): Promise<string>;
}

export class LaunchctlFailed extends Error {
  readonly code = 'LAUNCHCTL_FAILED';

  constructor(
    readonly args: readonly string[],
    readonly detail: string,
  ) {
    super(`launchctl ${args.join(' ')} failed: ${detail}`);
    this.name = 'LaunchctlFailed';
  }
}

export class ProcessLaunchctlRunner implements LaunchctlRunner {
  constructor(private readonly timeoutMs: number) {}

  run(args: string[]): Promise<string> {
    return new Promise((resolveRun, rejectRun) => {
      execFile('launchctl', args, { timeout: this.timeoutMs }, (error, stdout, stderr) => {
        if (error) {
          rejectRun(new LaunchctlFailed(args, stderr.trim() || error.message));
          return;
        }
        resolveRun(stdout);
      });
    });
  }
}

export interface CoreLaunchDescriptor {
  /** Absolute runtime paths: node binary, core entry, then CLI arguments. */
  readonly programArguments: string[];
  readonly environment: Record<string, string>;
  readonly stdoutPath: string;
  readonly stderrPath: string;
}

/** The launcher seam; composition depends on this, never on launchctl. */
export interface CoreLauncher {
  readonly plistPath: string;
  readonly label: string;
  renderPlist(descriptor: CoreLaunchDescriptor): string;
  readInstalledPlist(): string | null;
  install(descriptor: CoreLaunchDescriptor): Promise<void>;
  kickstart(): Promise<void>;
  /** Unloads the service but keeps the plist (bridge kickstarts stay managed). */
  unload(): Promise<void>;
  /** Removes the plist file; call only after the service is fully down. */
  removePlist(): void;
  uninstall(): Promise<void>;
  isLoaded(): Promise<boolean>;
  /** The running service's pid per launchd, or null when not running. */
  loadedPid(): Promise<number | null>;
}

function xmlEscape(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export class MacosCoreLauncher implements CoreLauncher {
  readonly plistPath: string;
  readonly label: string;
  private readonly domainTarget: string;
  private readonly serviceTarget: string;

  constructor(
    layout: { plistPath: string; label: string },
    private readonly runner: LaunchctlRunner,
    uid: number = process.getuid?.() ?? 501,
  ) {
    this.plistPath = layout.plistPath;
    this.label = layout.label;
    this.domainTarget = `gui/${uid}`;
    this.serviceTarget = `${this.domainTarget}/${this.label}`;
  }

  renderPlist(descriptor: CoreLaunchDescriptor): string {
    const args = descriptor.programArguments
      .map((argument) => `      <string>${xmlEscape(argument)}</string>`)
      .join('\n');
    const environment = Object.entries(descriptor.environment)
      .map(
        ([key, value]) =>
          `      <key>${xmlEscape(key)}</key>\n      <string>${xmlEscape(value)}</string>`,
      )
      .join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${xmlEscape(this.label)}</string>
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

  readInstalledPlist(): string | null {
    return existsSync(this.plistPath) ? readFileSync(this.plistPath, 'utf8') : null;
  }

  /** Writes the plist and (re)loads the service; replaces any prior load. */
  async install(descriptor: CoreLaunchDescriptor): Promise<void> {
    mkdirSync(dirname(this.plistPath), { recursive: true, mode: 0o700 });
    const rendered = this.renderPlist(descriptor);
    writeFileSync(this.plistPath, rendered, { mode: 0o600 });
    chmodSync(this.plistPath, 0o600);
    if (await this.isLoaded()) {
      await this.runner.run(['bootout', this.serviceTarget]);
    }
    await this.runner.run(['bootstrap', this.domainTarget, this.plistPath]);
  }

  /** Restarts the service so a rewritten plist takes effect. */
  async kickstart(): Promise<void> {
    await this.runner.run(['kickstart', '-k', this.serviceTarget]);
  }

  /** Unloads the service; the plist stays so bridge kickstarts stay managed. */
  async unload(): Promise<void> {
    if (await this.isLoaded()) {
      await this.runner.run(['bootout', this.serviceTarget]);
    }
  }

  removePlist(): void {
    rmSync(this.plistPath, { force: true });
  }

  /** Unloads the service and removes the plist; safe when nothing is loaded. */
  async uninstall(): Promise<void> {
    await this.unload();
    this.removePlist();
  }

  async isLoaded(): Promise<boolean> {
    try {
      await this.runner.run(['print', this.serviceTarget]);
      return true;
    } catch (error) {
      if (
        error instanceof LaunchctlFailed &&
        /could not find|not found|no such process/i.test(error.detail)
      ) {
        return false;
      }
      throw error;
    }
  }

  async loadedPid(): Promise<number | null> {
    try {
      const output = await this.runner.run(['print', this.serviceTarget]);
      const match = /pid = (\d+)/.exec(output);
      return match?.[1] === undefined ? null : Number(match[1]);
    } catch (error) {
      if (
        error instanceof LaunchctlFailed &&
        /could not find|not found|no such process/i.test(error.detail)
      ) {
        return null;
      }
      throw error;
    }
  }
}
