import { execFile } from 'node:child_process';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  SecureCredentialAlreadyExists,
  type PlatformAdapter,
  type SecureCredentialStore,
} from './platform-adapter.js';

const execFileAsync = promisify(execFile);

export interface SecurityCommand {
  args: string[];
  stdin?: string;
}

export interface SecurityCommandRunner {
  run(command: SecurityCommand): Promise<{ stdout: string }>;
}

export class SecurityCommandFailed extends Error {
  constructor(readonly exitCode: number | null, readonly stderr: string) {
    super(`macOS security command failed (${exitCode ?? 'signal'})`);
    this.name = 'SecurityCommandFailed';
  }
}

/** The post-create round-trip read did not return the secret we stored. */
export class SecureCredentialVerificationFailed extends Error {
  readonly code = 'SECURE_CREDENTIAL_VERIFICATION_FAILED';

  constructor() {
    super('credential round-trip verification failed after create');
    this.name = 'SecureCredentialVerificationFailed';
  }
}

function isMissingCredential(error: unknown): boolean {
  return (
    error instanceof SecurityCommandFailed &&
    (error.exitCode === 44 || /could not be found/i.test(error.stderr))
  );
}

function isDuplicateCredential(error: unknown): boolean {
  return (
    error instanceof SecurityCommandFailed &&
    (error.exitCode === 45 || /already exists/i.test(error.stderr))
  );
}

function stripSecurityOutputTerminator(stdout: string): string {
  if (stdout.endsWith('\r\n')) {
    return stdout.slice(0, -2);
  }
  return stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
}

class SpawnSecurityCommandRunner implements SecurityCommandRunner {
  run(command: SecurityCommand): Promise<{ stdout: string }> {
    return new Promise((resolveCommand, rejectCommand) => {
      const child = spawn('/usr/bin/security', command.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
      child.once('error', rejectCommand);
      child.once('close', (code) => {
        const stderrText = Buffer.concat(stderr).toString('utf8').trim();
        if (code !== 0) {
          rejectCommand(new SecurityCommandFailed(code, stderrText));
          return;
        }
        resolveCommand({ stdout: Buffer.concat(stdout).toString('utf8') });
      });
      child.stdin.end(command.stdin);
    });
  }
}

export class MacosSecureCredentialStore implements SecureCredentialStore {
  constructor(private readonly runner: SecurityCommandRunner = new SpawnSecurityCommandRunner()) {}

  async read(service: string, account: string): Promise<string | null> {
    try {
      const result = await this.runner.run({
        args: ['find-generic-password', '-s', service, '-a', account, '-w'],
      });
      return stripSecurityOutputTerminator(result.stdout);
    } catch (error) {
      if (isMissingCredential(error)) {
        return null;
      }
      throw error;
    }
  }

  async create(service: string, account: string, secret: string): Promise<void> {
    // The security CLI's prompt pair is line-based: a secret containing a
    // line break could never round-trip, so reject it before storing anything.
    if (/[\r\n]/.test(secret)) {
      throw new SecurityCommandFailed(null, 'secret must not contain line breaks');
    }
    try {
      // `security add-generic-password -w` without a value prompts twice on
      // stdin ("password data" + "retype password"); a single line silently
      // stores an EMPTY secret, so both lines carry the secret.
      await this.runner.run({
        args: ['add-generic-password', '-s', service, '-a', account, '-w'],
        stdin: `${secret}\n${secret}\n`,
      });
    } catch (error) {
      if (isDuplicateCredential(error)) {
        throw new SecureCredentialAlreadyExists();
      }
      throw error;
    }
    // The CLI accepts a mismatched/empty store without a failing exit code;
    // only a round-trip read proves the secret landed. A poisoned item is
    // removed again so the next start retries the create cleanly.
    let verificationFailure: unknown = null;
    try {
      const stored = await this.read(service, account);
      if (stored === secret) {
        return;
      }
      verificationFailure = new SecureCredentialVerificationFailed();
    } catch (error) {
      verificationFailure = error;
    }

    try {
      await this.delete(service, account);
    } catch (cleanupFailure) {
      throw new AggregateError(
        [verificationFailure, cleanupFailure],
        'credential verification failed and the unverified Keychain item could not be removed',
      );
    }
    throw verificationFailure;
  }

  async delete(service: string, account: string): Promise<void> {
    try {
      await this.runner.run({
        args: ['delete-generic-password', '-s', service, '-a', account],
      });
    } catch (error) {
      if (isMissingCredential(error)) {
        return;
      }
      throw error;
    }
  }
}

/**
 * macOS reference Platform Adapter. Browser handoff may include the core's
 * short-lived, one-time bootstrap fragment; long-lived credentials and
 * cookies never cross this seam. Startup items are intentionally not
 * registered here; that is the F0-11 launcher adapter.
 */
export class MacosPlatformAdapter implements PlatformAdapter {
  readonly kind = 'macos';
  readonly credentials: SecureCredentialStore;

  constructor(credentials: SecureCredentialStore = new MacosSecureCredentialStore()) {
    this.credentials = credentials;
  }

  defaultDataDir(): string {
    return join(homedir(), 'Library', 'Application Support', 'Sapilume');
  }

  async openBrowser(url: string): Promise<void> {
    await execFileAsync('open', [url]);
  }
}
